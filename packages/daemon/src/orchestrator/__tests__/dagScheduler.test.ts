import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  BossPlan,
  BossPlanSubtask,
  EngineProfile,
  MultiAgentConfig,
  NormalizedEvent,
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
import { prepareTaskWorkspace } from '../../git/worktreeManager.js';
import { DagScheduler, computeDagLayers } from '../dagScheduler.js';
import { PlanValidationError } from '../planParser.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-dag-'));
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

function makeSubtask(
  id: string,
  title: string,
  dependsOn: string[] = [],
  expectedFiles: string[] = [],
): BossPlanSubtask {
  return {
    id,
    title,
    assignedRole: 'mock',
    brief: `${title} 的工作说明`,
    expectedFiles,
    dependsOn,
    verifyCommands: [],
  };
}

function makePlan(subtasks: BossPlanSubtask[]): BossPlan {
  return {
    intent: 'orchestrate',
    skipReview: false,
    goalSummary: 'DAG 调度器测试',
    complexity: 'medium',
    architectureNotes: '',
    subtasks,
    acceptanceCriteria: ['测试通过'],
  };
}

function mockEngine(id: string, displayName = id, adapterType: 'custom' | 'agy' = 'custom'): EngineProfile {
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

const MULTI_AGENT_CONFIG: MultiAgentConfig = {
  bossEngineId: 'mock-boss',
  bossModel: null,
  workerEngineIds: ['mock'],
  reviewerEngineId: 'mock-reviewer',
  reviewerModel: null,
  maxReviewRounds: 2,
};

async function createGitTask(
  handle: DaemonServerHandle,
  repo: string,
  taskId: string,
): Promise<Task> {
  const prepared = await prepareTaskWorkspace(taskId, repo);
  const now = Date.now();
  const task: Task = {
    id: taskId,
    title: 'DAG 调度器测试任务',
    targetDir: repo,
    isGitRepo: prepared.isGitRepo,
    worktreePath: prepared.worktreePath,
    branchName: prepared.branchName,
    orchestrationMode: 'multi',
    autoApprovePlan: false,
    defaultEngineId: 'mock',
    defaultModel: null,
    status: 'running',
    plan: null,
    multiAgentConfig: MULTI_AGENT_CONFIG,
    reviewResult: null,
    reportPath: null,
    createdAt: now,
    updatedAt: now,
  };
  handle.repos.createTask(task);
  return task;
}

interface WorkerBehavior {
  started?: () => void;
  release?: Promise<void>;
  finished?: () => void;
  write?: (cwd: string) => void;
  fail?: boolean;
}

function extractSubtaskId(prompt: string): string {
  const match = prompt.match(/子任务 ID: (\S+)/);
  return match?.[1] ?? '';
}

class MockWorkerAdapter implements AgentAdapter {
  readonly adapterType = 'custom' as const;
  readonly calls: string[] = [];

  constructor(private readonly behaviors: Map<string, WorkerBehavior>) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const subtaskId = extractSubtaskId(options.prompt);
    this.calls.push(subtaskId);
    const behavior = this.behaviors.get(subtaskId);

    if (behavior === undefined) {
      return { finalText: 'done', sessionId: 'sess', exitCode: 0, aborted: false, quotaExceeded: false };
    }

    behavior.started?.();
    if (behavior.release !== undefined) {
      await behavior.release;
    }
    behavior.finished?.();

    if (behavior.fail === true) {
      return { finalText: '', exitCode: 1, aborted: false, quotaExceeded: false, errorMessage: 'mock fail' };
    }

    behavior.write?.(options.cwd);
    return {
      finalText: 'done',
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
  readonly adapterType = 'custom' as const;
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

class MockBossAdapter implements AgentAdapter {
  readonly adapterType = 'agy' as const;
  mode: 'clear' | 'leave' = 'clear';

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    if (this.mode === 'clear') {
      for (const name of readdirSync(options.cwd)) {
        const abs = path.join(options.cwd, name);
        if (!existsSync(abs) || statSync(abs).isDirectory()) continue;
        const text = readFileSync(abs, 'utf8');
        if (text.includes('<<<<<<<')) {
          writeFileSync(abs, 'resolved-by-boss\n');
        }
      }
    }
    return { finalText: 'boss done', sessionId: 'boss-sess', exitCode: 0, aborted: false, quotaExceeded: false };
  }

  async probe(_binaryPath?: string): Promise<ProbeResult> {
    return { available: true, version: 'mock-boss-1.0' };
  }
}

function createConcurrencyBarrier(needed: number): {
  onStarted: () => void;
  onFinished: () => void;
  release: Promise<void>;
  maxActive: () => number;
} {
  let active = 0;
  let max = 0;
  let release!: () => void;
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    onStarted: () => {
      active += 1;
      max = Math.max(max, active);
      if (active >= needed) release();
    },
    onFinished: () => {
      active -= 1;
    },
    release: releasePromise,
    maxActive: () => max,
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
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

describe('computeDagLayers 纯函数', () => {
  it('菱形 DAG 正确分层且保持输入顺序', () => {
    const subtasks = [
      makeSubtask('w1', '根节点 1'),
      makeSubtask('w2', '根节点 2'),
      makeSubtask('w3', '汇聚节点', ['w1', 'w2']),
      makeSubtask('w4', '尾节点', ['w3']),
    ];

    const layers = computeDagLayers(subtasks);
    expect(layers.map((layer) => layer.map((subtask) => subtask.id))).toEqual([
      ['w1', 'w2'],
      ['w3'],
      ['w4'],
    ]);
  });

  it('串行链正确分层', () => {
    const subtasks = [
      makeSubtask('w1', '第一步'),
      makeSubtask('w2', '第二步', ['w1']),
      makeSubtask('w3', '第三步', ['w2']),
    ];

    expect(computeDagLayers(subtasks).map((layer) => layer.map((subtask) => subtask.id))).toEqual([
      ['w1'],
      ['w2'],
      ['w3'],
    ]);
  });

  it('存在依赖环时抛出 PlanValidationError', () => {
    const subtasks = [
      makeSubtask('w1', '一', ['w2']),
      makeSubtask('w2', '二', ['w1']),
    ];

    expect(() => computeDagLayers(subtasks)).toThrowError(PlanValidationError);
  });
});

describe('DagScheduler 真实 Git 仓库集成', () => {
  it('Wave 1 并行 Worker 真并发，Wave 2 汇聚 Worker 读到合并结果，全程零 commit', async () => {
    const handle = await boot();
    handle.repos.upsertEngine(mockEngine('mock'));
    handle.repos.upsertEngine(mockEngine('mock-boss'));

    const barrier = createConcurrencyBarrier(2);
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 2000));
    const behaviors = new Map<string, WorkerBehavior>();
    behaviors.set('w1', {
      started: barrier.onStarted,
      release: Promise.race([barrier.release, timeout]),
      finished: barrier.onFinished,
      write: (cwd) => writeFileSync(path.join(cwd, 'w1.txt'), 'w1-content\n'),
    });
    behaviors.set('w2', {
      started: barrier.onStarted,
      release: Promise.race([barrier.release, timeout]),
      finished: barrier.onFinished,
      write: (cwd) => writeFileSync(path.join(cwd, 'w2.txt'), 'w2-content\n'),
    });
    behaviors.set('w3', {
      write: (cwd) => {
        const one = readFileSync(path.join(cwd, 'w1.txt'), 'utf8');
        const two = readFileSync(path.join(cwd, 'w2.txt'), 'utf8');
        writeFileSync(path.join(cwd, 'w3.txt'), `${one}${two}`);
      },
    });

    const workerAdapter = new MockWorkerAdapter(behaviors);
    handle.registry.register(workerAdapter);

    const repo = initRepo({ 'README.md': 'hello\n' });
    const task = await createGitTask(handle, repo, `dag-${randomUUID()}`);

    const scheduler = new DagScheduler({
      repos: handle.repos,
      eventBus: handle.eventBus,
      registry: handle.registry,
      processManager: handle.processManager,
      diffWatcher: handle.diffWatcher,
    });

    const plan = makePlan([
      makeSubtask('w1', '写 w1', [], ['w1.txt']),
      makeSubtask('w2', '写 w2', [], ['w2.txt']),
      makeSubtask('w3', '写 w3', ['w1', 'w2'], ['w3.txt']),
    ]);

    const result = await scheduler.executePlan(task.id, plan, MULTI_AGENT_CONFIG);

    expect(result.status).toBe('completed');
    expect(barrier.maxActive()).toBe(2);
    expect(readFileSync(path.join(task.worktreePath!, 'w1.txt'), 'utf8')).toBe('w1-content\n');
    expect(readFileSync(path.join(task.worktreePath!, 'w2.txt'), 'utf8')).toBe('w2-content\n');
    expect(readFileSync(path.join(task.worktreePath!, 'w3.txt'), 'utf8')).toBe('w1-content\nw2-content\n');

    expect(git(repo, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');
    expect(handle.repos.getTask(task.id)?.status).toBe('completed');
  });

  it('并行 Worker 同文件冲突 -> merge.conflict -> Boss 消解 -> merge.completed', async () => {
    const handle = await boot();
    handle.repos.upsertEngine(mockEngine('mock'));
    handle.repos.upsertEngine(mockEngine('mock-boss', 'mock-boss', 'agy'));

    const behaviors = new Map<string, WorkerBehavior>();
    behaviors.set('w1', { write: (cwd) => writeFileSync(path.join(cwd, 'shared.txt'), 'alpha\n') });
    behaviors.set('w2', { write: (cwd) => writeFileSync(path.join(cwd, 'shared.txt'), 'beta\n') });
    handle.registry.register(new MockWorkerAdapter(behaviors));

    const bossAdapter = new MockBossAdapter();
    bossAdapter.mode = 'clear';
    handle.registry.register(bossAdapter);

    const repo = initRepo({ 'README.md': 'hello\n' });
    const task = await createGitTask(handle, repo, `dag-conflict-${randomUUID()}`);

    const events: NormalizedEvent[] = [];
    const unsubscribe = handle.eventBus.subscribe(task.id, (event) => events.push(event));

    const scheduler = new DagScheduler({
      repos: handle.repos,
      eventBus: handle.eventBus,
      registry: handle.registry,
      processManager: handle.processManager,
      diffWatcher: handle.diffWatcher,
    });

    const plan = makePlan([
      makeSubtask('w1', '写 shared', [], ['shared.txt']),
      makeSubtask('w2', '写 shared', [], ['shared.txt']),
    ]);

    const result = await scheduler.executePlan(task.id, plan, MULTI_AGENT_CONFIG);

    expect(result.status).toBe('completed');
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['merge.conflict', 'merge.completed']));
    expect(readFileSync(path.join(task.worktreePath!, 'shared.txt'), 'utf8')).toBe('resolved-by-boss\n');
    expect(handle.repos.getTask(task.id)?.status).toBe('completed');

    unsubscribe();
  });

  it('Boss 未清干净冲突标记 -> 独立校验拦截并转 awaiting_human', async () => {
    const handle = await boot();
    handle.repos.upsertEngine(mockEngine('mock'));
    handle.repos.upsertEngine(mockEngine('mock-boss', 'mock-boss', 'agy'));

    const behaviors = new Map<string, WorkerBehavior>();
    behaviors.set('w1', { write: (cwd) => writeFileSync(path.join(cwd, 'shared.txt'), 'alpha\n') });
    behaviors.set('w2', { write: (cwd) => writeFileSync(path.join(cwd, 'shared.txt'), 'beta\n') });
    handle.registry.register(new MockWorkerAdapter(behaviors));

    const bossAdapter = new MockBossAdapter();
    bossAdapter.mode = 'leave';
    handle.registry.register(bossAdapter);

    const repo = initRepo({ 'README.md': 'hello\n' });
    const task = await createGitTask(handle, repo, `dag-human-${randomUUID()}`);

    const events: NormalizedEvent[] = [];
    const unsubscribe = handle.eventBus.subscribe(task.id, (event) => events.push(event));

    const scheduler = new DagScheduler({
      repos: handle.repos,
      eventBus: handle.eventBus,
      registry: handle.registry,
      processManager: handle.processManager,
      diffWatcher: handle.diffWatcher,
    });

    const plan = makePlan([
      makeSubtask('w1', '写 shared', [], ['shared.txt']),
      makeSubtask('w2', '写 shared', [], ['shared.txt']),
    ]);

    const result = await scheduler.executePlan(task.id, plan, MULTI_AGENT_CONFIG);

    expect(result.status).toBe('awaiting_human');
    expect(result.conflictedFiles).toEqual(expect.arrayContaining(['shared.txt']));
    expect(handle.repos.getTask(task.id)?.status).toBe('awaiting_human');
    expect(events.map((event) => event.type)).toContain('merge.conflict');
    expect(events.map((event) => event.type)).not.toContain('merge.completed');

    unsubscribe();
  });

  it('并发 Worker 执行中途 stopTask 全部收到 AbortSignal 且 sub-worktree 彻底清理', async () => {
    const handle = await boot();
    handle.repos.upsertEngine(mockEngine('mock'));
    handle.repos.upsertEngine(mockEngine('mock-boss'));

    const workerAdapter = new BlockingWorkerAdapter();
    handle.registry.register(workerAdapter);

    const repo = initRepo({ 'README.md': 'hello\n' });
    const task = await createGitTask(handle, repo, `dag-stop-${randomUUID()}`);

    const scheduler = new DagScheduler({
      repos: handle.repos,
      eventBus: handle.eventBus,
      registry: handle.registry,
      processManager: handle.processManager,
      diffWatcher: handle.diffWatcher,
    });

    const plan = makePlan([
      makeSubtask('w1', '阻塞 1', [], ['w1.txt']),
      makeSubtask('w2', '阻塞 2', [], ['w2.txt']),
    ]);

    const execution = scheduler.executePlan(task.id, plan, MULTI_AGENT_CONFIG);

    await waitFor(() => workerAdapter.startedCount === 2);
    const stopped = await scheduler.stopTask(task.id);
    expect(stopped).toBe(true);

    const result = await execution;
    expect(result.status).toBe('stopped');
    expect(workerAdapter.abortedCount).toBe(2);
    expect(handle.repos.getTask(task.id)?.status).toBe('stopped');

    const worktreeDir = path.join(repo, '.crewdesk', 'worktrees');
    const entries = readdirSync(worktreeDir);
    expect(entries.filter((name) => name.includes('-w1-') || name.includes('-w2-'))).toEqual([]);
  });
});
