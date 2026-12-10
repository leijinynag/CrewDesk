import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  BossPlan,
  EngineProfile,
  MultiAgentConfig,
  ReviewResult,
  Task,
} from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import type {
  AgentAdapter,
  AgentRunOptions,
  AgentRunResult,
  ProbeResult,
} from '../../adapters/base.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';
import { runShellVerifyCommand, runVerifyGateForTask } from '../verifyGate.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle !== undefined) await handle.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-verify-gate-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@crewdesk.local']);
  git(dir, ['config', 'user.name', 'CrewDesk Test']);
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n.crewdesk/\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function mockEngine(
  id: string,
  displayName: string,
  adapterType: 'agy' | 'codex' | 'claude',
): EngineProfile {
  return {
    id,
    adapterType,
    displayName,
    binaryPath: 'mock',
    defaultModel: 'mock-model',
    extraArgs: [],
    status: 'available',
    avatarKey: 'mock',
  };
}

class GateBossAdapter implements AgentAdapter {
  readonly adapterType = 'agy' as const;
  constructor(private readonly planText: string) {}

  async run(_options: AgentRunOptions): Promise<AgentRunResult> {
    return {
      finalText: this.planText,
      sessionId: 'gate-boss-sess',
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    };
  }

  async probe(): Promise<ProbeResult> {
    return { available: true, version: 'mock-1.0' };
  }
}

class GateWorkerAdapter implements AgentAdapter {
  readonly adapterType = 'codex' as const;
  readonly calls: AgentRunOptions[] = [];
  readonly subtaskCwds = new Map<string, string>();
  fixCalled = false;

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.calls.push(options);
    if (options.prompt.includes('根据 Reviewer 的审阅意见')) {
      this.fixCalled = true;
      writeFileSync(path.join(options.cwd, 'ok.flag'), 'ready\n');
      return {
        finalText: '已补齐 ok.flag，验证门禁现可通过',
        sessionId: 'gate-fix-sess',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    }

    const match = options.prompt.match(/子任务 ID: (\S+)/);
    const subtaskId = match?.[1] ?? '';
    this.subtaskCwds.set(subtaskId, options.cwd);

    if (subtaskId === 'w1') {
      writeFileSync(path.join(options.cwd, 'api.txt'), 'api v1\n');
    } else if (subtaskId === 'w2') {
      writeFileSync(path.join(options.cwd, 'web.txt'), 'web v1\n');
    } else if (subtaskId === 'w3') {
      writeFileSync(path.join(options.cwd, 'final.txt'), 'final integration\n');
    }

    return {
      finalText: `完成 ${subtaskId}`,
      sessionId: `sess-${subtaskId}`,
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    };
  }

  async probe(): Promise<ProbeResult> {
    return { available: true, version: 'mock-1.0' };
  }
}

class GateReviewerAdapter implements AgentAdapter {
  readonly adapterType = 'claude' as const;
  readonly prompts: string[] = [];

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.prompts.push(options.prompt);
    const review: ReviewResult = {
      verdict: 'PASS',
      score: 9,
      summary: '代码审查主观通过',
      issues: [],
    };
    return {
      finalText: JSON.stringify(review),
      sessionId: `rev-sess-${this.prompts.length}`,
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    };
  }

  async probe(): Promise<ProbeResult> {
    return { available: true, version: 'mock-1.0' };
  }
}

