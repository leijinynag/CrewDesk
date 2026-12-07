import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  BossPlan,
  EngineProfile,
  MultiAgentConfig,
  NormalizedEvent,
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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-multi-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@crewdesk.local']);
  git(dir, ['config', 'user.name', 'CrewDesk Test']);
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function mockEngine(id: string, displayName = id, adapterType: 'agy' | 'codex' | 'claude' = 'codex'): EngineProfile {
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

function makePlan(subtaskOverrides: Array<Record<string, unknown>> = []): BossPlan {
  const base = {
    intent: 'orchestrate' as const,
    skipReview: false,
    goalSummary: '实现多 Agent 协同功能',
    complexity: 'medium' as const,
    architectureNotes: '并行 Worker 分别修改互斥文件',
    subtasks: [
      {
        id: 'w1',
        title: '实现 a',
        assignedRole: 'mock-boss',
        brief: '创建 src/a.txt',
        expectedFiles: ['src/a.txt'],
        dependsOn: [] as string[],
        verifyCommands: ['true'],
      },
      {
        id: 'w2',
        title: '实现 b',
        assignedRole: 'mock-boss',
        brief: '创建 src/b.txt',
        expectedFiles: ['src/b.txt'],
        dependsOn: [] as string[],
        verifyCommands: ['true'],
      },
    ],
    acceptanceCriteria: ['src/a.txt 与 src/b.txt 均存在'],
  };

  if (subtaskOverrides.length > 0) {
    return {
      ...base,
      subtasks: subtaskOverrides.map((override, index) => {
        const original = base.subtasks[index] ?? base.subtasks[0]!;
        return { ...original, ...override } as BossPlan['subtasks'][number];
      }),
    };
  }

  return base;
}

const PLAN_JSON = JSON.stringify(makePlan());

function planResult(finalText = PLAN_JSON): AgentRunResult {
  return {
    finalText,
    sessionId: 'boss-sess-1',
    exitCode: 0,
    aborted: false,
    quotaExceeded: false,
  };
}

function reviewJson(verdict: ReviewResult['verdict'], issues: ReviewResult['issues'] = []): string {
  return JSON.stringify({
    verdict,
    score: verdict === 'PASS' ? 9 : 4,
    summary: verdict === 'PASS' ? '验收通过' : '仍存在问题，需要返工',
    issues,
  } satisfies ReviewResult);
}

class MockBossAdapter implements AgentAdapter {
  readonly adapterType = 'agy' as const;
  readonly calls: AgentRunOptions[] = [];
  private readonly planResults: AgentRunResult[];

  constructor(
    planResults: AgentRunResult[],
    private readonly conflictResolver?: (cwd: string) => void,
  ) {
    this.planResults = [...planResults];
  }

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.calls.push(options);

    if (options.prompt.includes('消解并行 Worker 合并产生的冲突')) {
      if (this.conflictResolver !== undefined) {
        this.conflictResolver(options.cwd);
      }
      return {
        finalText: 'boss conflict resolved',
        sessionId: 'boss-conflict-sess',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    }

    const next = this.planResults.shift();
    if (next !== undefined) return next;
    return planResult();
  }

  async probe(_binaryPath?: string): Promise<ProbeResult> {
    return { available: true, version: 'mock-boss-1.0' };
  }
}

function extractSubtaskId(prompt: string): string {
  const match = prompt.match(/子任务 ID: (\S+)/);
  return match?.[1] ?? '';
}

interface WorkerBehavior {
  write?: (cwd: string, subtaskId: string) => void;
  fixWrite?: (cwd: string) => void;
}

class MockWorkerAdapter implements AgentAdapter {
  readonly adapterType = 'codex' as const;
  readonly calls: AgentRunOptions[] = [];
  fixCalls = 0;

  constructor(private readonly behavior: WorkerBehavior) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.calls.push(options);

    if (options.prompt.includes('根据 Reviewer 的审阅意见')) {
      this.fixCalls += 1;
      this.behavior.fixWrite?.(options.cwd);
      return {
        finalText: '返工修复完成',
        sessionId: 'fix-sess',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    }

    const subtaskId = extractSubtaskId(options.prompt);
    this.behavior.write?.(options.cwd, subtaskId);
    return {
      finalText: `Worker ${subtaskId} done`,
      sessionId: `sess-${subtaskId}`,
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    };
  }

  async probe(_binaryPath?: string): Promise<ProbeResult> {
    return { available: true, version: 'mock-worker-1.0' };
  }
}

class BlockingWorkerAdapter implements AgentAdapter {
  readonly adapterType = 'codex' as const;
  startedCount = 0;
  abortedCount = 0;

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.startedCount += 1;

    await new Promise<void>((resolve) => {
      if (options.signal.aborted) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        options.signal.removeEventListener('abort', onAbort);
        resolve();
      };
      options.signal.addEventListener('abort', onAbort);
    });

    this.abortedCount += 1;
    return { finalText: '', exitCode: 1, aborted: true, quotaExceeded: false };
  }

  async probe(_binaryPath?: string): Promise<ProbeResult> {
    return { available: true, version: 'mock-block-1.0' };
  }
}

