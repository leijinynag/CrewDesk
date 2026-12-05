import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { EngineProfile, NormalizedEvent, Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import type {
  AgentAdapter,
  AgentRunOptions,
  AgentRunResult,
  ProbeResult,
} from '../../adapters/base.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

type MockMode = 'ok' | 'quota' | 'block';

class MockAdapter implements AgentAdapter {
  readonly adapterType = 'custom' as const;
  mode: MockMode = 'ok';
  lastSessionId: string | undefined;

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.lastSessionId = options.sessionId;

    options.onEvent({
      taskId: options.taskId,
      nodeId: options.nodeId,
      agentId: options.agentId,
      type: 'node.text_delta',
      summary: 'mock delta',
      payload: { delta: 'mock delta' },
    });

    if (this.mode === 'quota') {
      options.onEvent({
        taskId: options.taskId,
        nodeId: options.nodeId,
        agentId: options.agentId,
        type: 'node.quota_exceeded',
        summary: '检测到限流',
        payload: { message: 'quota exceeded' },
      });
      return {
        finalText: '',
        sessionId: options.sessionId ?? 'sess-quota',
        exitCode: 0,
        aborted: false,
        quotaExceeded: true,
      };
    }

    if (this.mode === 'block') {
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
      return {
        finalText: '',
        sessionId: options.sessionId ?? 'sess-block',
        exitCode: 0,
        aborted: true,
        quotaExceeded: false,
      };
    }

    return {
      finalText: 'done',
      sessionId: options.sessionId ?? 'sess-new',
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    };
  }

  async probe(_binaryPath?: string): Promise<ProbeResult> {
    return { available: true, version: 'mock-1.0' };
  }
}