async function postJson<T>(
  handle: DaemonServerHandle,
  urlPath: string,
  body: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function patchJson<T>(
  handle: DaemonServerHandle,
  urlPath: string,
  body: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}${urlPath}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

function waitFor(predicate: () => boolean, timeoutMs = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('waitFor 超时'));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

describe('verifyGate 与富上下文 DAG 验证硬门禁', () => {
  it('runShellVerifyCommand 准确返回通过/失败结果，并支持 AbortSignal 立即中止进程', async () => {
    const dir = initRepo({ 'README.md': 'hello\n' });
    const passCtrl = new AbortController();
    const ok = await runShellVerifyCommand({
      command: 'echo "verify-ok"',
      repoAlias: 'primary',
      cwd: dir,
      signal: passCtrl.signal,
    });
    expect(ok.aborted).toBe(false);
    expect(ok.result.passed).toBe(true);
    expect(ok.result.exitCode).toBe(0);
    expect(ok.result.outputTail).toContain('verify-ok');

    const failCtrl = new AbortController();
    const fail = await runShellVerifyCommand({
      command: 'echo "broken-check" >&2; exit 2',
      repoAlias: 'primary',
      cwd: dir,
      signal: failCtrl.signal,
    });
    expect(fail.aborted).toBe(false);
    expect(fail.result.passed).toBe(false);
    expect(fail.result.exitCode).toBe(2);
    expect(fail.result.outputTail).toContain('broken-check');

    const abortCtrl = new AbortController();
    const promise = runShellVerifyCommand({
      command: 'sleep 10',
      repoAlias: 'primary',
      cwd: dir,
      signal: abortCtrl.signal,
    });
    setTimeout(() => abortCtrl.abort(), 50);
    const aborted = await promise;
    expect(aborted.aborted).toBe(true);
    expect(aborted.result.passed).toBe(false);
  });

  it('runVerifyGateForTask 将不同 repoAlias 的验证命令路由到各自仓库目录执行', async () => {
    const primaryRepo = initRepo({ 'app.txt': 'v1\n' });
    const frontendRepo = initRepo({ 'ui.txt': 'v1\n' });

    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:' });
    handles.push(handle);

    const projectRes = await postJson<{ project: { id: string } }>(handle, '/api/projects', {
      name: 'MultiRepo Gate',
      rootPath: primaryRepo,
      secondaryRepos: [{ id: 'sec-fe', alias: 'frontend', rootPath: frontendRepo, isGitRepo: true }],
      worktreeIsolationMode: 'direct',
    });
    expect(projectRes.status).toBe(201);
    const project = handle.repos.getProject(projectRes.body.project.id);
    const taskRes = await postJson<{ task: Task }>(handle, '/api/tasks', {
      title: 'Gate cwd routing',
      targetDir: primaryRepo,
      projectId: projectRes.body.project.id,
      engineId: 'claude',
      orchestrationMode: 'single',
    });
    const task = taskRes.body.task;

    const plan: BossPlan = {
      intent: 'orchestrate',
      skipReview: false,
      goalSummary: 'Verify cwd routing',
      complexity: 'simple',
      architectureNotes: '',
      subtasks: [
        {
          id: 's1',
          title: 'Primary check',
          assignedRole: 'worker',
          repoAlias: 'primary',
          brief: 'check app',
          expectedFiles: [],
          dependsOn: [],
          verifyCommands: ['test -f app.txt'],
        },
        {
          id: 's2',
          title: 'Frontend check',
          assignedRole: 'worker',
          repoAlias: 'frontend',
          brief: 'check ui',
          expectedFiles: [],
          dependsOn: [],
          verifyCommands: ['test -f ui.txt'],
        },
      ],
      acceptanceCriteria: ['both pass'],
    };

    const outcome = await runVerifyGateForTask(
      { repos: handle.repos, eventBus: handle.eventBus },
      task,
      project,
      plan,
      new AbortController().signal,
    );
    expect(outcome.allPassed).toBe(true);
    expect(outcome.results).toHaveLength(2);
    expect(outcome.results[0]?.cwd).toBe(primaryRepo);
    expect(outcome.results[1]?.cwd).toBe(frontendRepo);
  });

  it('多仓库跨仓并发跳过 sub-worktree，Worker 收到富上下文与上游产出，且验证门禁阻断 Reviewer 虚假 PASS 直到返工修复', async () => {
    const primaryRepo = initRepo({ 'README.md': 'backend\n' });
    const frontendRepo = initRepo({ 'README.md': 'frontend\n' });

    const bossPlan: BossPlan = {
      intent: 'orchestrate',
      skipReview: false,
      goalSummary: '跨仓前后端协同并强制验证门禁',
      complexity: 'medium',
      architectureNotes: 'Wave 1 跨 primary 与 frontend 双仓并行；Wave 2 汇总联调。',
      subtasks: [
        {
          id: 'w1',
          title: '后端接口切片',
          assignedRole: 'mock-worker',
          repoAlias: 'primary',
          planSection: '## w1',
          brief: '生成 api.txt',
          expectedFiles: ['api.txt'],
          dependsOn: [],
          verifyCommands: [
            'node -e "const fs=require(\'fs\'); if(!fs.existsSync(\'ok.flag\')) process.exit(2)"',
          ],
        },
        {
          id: 'w2',
          title: '前端页面切片',
          assignedRole: 'mock-worker',
          repoAlias: 'frontend',
          planSection: '## w2',
          brief: '在次仓库生成 web.txt',
          expectedFiles: ['web.txt'],
          dependsOn: [],
          verifyCommands: ['test -f web.txt'],
        },
        {
          id: 'w3',
          title: '联调收尾',
          assignedRole: 'mock-worker',
          repoAlias: 'primary',
          planSection: '## w3',
          brief: '基于 Wave 1 产出生成 final.txt',
          expectedFiles: ['final.txt'],
          dependsOn: ['w1', 'w2'],
          verifyCommands: ['test -f final.txt'],
        },
      ],
      acceptanceCriteria: ['ok.flag 存在且通过验证门禁'],
    };

    const markdownPlan = [
      '# 工程实施计划',
      '',
      '## w1',
      '后端接口详细规范：写入 `api.txt`，且需在验证前生成 `ok.flag`。',
      '',
      '## w2',
      '前端详细规范：在 `@frontend` 仓库写入 `web.txt`。',
      '',
      '## w3',
      '联调详细规范：汇总写入 `final.txt`。',
      '',
      '```json crewdesk-manifest',
      JSON.stringify(bossPlan, null, 2),
      '```',
    ].join('\n');

    const bossAdapter = new GateBossAdapter(markdownPlan);
    const workerAdapter = new GateWorkerAdapter();
    const reviewerAdapter = new GateReviewerAdapter();

    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:' });
    handles.push(handle);
    handle.repos.upsertEngine(mockEngine('mock-boss', 'Boss', 'agy'));
    handle.repos.upsertEngine(mockEngine('mock-worker', 'Worker', 'codex'));
    handle.repos.upsertEngine(mockEngine('mock-reviewer', 'Reviewer', 'claude'));
    handle.registry.register(bossAdapter);
    handle.registry.register(workerAdapter);
    handle.registry.register(reviewerAdapter);

    const projectRes = await postJson<{ project: { id: string } }>(handle, '/api/projects', {
      name: 'Cross-Repo Crew',
      rootPath: primaryRepo,
      secondaryRepos: [{ id: 'sec-fe', alias: 'frontend', rootPath: frontendRepo, isGitRepo: true }],
      worktreeIsolationMode: 'direct',
    });
    expect(projectRes.status).toBe(201);

    const taskRes = await postJson<{ task: Task }>(handle, '/api/tasks', {
      title: 'Cross-Repo E2E Gate',
      targetDir: primaryRepo,
      projectId: projectRes.body.project.id,
      engineId: 'mock-boss',
      orchestrationMode: 'multi',
    });
    expect(taskRes.status).toBe(201);
    const task = taskRes.body.task;

    const multiConfig: MultiAgentConfig = {
      bossEngineId: 'mock-boss',
      bossModel: null,
      workerEngineIds: ['mock-worker'],
      reviewerEngineId: 'mock-reviewer',
      reviewerModel: null,
      maxReviewRounds: 2,
    };
    const cfgRes = await patchJson<{ task: Task }>(handle, `/api/tasks/${task.id}/config`, {
      multiAgentConfig: multiConfig,
    });
    expect(cfgRes.status).toBe(200);

    const startRes = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/messages`, {
      content: '跨仓实施并验收',
    });
    expect(startRes.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approveRes = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/plan/approve`, {
      action: 'approve',
      subtaskAssignments: {
        w1: { engineId: 'mock-worker' },
        w2: { engineId: 'mock-worker' },
        w3: { engineId: 'mock-worker' },
      },
    });
    expect(approveRes.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'completed');

    // 验证跨仓 Worker 均直接命中目标目录而非创建 sub-worktree
    expect(workerAdapter.subtaskCwds.get('w1')).toBe(primaryRepo);
    expect(workerAdapter.subtaskCwds.get('w2')).toBe(frontendRepo);

    // 验证 w1 收到同波次队友文件边界
    const w1Call = workerAdapter.calls.find((call) => call.prompt.includes('子任务 ID: w1'));
    expect(w1Call?.prompt).toContain('【同波次其他并发队友与文件边界（严禁修改队友负责的文件）】');
    expect(w1Call?.prompt).toContain('web.txt');

    // 验证 w3 收到 PLAN.md 路径、章节正文、同波/上游产出与 changedFilesStat
    const w3Call = workerAdapter.calls.find((call) => call.prompt.includes('子任务 ID: w3'));
    expect(w3Call).toBeDefined();
    expect(w3Call?.prompt).toContain('完整设计文档（需要上下文时可直接读取）:');
    expect(w3Call?.prompt).toContain('联调详细规范：汇总写入 `final.txt`。');
    expect(w3Call?.prompt).toContain('【前置波次上游产出摘要（当前工作区已合入以下改动）】');
    expect(w3Call?.prompt).toContain('api.txt');
    expect(w3Call?.prompt).toContain('web.txt');

    // 验证第 1 轮 Reviewer 即使返回 PASS，也因 verifyCommands 失败被硬门禁打回并触发返工，第 2 轮才完成
    expect(reviewerAdapter.prompts).toHaveLength(2);
    expect(reviewerAdapter.prompts[0]).toContain('FAILED (exit=2)');
    const fixCall = workerAdapter.calls.find((call) => call.prompt.includes('根据 Reviewer 的审阅意见'));
    expect(fixCall?.prompt).toContain('验证门禁未通过');
    expect(workerAdapter.fixCalled).toBe(true);
    expect(reviewerAdapter.prompts[1]).toContain('[PASS]');
  });
});