class MockReviewerAdapter implements AgentAdapter {
  readonly adapterType = 'claude' as const;
  readonly calls: AgentRunOptions[] = [];

  constructor(
    private readonly handler: (options: AgentRunOptions, callIndex: number) => AgentRunResult,
  ) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.calls.push(options);
    return this.handler(options, this.calls.length - 1);
  }

  async probe(_binaryPath?: string): Promise<ProbeResult> {
    return { available: true, version: 'mock-reviewer-1.0' };
  }
}

function extractReviewRound(prompt: string): number {
  const match = prompt.match(/【本轮审阅】第 (\d+)\//);
  return match?.[1] === undefined ? 1 : Number(match[1]);
}

function reviewPassResult(): AgentRunResult {
  return {
    finalText: reviewJson('PASS'),
    sessionId: 'rev-sess',
    exitCode: 0,
    aborted: false,
    quotaExceeded: false,
  };
}

function reviewChangesResult(path = 'src/a.txt'): AgentRunResult {
  return {
    finalText: reviewJson('CHANGES_REQUESTED', [
      { path, severity: 'error', message: `${path} 需要修复` },
    ]),
    sessionId: 'rev-sess',
    exitCode: 0,
    aborted: false,
    quotaExceeded: false,
  };
}

const MULTI_AGENT_CONFIG: MultiAgentConfig = {
  bossEngineId: 'mock-boss',
  bossModel: null,
  workerEngineIds: ['mock-worker'],
  reviewerEngineId: 'mock-reviewer',
  reviewerModel: null,
  maxReviewRounds: 2,
};

async function registerDefaultEngines(handle: DaemonServerHandle): Promise<void> {
  handle.repos.upsertEngine(mockEngine('mock-boss', 'Boss', 'agy'));
  handle.repos.upsertEngine(mockEngine('mock-worker', 'Worker', 'codex'));
  handle.repos.upsertEngine(mockEngine('mock-reviewer', 'Reviewer', 'claude'));
}

async function postJson<T>(handle: DaemonServerHandle, urlPath: string, body: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function patchJson<T>(handle: DaemonServerHandle, urlPath: string, body: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}${urlPath}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function createSingleTask(handle: DaemonServerHandle, targetDir: string): Promise<Task> {
  const res = await postJson<{ task: Task }>(handle, '/api/tasks', {
    title: 'Multi Orchestrator 集成测试',
    targetDir,
    engineId: 'mock-boss',
    orchestrationMode: 'single',
  });
  expect(res.status).toBe(201);
  return res.body.task;
}

async function switchToMulti(handle: DaemonServerHandle, taskId: string): Promise<Task> {
  const mode = await patchJson<{ task: Task }>(handle, `/api/tasks/${taskId}/mode`, {
    orchestrationMode: 'multi',
  });
  expect(mode.status).toBe(200);

  const config = await patchJson<{ task: Task }>(handle, `/api/tasks/${taskId}/config`, {
    multiAgentConfig: MULTI_AGENT_CONFIG,
  });
  expect(config.status).toBe(200);
  return config.body.task;
}

function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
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
      setTimeout(tick, 10);
    };
    tick();
  });
}

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

