import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AdapterType, EngineProfile, HandoffNodeResponse, NormalizedEvent, Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import type {
  AgentAdapter,
  AgentRunOptions,
  AgentRunResult,
  ProbeResult,
} from '../../adapters/base.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

interface RecordedRun {
  cwd: string;
  prompt: string;
  agentId: string;
  sessionId?: string;
}

class ScriptedAdapter implements AgentAdapter {
  readonly runs: RecordedRun[] = [];
  private handler: (options: AgentRunOptions) => Promise<AgentRunResult>;

  constructor(
    readonly adapterType: AdapterType,
    handler: (options: AgentRunOptions) => Promise<AgentRunResult>,
  ) {
    this.handler = handler;
  }

  setHandler(handler: (options: AgentRunOptions) => Promise<AgentRunResult>): void {
    this.handler = handler;
  }

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.runs.push({
      cwd: options.cwd,
      prompt: options.prompt,
      agentId: options.agentId,
      sessionId: options.sessionId,
    });
    return this.handler(options);
  }

  async probe(): Promise<ProbeResult> {
    return { available: true, version: 'mock-1.0' };
  }
}

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-handoff-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# Handoff Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

async function createServer(fallbackDelayMs = 25): Promise<DaemonServerHandle> {
  const handle = await startDaemonServer({
    port: 0,
    dbPath: ':memory:',
    heartbeatIntervalMs: 60_000,
    fallbackDelayMs,
  });
  handles.push(handle);
  for (const engine of handle.repos.listEngines()) {
    handle.repos.updateEngineProbe(engine.id, 'available', 'mock-1.0');
  }
  return handle;
}

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val !== undefined) return val;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待条件超时 (${timeoutMs}ms)`);
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h !== undefined) await h.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('HandoffService 快照生成与混合接管', () => {
  it('snapshot_only 导出真实磁盘 diff、关键步骤与踩坑报错并持久化 handoffs', async () => {
    const repoDir = createTempRepo();
    const handle = await createServer();
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const codexAdapter = new ScriptedAdapter('codex', async (options) => {
      writeFileSync(path.join(options.cwd, 'wip.ts'), 'export const step = 1;\n', 'utf8');
      options.onEvent({
        taskId: options.taskId,
        nodeId: options.nodeId,
        agentId: options.agentId,
        type: 'node.tool_call',
        summary: '写入文件 wip.ts',
      });
      options.onEvent({
        taskId: options.taskId,
        nodeId: options.nodeId,
        agentId: options.agentId,
        type: 'node.tool_result',
        summary: '执行命令 pnpm test 失败',
        payload: { isError: true, errorMessage: 'TypeError: expected 2' },
      });
      return {
        finalText: '',
        exitCode: 1,
        aborted: false,
        quotaExceeded: true,
        quotaCategory: 'rate_limit',
        quotaReason: '检测到额度受限 (HTTP 429)',
        errorMessage: 'HTTP 429 rate_limit_exceeded',
      };
    });
    handle.registry.register(codexAdapter);

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Handoff 快照验证',
        targetDir: repoDir,
        engineId: 'codex',
      }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    const msgRes = await fetch(`${baseUrl}/api/tasks/${task.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '请实现 wip.ts 并确保测试通过' }),
    });
    expect(msgRes.status).toBe(202);
    const { node } = (await msgRes.json()) as { node: { id: string } };

    await waitFor(() => {
      const current = handle.repos.getTask(task.id);
      return current?.status === 'paused_quota' ? current : undefined;
    });

    const handoffRes = await fetch(`${baseUrl}/api/tasks/${task.id}/nodes/${node.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'snapshot_only', reason: 'HTTP 429 Quota Exceeded' }),
    });
    expect(handoffRes.status).toBe(201);
    const body = (await handoffRes.json()) as HandoffNodeResponse;

    expect(body.handoff.fromEngineId).toBe('codex');
    expect(body.handoff.toEngineId).toBeNull();
    expect(body.handoff.snapshotMarkdown).toContain('wip.ts');
    expect(body.handoff.snapshotMarkdown).toContain('请实现 wip.ts 并确保测试通过');
    expect(body.handoff.snapshotMarkdown).toContain('写入文件 wip.ts');
    expect(body.handoff.snapshotMarkdown).toContain('TypeError: expected 2');

    const listRes = await fetch(`${baseUrl}/api/tasks/${task.id}/handoffs`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { handoffs: HandoffNodeResponse['handoff'][] };
    expect(listBody.handoffs).toHaveLength(1);
  });

  it('单人模式限流后一键 takeover，在同一 Worktree 无缝接续前任改动完成任务', async () => {
    const repoDir = createTempRepo();
    const handle = await createServer();
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    handle.registry.register(
      new ScriptedAdapter('codex', async (options) => {
        writeFileSync(path.join(options.cwd, 'wip.ts'), 'export const part1 = true;\n', 'utf8');
        return {
          finalText: '',
          sessionId: 'codex-sess-1',
          exitCode: 1,
          aborted: false,
          quotaExceeded: true,
          quotaCategory: 'rate_limit',
          quotaReason: 'HTTP 429 限流',
          errorMessage: '429 Too Many Requests',
        };
      }),
    );

    const piAdapter = new ScriptedAdapter('pi', async (options) => {
      const wipPath = path.join(options.cwd, 'wip.ts');
      const existing = existsSync(wipPath) ? readFileSync(wipPath, 'utf8') : '';
      writeFileSync(wipPath, `${existing}export const part2 = true;\n`, 'utf8');
      return {
        finalText: '已在同一目录接管并补全 part2',
        sessionId: 'pi-sess-1',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    });
    handle.registry.register(piAdapter);

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '同 Worktree 接管',
        targetDir: repoDir,
        engineId: 'codex',
      }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    const msgRes = await fetch(`${baseUrl}/api/tasks/${task.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '分两步完成 wip.ts' }),
    });
    const { node } = (await msgRes.json()) as { node: { id: string } };

    await waitFor(() => (handle.repos.getTask(task.id)?.status === 'paused_quota' ? true : undefined));

    const takeoverRes = await fetch(`${baseUrl}/api/tasks/${task.id}/nodes/${node.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'takeover',
        toEngineId: 'pi',
        toModel: 'deepseek/deepseek-v4-pro',
        additionalInstruction: '请补全 part2',
      }),
    });
    expect(takeoverRes.status).toBe(202);
    const takeoverBody = (await takeoverRes.json()) as HandoffNodeResponse;
    expect(takeoverBody.newNode?.engineId).toBe('pi');

    await waitFor(() => (handle.repos.getTask(task.id)?.status === 'idle' ? true : undefined));

    expect(piAdapter.runs).toHaveLength(1);
    expect(piAdapter.runs[0]?.cwd).toBe(task.worktreePath);
    expect(piAdapter.runs[0]?.sessionId).toBeUndefined();
    expect(piAdapter.runs[0]?.prompt).toContain('wip.ts');
    expect(piAdapter.runs[0]?.prompt).toContain('请补全 part2');

    const content = readFileSync(path.join(task.worktreePath!, 'wip.ts'), 'utf8');
    expect(content).toContain('part1 = true');
    expect(content).toContain('part2 = true');

    const events = handle.repos.listEventsAfter(task.id, 0) as NormalizedEvent[];
    expect(events.some((e) => e.type === 'node.handoff')).toBe(true);
    expect(handle.repos.getEngine('codex')?.status).toBe('rate_limited');
  });

  it('多 Agent Worker 节点暂停后，takeover 在同一 worktree 续跑并完成验收闭环', async () => {
    const repoDir = createTempRepo();
    const handle = await createServer();
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const piAdapter = new ScriptedAdapter('pi', async (options) => {
      writeFileSync(path.join(options.cwd, 'worker_out.ts'), 'export const ok = true;\n', 'utf8');
      return { finalText: 'Worker 接管补齐完成', exitCode: 0, aborted: false, quotaExceeded: false };
    });
    const claudeAdapter = new ScriptedAdapter('claude', async () => ({
      finalText: JSON.stringify({ verdict: 'PASS', score: 9, summary: '验收通过', issues: [] }),
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    }));
    handle.registry.register(piAdapter);
    handle.registry.register(claudeAdapter);

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Worker 节点接管',
        targetDir: repoDir,
        engineId: 'codex',
        orchestrationMode: 'multi',
      }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    handle.repos.updateTask(task.id, {
      status: 'paused_quota',
      plan: {
        intent: 'orchestrate',
        skipReview: false,
        goalSummary: '完成 worker_out.ts',
        complexity: 'simple',
        architectureNotes: '',
        subtasks: [
          {
            id: 'w1',
            title: '实现模块',
            assignedRole: 'codex',
            brief: '写 worker_out.ts',
            expectedFiles: ['worker_out.ts'],
            dependsOn: [],
            verifyCommands: [],
          },
        ],
        acceptanceCriteria: ['worker_out.ts 存在'],
      },
      multiAgentConfig: {
        bossEngineId: 'agy',
        bossModel: null,
        workerEngineIds: ['codex', 'pi'],
        reviewerEngineId: 'claude',
        reviewerModel: null,
        maxReviewRounds: 2,
      },
    });

    const failedWorker = {
      id: 'worker-node-1',
      taskId: task.id,
      role: 'worker' as const,
      title: 'Codex Worker',
      engineId: 'codex',
      model: null,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'paused_quota' as const,
      dependsOn: [],
      brief: '写 worker_out.ts',
      round: 1,
      bubble: '检测到限流',
      startedAt: Date.now() - 1000,
      endedAt: Date.now(),
    };
    handle.repos.createNode(failedWorker);

    const res = await fetch(`${baseUrl}/api/tasks/${task.id}/nodes/${failedWorker.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'takeover', toEngineId: 'pi' }),
    });
    expect(res.status).toBe(202);

    await waitFor(() => (handle.repos.getTask(task.id)?.status === 'completed' ? true : undefined));
    expect(piAdapter.runs[0]?.cwd).toBe(task.worktreePath);
    expect(handle.repos.getTask(task.id)?.reviewResult?.verdict).toBe('PASS');
  });

  it('配置 fallbackChain 后遇限流自动切换接管；链耗尽时停止切换避免死循环', async () => {
    const repoDir = createTempRepo();
    const handle = await createServer(20);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    handle.registry.register(
      new ScriptedAdapter('codex', async () => ({
        finalText: '',
        exitCode: 1,
        aborted: false,
        quotaExceeded: true,
        quotaCategory: 'rate_limit',
        quotaReason: 'codex 限流',
      })),
    );
    const piAdapter = new ScriptedAdapter('pi', async () => ({
      finalText: 'pi 自动接管成功',
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    }));
    handle.registry.register(piAdapter);

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '自动备选链测试',
        targetDir: repoDir,
        engineId: 'codex',
      }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    const cfgRes = await fetch(`${baseUrl}/api/tasks/${task.id}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fallbackChain: ['codex', 'pi'] }),
    });
    expect(cfgRes.status).toBe(200);

    await fetch(`${baseUrl}/api/tasks/${task.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '测试自动切换' }),
    });

    await waitFor(() => (handle.repos.getTask(task.id)?.status === 'idle' ? true : undefined));
    expect(piAdapter.runs).toHaveLength(1);
    expect(handle.repos.listHandoffs(task.id)).toHaveLength(1);

    // 场景 2：两个引擎全部限流，确保停留在 paused_quota 而不回切 codex。
    piAdapter.setHandler(async () => ({
      finalText: '',
      exitCode: 1,
      aborted: false,
      quotaExceeded: true,
      quotaCategory: 'rate_limit',
      quotaReason: 'pi 也限流',
    }));

    const createRes2 = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '防死循环验证',
        targetDir: repoDir,
        engineId: 'codex',
      }),
    });
    const { task: task2 } = (await createRes2.json()) as { task: Task };
    await fetch(`${baseUrl}/api/tasks/${task2.id}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fallbackChain: ['codex', 'pi'] }),
    });
    await fetch(`${baseUrl}/api/tasks/${task2.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '双限流不会死循环' }),
    });

    await waitFor(() => (handle.repos.listHandoffs(task2.id).length === 1 ? true : undefined));
    await waitFor(() => {
      const nodes = handle.repos.listNodes(task2.id);
      const t = handle.repos.getTask(task2.id);
      return nodes.length === 2 && t?.status === 'paused_quota' ? true : undefined;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(handle.repos.listNodes(task2.id)).toHaveLength(2);
    expect(handle.repos.getTask(task2.id)?.status).toBe('paused_quota');
  });

  it('负向校验：缺 toEngineId、不存在引擎、节点归属错误与非法备选链均返回精确 4xx', async () => {
    const repoDir = createTempRepo();
    const handle = await createServer();
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '负向测试', targetDir: repoDir, engineId: 'codex' }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    // 1. takeover 缺少 toEngineId -> 400
    const missingEngineRes = await fetch(`${baseUrl}/api/tasks/${task.id}/nodes/n1/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'takeover' }),
    });
    expect(missingEngineRes.status).toBe(400);

    // 2. 节点不存在 -> 404
    const missingNodeRes = await fetch(`${baseUrl}/api/tasks/${task.id}/nodes/not-exists/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'snapshot_only' }),
    });
    expect(missingNodeRes.status).toBe(404);

    // 3. 目标引擎不存在 -> 400
    handle.repos.createNode({
      id: 'n-own',
      taskId: task.id,
      role: 'single',
      title: 'Codex',
      engineId: 'codex',
      model: null,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'paused_quota',
      dependsOn: [],
      brief: '',
      round: 1,
      bubble: '',
      startedAt: Date.now(),
      endedAt: Date.now(),
    });
    const badTargetRes = await fetch(`${baseUrl}/api/tasks/${task.id}/nodes/n-own/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'takeover', toEngineId: 'unknown-engine' }),
    });
    expect(badTargetRes.status).toBe(400);

    // 4. PATCH config 非法 fallbackChain -> 400
    const badChainRes = await fetch(`${baseUrl}/api/tasks/${task.id}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fallbackChain: ['no-such-cli'] }),
    });
    expect(badChainRes.status).toBe(400);
  });
});