function mockEngine(): EngineProfile {
  return {
    id: 'mock',
    adapterType: 'custom',
    displayName: 'Mock Adapter',
    binaryPath: 'mock',
    defaultModel: 'mock-model',
    extraArgs: [],
    status: 'available',
    avatarKey: 'mock',
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initGitRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-sr-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@crewdesk.local']);
  git(dir, ['config', 'user.name', 'CrewDesk Test']);
  writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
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

async function createTask(handle: DaemonServerHandle, targetDir: string): Promise<Task> {
  const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: '单 Agent 测试任务',
      targetDir,
      engineId: 'mock',
      orchestrationMode: 'single',
    }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { task: Task };
  return body.task;
}

async function sendMessage(
  handle: DaemonServerHandle,
  taskId: string,
  content = '请执行测试',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${taskId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function registerMock(handle: DaemonServerHandle, mode: MockMode = 'ok'): MockAdapter {
  const adapter = new MockAdapter();
  adapter.mode = mode;
  handle.repos.upsertEngine(mockEngine());
  handle.registry.register(adapter);
  return adapter;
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

describe('单 Agent 编排器 HTTP 闭环', () => {
  it('GET /api/engines 返回预置 4 引擎', async () => {
    const handle = await boot();
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/engines`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as { engines: EngineProfile[] };
    expect(body.engines).toHaveLength(4);
    expect(body.engines.map((engine) => engine.id).sort()).toEqual(['agy', 'claude', 'codex', 'pi']);
  });

  it('两个并行任务并发执行，互不阻塞且事件闭环完整', async () => {
    const handle = await boot();
    registerMock(handle, 'ok');

    const dirA = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-sr-a-'));
    const dirB = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-sr-b-'));
    tempDirs.push(dirA, dirB);

    const taskA = await createTask(handle, dirA);
    const taskB = await createTask(handle, dirB);

    const [resA, resB] = await Promise.all([
      sendMessage(handle, taskA.id),
      sendMessage(handle, taskB.id),
    ]);

    expect(resA.status).toBe(202);
    expect(resB.status).toBe(202);

    await waitFor(() => handle.repos.getTask(taskA.id)?.status === 'idle');
    await waitFor(() => handle.repos.getTask(taskB.id)?.status === 'idle');

    const eventTypesA = handle.repos.listEventsAfter(taskA.id, 0).map((event) => event.type);
    expect(eventTypesA).toEqual(expect.arrayContaining(['user.message', 'node.started', 'node.text_delta', 'node.completed']));
    expect(eventTypesA.indexOf('user.message')).toBeLessThan(eventTypesA.indexOf('node.started'));
    expect(eventTypesA.indexOf('node.started')).toBeLessThan(eventTypesA.indexOf('node.text_delta'));
    expect(eventTypesA.indexOf('node.text_delta')).toBeLessThan(eventTypesA.indexOf('node.completed'));

    const nodeA = handle.repos.listNodes(taskA.id)[0];
    expect(nodeA?.status).toBe('done');
    expect(nodeA?.sessionId).toBe('sess-new');
  });

  it('同一任务运行中再次发消息返回 409 Conflict', async () => {
    const handle = await boot();
    registerMock(handle, 'block');

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-sr-busy-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir);

    const first = await sendMessage(handle, task.id);
    expect(first.status).toBe(202);

    const second = await sendMessage(handle, task.id, '再次执行');
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('task_busy');
  });

  it('第二轮发消息正确复用第一轮写回的 sessionId', async () => {
    const handle = await boot();
    const adapter = registerMock(handle, 'ok');

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-sr-session-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir);

    const first = await sendMessage(handle, task.id);
    expect(first.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'idle');

    const second = await sendMessage(handle, task.id, '继续');
    expect(second.status).toBe(202);
    await waitFor(() => handle.repos.listNodes(task.id).length === 2);
    await waitFor(() => handle.repos.listNodes(task.id)[1]?.status === 'done');

    expect(adapter.lastSessionId).toBe('sess-new');
    const nodes = handle.repos.listNodes(task.id);
    expect(nodes).toHaveLength(2);
    expect(nodes[1]?.sessionId).toBe('sess-new');
  });

  it('运行中调用 stop 触发 AbortSignal，节点与任务进入 stopped', async () => {
    const handle = await boot();
    registerMock(handle, 'block');

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-sr-stop-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir);

    const first = await sendMessage(handle, task.id);
    expect(first.status).toBe(202);
    await waitFor(() => handle.repos.listNodes(task.id)[0]?.status === 'working');

    const stopResponse = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${task.id}/stop`, {
      method: 'POST',
    });
    expect(stopResponse.status).toBe(200);
    const stopBody = (await stopResponse.json()) as { ok: boolean; stopped: boolean };
    expect(stopBody.ok).toBe(true);
    expect(stopBody.stopped).toBe(true);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'stopped');
    expect(handle.repos.listNodes(task.id)[0]?.status).toBe('stopped');
  });

  it('模拟限流返回 quotaExceeded，节点与任务进入 paused_quota', async () => {
    const handle = await boot();
    registerMock(handle, 'quota');

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-sr-quota-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir);

    const first = await sendMessage(handle, task.id);
    expect(first.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'paused_quota');
    expect(handle.repos.listNodes(task.id)[0]?.status).toBe('paused_quota');

    const quotaEvents = handle.repos
      .listEventsAfter(task.id, 0)
      .filter((event: NormalizedEvent) => event.type === 'node.quota_exceeded');
    expect(quotaEvents).toHaveLength(1);
  });

  it('DELETE /api/tasks/:id 正确清理任务与 worktree', async () => {
    const handle = await boot();
    registerMock(handle, 'ok');

    const repo = initGitRepo();
    const task = await createTask(handle, repo);
    expect(task.isGitRepo).toBe(true);
    expect(task.worktreePath).not.toBeNull();
    expect(existsSync(task.worktreePath!)).toBe(true);

    const deleteResponse = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${task.id}`, {
      method: 'DELETE',
    });
    expect(deleteResponse.status).toBe(200);

    expect(handle.repos.getTask(task.id)).toBeUndefined();
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(git(repo, ['branch'])).not.toContain(task.branchName!);
  });
});