async function boot(): Promise<DaemonServerHandle> {
  const handle = await startDaemonServer({ port: 0, dbPath: ':memory:' });
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MultiAgentOrchestrator 端到端闭环', () => {
  it('完整闭环：2 个并行 Worker -> 合并 -> Reviewer 第 1 轮打回 -> 定向返工 -> 第 2 轮 PASS，全程零自动 commit', { timeout: 15_000 }, async () => {
    const handle = await boot();
    await registerDefaultEngines(handle);

    const worker = new MockWorkerAdapter({
      write: (cwd, subtaskId) => {
        mkdirSync(path.join(cwd, 'src'), { recursive: true });
        if (subtaskId === 'w1') writeFileSync(path.join(cwd, 'src', 'a.txt'), 'alpha\n');
        if (subtaskId === 'w2') writeFileSync(path.join(cwd, 'src', 'b.txt'), 'beta\n');
      },
      fixWrite: (cwd) => {
        mkdirSync(path.join(cwd, 'src'), { recursive: true });
        writeFileSync(path.join(cwd, 'src', 'a.txt'), 'alpha-fixed\n');
      },
    });
    const reviewer = new MockReviewerAdapter((options) => {
      const round = extractReviewRound(options.prompt);
      return round === 1 ? reviewChangesResult('src/a.txt') : reviewPassResult();
    });

    handle.registry.register(new MockBossAdapter([planResult()]));
    handle.registry.register(worker);
    handle.registry.register(reviewer);

    const repo = initRepo({ 'README.md': 'hello\n' });
    const task = await createSingleTask(handle, repo);
    await switchToMulti(handle, task.id);

    const message = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/messages`, {
      content: '请并行实现 src/a.txt 与 src/b.txt',
    });
    expect(message.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approve = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/plan/approve`, {
      action: 'approve',
      subtaskAssignments: {
        w1: { engineId: 'mock-worker' },
        w2: { engineId: 'mock-worker' },
      },
    });
    expect(approve.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.reviewResult?.verdict === 'PASS');
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'completed');

    const updated = handle.repos.getTask(task.id);
    expect(updated?.status).toBe('completed');
    expect(updated?.reviewResult?.verdict).toBe('PASS');
    expect(worker.fixCalls).toBe(1);
    expect(reviewer.calls.length).toBe(2);

    // 全流程只允许初始 commit，任何自动 git commit 都会破坏本不变量。
    expect(git(repo, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
    expect(readFileSync(path.join(task.worktreePath!, 'src', 'a.txt'), 'utf8')).toBe('alpha-fixed\n');
    expect(readFileSync(path.join(task.worktreePath!, 'src', 'b.txt'), 'utf8')).toBe('beta\n');
  });

  it('Reviewer 连续 2 轮 CHANGES_REQUESTED 后立即停止并转 awaiting_human', { timeout: 15_000 }, async () => {
    const handle = await boot();
    await registerDefaultEngines(handle);

    const worker = new MockWorkerAdapter({
      write: (cwd, subtaskId) => {
        mkdirSync(path.join(cwd, 'src'), { recursive: true });
        if (subtaskId === 'w1') writeFileSync(path.join(cwd, 'src', 'a.txt'), 'alpha\n');
        if (subtaskId === 'w2') writeFileSync(path.join(cwd, 'src', 'b.txt'), 'beta\n');
      },
      fixWrite: (cwd) => {
        mkdirSync(path.join(cwd, 'src'), { recursive: true });
        writeFileSync(path.join(cwd, 'src', 'a.txt'), 'alpha-fixed\n');
      },
    });
    const reviewer = new MockReviewerAdapter(() => reviewChangesResult('src/a.txt'));

    handle.registry.register(new MockBossAdapter([planResult()]));
    handle.registry.register(worker);
    handle.registry.register(reviewer);

    const repo = initRepo();
    const task = await createSingleTask(handle, repo);
    const configured = await switchToMulti(handle, task.id);
    expect(configured.multiAgentConfig?.maxReviewRounds).toBe(2);

    const message = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/messages`, {
      content: '请并行实现 a 与 b',
    });
    expect(message.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approve = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/plan/approve`, {
      action: 'approve',
      subtaskAssignments: {
        w1: { engineId: 'mock-worker' },
        w2: { engineId: 'mock-worker' },
      },
    });
    expect(approve.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_human');

    const updated = handle.repos.getTask(task.id);
    expect(updated?.status).toBe('awaiting_human');
    expect(reviewer.calls.length).toBe(2);
    expect(worker.fixCalls).toBe(1);

    const statusEvents = handle.repos
      .listEventsAfter(task.id, 0)
      .filter((event) => event.type === 'task.status_changed');
    const awaitingHuman = statusEvents.find((event) => event.payload?.status === 'awaiting_human');
    expect(awaitingHuman?.payload?.reason).toBe('max_review_rounds_reached');
  });

  it('Reviewer 首次输出畸形 JSON 时复用 sessionId 自动重试 1 次并成功解析 PASS', { timeout: 15_000 }, async () => {
    const handle = await boot();
    await registerDefaultEngines(handle);

    const worker = new MockWorkerAdapter({
      write: (cwd, subtaskId) => {
        mkdirSync(path.join(cwd, 'src'), { recursive: true });
        if (subtaskId === 'w1') writeFileSync(path.join(cwd, 'src', 'a.txt'), 'alpha\n');
        if (subtaskId === 'w2') writeFileSync(path.join(cwd, 'src', 'b.txt'), 'beta\n');
      },
    });
    const reviewer = new MockReviewerAdapter((_options, callIndex) => {
      if (callIndex === 0) {
        return {
          finalText: '这不是 JSON，只是 Reviewer 的闲聊',
          sessionId: 'rev-sess-1',
          exitCode: 0,
          aborted: false,
          quotaExceeded: false,
        };
      }
      return {
        finalText: reviewJson('PASS'),
        sessionId: 'rev-sess-1',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    });

    handle.registry.register(new MockBossAdapter([planResult()]));
    handle.registry.register(worker);
    handle.registry.register(reviewer);

    const repo = initRepo();
    const task = await createSingleTask(handle, repo);
    await switchToMulti(handle, task.id);

    // maxReviewRounds 只需 1 轮：本轮内完成“畸形输出 -> 复用 session 重试 -> PASS”。
    const config = await patchJson<{ task: Task }>(handle, `/api/tasks/${task.id}/config`, {
      multiAgentConfig: { ...MULTI_AGENT_CONFIG, maxReviewRounds: 1 },
    });
    expect(config.status).toBe(200);

    const message = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/messages`, {
      content: '请并行实现 a 与 b',
    });
    expect(message.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approve = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/plan/approve`, {
      action: 'approve',
    });
    expect(approve.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'completed');

    expect(handle.repos.getTask(task.id)?.reviewResult?.verdict).toBe('PASS');
    expect(reviewer.calls.length).toBe(2);
    expect(reviewer.calls[1]?.sessionId).toBe('rev-sess-1');
    expect(reviewer.calls[1]?.prompt).toContain('上一轮输出校验失败');
  });

  it('合并冲突 -> Boss 消解 -> Reviewer PASS，任务完成且冲突文件被正确消解', { timeout: 15_000 }, async () => {
    const handle = await boot();
    await registerDefaultEngines(handle);

    const conflictPlan: BossPlan = {
      ...makePlan(),
      subtasks: [
        {
          id: 'w1',
          title: '写 shared',
          assignedRole: 'mock-worker',
          brief: '写 shared.txt',
          expectedFiles: ['shared.txt'],
          dependsOn: [],
          verifyCommands: [],
        },
        {
          id: 'w2',
          title: '写 shared',
          assignedRole: 'mock-worker',
          brief: '写 shared.txt',
          expectedFiles: ['shared.txt'],
          dependsOn: [],
          verifyCommands: [],
        },
      ],
    };

    const worker = new MockWorkerAdapter({
      write: (cwd, subtaskId) => {
        writeFileSync(path.join(cwd, 'shared.txt'), subtaskId === 'w1' ? 'alpha\n' : 'beta\n');
      },
    });
    const boss = new MockBossAdapter([planResult(JSON.stringify(conflictPlan))], (cwd) => {
      writeFileSync(path.join(cwd, 'shared.txt'), 'resolved-by-boss\n');
    });
    const reviewer = new MockReviewerAdapter(() => reviewPassResult());

    handle.registry.register(boss);
    handle.registry.register(worker);
    handle.registry.register(reviewer);

    const repo = initRepo({ 'README.md': 'hello\n' });
    const task = await createSingleTask(handle, repo);
    await switchToMulti(handle, task.id);

    const events: NormalizedEvent[] = [];
    const unsubscribe = handle.eventBus.subscribe(task.id, (event) => events.push(event));

    const message = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/messages`, {
      content: '请并行修改 shared.txt',
    });
    expect(message.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approve = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/plan/approve`, {
      action: 'approve',
    });
    expect(approve.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'completed');

    const types = events.map((event) => event.type);
    expect(types).toEqual(expect.arrayContaining(['merge.conflict', 'merge.completed', 'review.completed']));
    expect(readFileSync(path.join(task.worktreePath!, 'shared.txt'), 'utf8')).toBe('resolved-by-boss\n');
    expect(handle.repos.getTask(task.id)?.reviewResult?.verdict).toBe('PASS');
    expect(git(repo, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');

    unsubscribe();
  });

  it('并发编码中途停止：任务与节点收敛为 stopped 且无活跃进程残留', { timeout: 15_000 }, async () => {
    const handle = await boot();
    await registerDefaultEngines(handle);

    const blocker = new BlockingWorkerAdapter();
    handle.registry.register(new MockBossAdapter([planResult()]));
    handle.registry.register(blocker);

    const repo = initRepo();
    const task = await createSingleTask(handle, repo);
    await switchToMulti(handle, task.id);

    const message = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/messages`, {
      content: '请并行实现 a 与 b',
    });
    expect(message.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approve = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/plan/approve`, {
      action: 'approve',
      subtaskAssignments: {
        w1: { engineId: 'mock-worker' },
        w2: { engineId: 'mock-worker' },
      },
    });
    expect(approve.status).toBe(202);

    await waitFor(() => blocker.startedCount === 2);

    const stop = await postJson<{ ok: boolean; stopped: boolean }>(handle, `/api/tasks/${task.id}/stop`, {});
    expect(stop.status).toBe(200);
    expect(stop.body.stopped).toBe(true);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'stopped');
    await waitFor(() => handle.processManager.activeCount() === 0);

    const nodes = handle.repos.listNodes(task.id);
    const workerNodes = nodes.filter((node) => node.role === 'worker');
    expect(workerNodes.length).toBe(2);
    expect(workerNodes.every((node) => node.status === 'stopped')).toBe(true);
    expect(blocker.abortedCount).toBe(2);
  });

  it('plan.skipReview=true 时 DAG 合并后跳过 Reviewer 直接 completed', { timeout: 15_000 }, async () => {
    const handle = await boot();
    await registerDefaultEngines(handle);

    const skipPlan: BossPlan = { ...makePlan(), skipReview: true };
    const worker = new MockWorkerAdapter({
      write: (cwd, subtaskId) => {
        writeFileSync(path.join(cwd, subtaskId === 'w1' ? 'src/a.txt' : 'src/b.txt'), `${subtaskId}\n`);
      },
    });
    const reviewer = new MockReviewerAdapter(() => reviewPassResult());

    handle.registry.register(new MockBossAdapter([planResult(JSON.stringify(skipPlan))]));
    handle.registry.register(worker);
    handle.registry.register(reviewer);

    const repo = initRepo();
    const task = await createSingleTask(handle, repo);
    await switchToMulti(handle, task.id);

    const message = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/messages`, {
      content: '轻量新增两个文件',
    });
    expect(message.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approve = await postJson<{ task: Task }>(handle, `/api/tasks/${task.id}/plan/approve`, {
      action: 'approve',
    });
    expect(approve.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'completed');
    expect(reviewer.calls).toHaveLength(0);
    expect(worker.calls.every((call) => call.ephemeralSession === true)).toBe(true);
  });
});
