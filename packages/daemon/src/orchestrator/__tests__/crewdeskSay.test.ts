import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  AgentSayResponse,
  CrewMember,
  EngineProfile,
  Project,
  Task,
  TeamMessage,
  WaitBoardReplyResponse,
} from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import {
  mergeProcessEnv,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
  type ProbeResult,
} from '../../adapters/base.js';
import type { ProcessManager } from '../../adapters/processManager.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];
const prevBinDir = process.env.CREWDESK_BIN_DIR;

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h !== undefined) await h.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
  if (prevBinDir === undefined) {
    delete process.env.CREWDESK_BIN_DIR;
  } else {
    process.env.CREWDESK_BIN_DIR = prevBinDir;
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-say-repo-'));
  tempDirs.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'qa@crewdesk.local']);
  git(dir, ['config', 'user.name', 'CrewDesk QA']);
  writeFileSync(path.join(dir, '.gitignore'), '.crewdesk/\nnode_modules/\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

function createTempBinDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-bin-'));
  tempDirs.push(dir);
  process.env.CREWDESK_BIN_DIR = dir;
  return dir;
}

function mockEngine(
  id: string,
  displayName: string,
  adapterType: 'agy' | 'codex' | 'claude' | 'pi',
): EngineProfile {
  return {
    id,
    adapterType,
    displayName,
    binaryPath: 'mock',
    defaultModel: 'mock-model',
    extraArgs: [],
    status: 'available',
    avatarKey: adapterType,
  };
}

class ScriptedAdapter implements AgentAdapter {
  readonly calls: AgentRunOptions[] = [];

  constructor(
    readonly adapterType: 'agy' | 'codex' | 'claude' | 'pi',
    private readonly handler: (
      options: AgentRunOptions,
      index: number,
    ) => Promise<AgentRunResult> | AgentRunResult,
  ) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.calls.push(options);
    return this.handler(options, this.calls.length - 1);
  }

  async probe(): Promise<ProbeResult> {
    return { available: true, version: 'mock-1.0' };
  }
}

async function apiJson<T>(
  handle: DaemonServerHandle,
  urlPath: string,
  method = 'GET',
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: T }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}${urlPath}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(headers ?? {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as T };
}

function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      Promise.resolve(predicate())
        .then((ok) => {
          if (ok) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error('waitFor 超时'));
            return;
          }
          setTimeout(tick, 20);
        })
        .catch(reject);
    };
    tick();
  });
}

function runSpawnedScript(
  processManager: ProcessManager,
  options: AgentRunOptions,
  inlineJs: string,
): Promise<{ code: number | null; stdout: string; stderr: string; aborted: boolean }> {
  return new Promise((resolve) => {
    const child = processManager.spawn({
      taskId: options.taskId,
      nodeId: options.nodeId,
      command: process.execPath,
      args: ['-e', inlineJs],
      cwd: options.cwd,
      env: mergeProcessEnv(options.env),
      signal: options.signal,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('close', (code) => {
      resolve({ code, stdout, stderr, aborted: options.signal.aborted });
    });
  });
}

describe('阶段 3：crewdesk-say 实时群聊网关、防死锁等待图与 pause-all 进程回收', () => {
  it('校验令牌鉴权，且真实子进程可通过 crewdesk-say --to --wait 阻塞取回队友结论后再写文件', async () => {
    const binDir = createTempBinDir();
    const repoDir = initRepo({ 'README.md': '# crewdesk-say-test\n' });

    let serverHandle!: DaemonServerHandle;
    const piAdapter = new ScriptedAdapter('pi', async (options) => {
      // 在子进程中直接调用 PATH 里的 crewdesk-say 可执行文件向 @backend 提问并阻塞等待回复
      const inlineJs = `
        const { execFileSync } = require('node:child_process');
        const fs = require('node:fs');
        const path = require('node:path');
        const reply = execFileSync('crewdesk-say', ['--to', '@backend', '--wait', '返回字段是什么？'], {
          encoding: 'utf8',
        });
        fs.writeFileSync(path.join(process.cwd(), 'contract-from-wait.txt'), reply, 'utf8');
        process.stdout.write(reply);
      `;
      const res = await runSpawnedScript(serverHandle.processManager, options, inlineJs);
      if (res.code !== 0) {
        throw new Error(`frontend child failed (${res.code}): ${res.stderr}`);
      }
      return {
        finalText: '前端已依据后端回复落盘契约文件',
        sessionId: 'sess-fe-wait',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    });

    const codexAdapter = new ScriptedAdapter('codex', async (options) => {
      expect(options.prompt).toContain('返回字段是什么？');
      expect(options.prompt).toContain('crewdesk-say');
      return {
        finalText: '接口字段统一返回 userId',
        sessionId: 'sess-be-reply',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    });

    serverHandle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(serverHandle);
    serverHandle.repos.upsertEngine(mockEngine('mock-pi', 'Frontend', 'pi'));
    serverHandle.repos.upsertEngine(mockEngine('mock-codex', 'Backend', 'codex'));
    serverHandle.registry.register(piAdapter);
    serverHandle.registry.register(codexAdapter);

    // 验证已生成可执行 crewdesk-say
    expect(existsSync(path.join(binDir, 'crewdesk-say'))).toBe(true);

    const projRes = await apiJson<{ project: Project }>(serverHandle, '/api/projects', 'POST', {
      name: 'Say Gateway Project',
      rootPath: repoDir,
      worktreeIsolationMode: 'direct',
    });
    expect(projRes.status).toBe(201);

    const taskRes = await apiJson<{ task: Task }>(serverHandle, '/api/tasks', 'POST', {
      projectId: projRes.body.project.id,
      title: '测试 crewdesk-say --wait',
      engineId: 'mock-pi',
      orchestrationMode: 'multi',
      teamSubMode: 'group_chat',
    });
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.body.task.id;

    await apiJson(serverHandle, `/api/tasks/${taskId}/crew`, 'POST', {
      handle: 'frontend',
      displayName: '前端',
      engineId: 'mock-pi',
      writable: true,
    });
    await apiJson(serverHandle, `/api/tasks/${taskId}/crew`, 'POST', {
      handle: 'backend',
      displayName: '后端',
      engineId: 'mock-codex',
      writable: true,
    });

    // 1. 无效或缺失 token 访问网关应返回 401
    const unauthSay = await apiJson<{ error: string }>(
      serverHandle,
      `/api/tasks/${taskId}/board/agent-say`,
      'POST',
      { senderHandle: 'frontend', content: '偷发消息' },
      { 'x-crewdesk-board-token': 'invalid-token' },
    );
    expect(unauthSay.status).toBe(401);
    expect(unauthSay.body.error).toBe('unauthorized');

    const unauthWait = await apiJson<{ error: string }>(
      serverHandle,
      `/api/tasks/${taskId}/board/wait-reply?forHandle=frontend&afterSeq=1&fromHandles=backend`,
      'GET',
    );
    expect(unauthWait.status).toBe(401);

    // 2. 人类 @frontend 启动协作，@frontend 子进程在执行中途阻塞调用 crewdesk-say --wait
    const postRes = await apiJson<{ message: TeamMessage }>(
      serverHandle,
      `/api/tasks/${taskId}/board/messages`,
      'POST',
      { content: '@frontend 请向后端确认并落盘契约' },
    );
    expect(postRes.status).toBe(201);

    await waitFor(() => {
      const targetFile = path.join(repoDir, 'contract-from-wait.txt');
      return existsSync(targetFile) && codexAdapter.calls.length === 1;
    }, 10_000);

    await waitFor(() => {
      const boardRes = serverHandle.repos.listTeamMessages(taskId);
      return boardRes.some((m) => m.senderHandle === 'frontend' && m.content.includes('落盘契约文件'));
    }, 5_000);

    const written = readFileSync(path.join(repoDir, 'contract-from-wait.txt'), 'utf8');
    expect(written).toContain('@backend');
    expect(written).toContain('接口字段统一返回 userId');
    expect(serverHandle.processManager.activeCount()).toBe(0);
  });

  it('在 wait-for 等待图存在环路 (alpha -> beta -> alpha) 时拒绝并返回 409 deadlock_detected', async () => {
    createTempBinDir();
    const repoDir = initRepo({ 'README.md': 'deadlock\n' });

    let betaRunningResolve!: () => void;
    const betaRunning = new Promise<void>((resolve) => {
      betaRunningResolve = resolve;
    });
    const codexAdapter = new ScriptedAdapter('codex', async (options) => {
      betaRunningResolve();
      await new Promise<void>((resolve) => {
        if (options.signal.aborted) {
          resolve();
          return;
        }
        options.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        finalText: 'beta 收到终止信号后安全退出',
        sessionId: 'sess-beta',
        exitCode: 0,
        aborted: true,
        quotaExceeded: false,
      };
    });

    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(handle);
    handle.repos.upsertEngine(mockEngine('mock-codex', 'Codex', 'codex'));
    handle.registry.register(codexAdapter);

    const projRes = await apiJson<{ project: Project }>(handle, '/api/projects', 'POST', {
      name: 'Deadlock Test',
      rootPath: repoDir,
      worktreeIsolationMode: 'direct',
    });
    const taskRes = await apiJson<{ task: Task }>(handle, '/api/tasks', 'POST', {
      projectId: projRes.body.project.id,
      title: '死锁拦截测试',
      engineId: 'mock-codex',
      orchestrationMode: 'multi',
    });
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.body.task.id;
    await apiJson(handle, `/api/tasks/${taskId}/mode`, 'PATCH', {
      orchestrationMode: 'multi',
      teamSubMode: 'group_chat',
    });

    await apiJson(handle, `/api/tasks/${taskId}/crew`, 'POST', {
      handle: 'alpha',
      displayName: 'Alpha',
      engineId: 'mock-codex',
      writable: true,
    });
    await apiJson(handle, `/api/tasks/${taskId}/crew`, 'POST', {
      handle: 'beta',
      displayName: 'Beta',
      engineId: 'mock-codex',
      writable: true,
    });

    const token = handle.teamBoardRouter.getOrCreateBoardToken(taskId);
    const sayRes = await apiJson<AgentSayResponse>(
      handle,
      `/api/tasks/${taskId}/board/agent-say`,
      'POST',
      { senderHandle: 'alpha', content: '@beta 请先给出接口地址', targetHandles: ['beta'], expectReply: true },
      { 'x-crewdesk-board-token': token },
    );
    expect(sayRes.status).toBe(201);
    await betaRunning;

    // 挂起等待 alpha -> beta
    let earlyWaitResult: { status: number; body: WaitBoardReplyResponse } | null = null;
    const waitPromise = apiJson<WaitBoardReplyResponse>(
      handle,
      `/api/tasks/${taskId}/board/wait-reply?forHandle=alpha&afterSeq=${sayRes.body.message.seq}&fromHandles=beta&timeoutMs=10000`,
      'GET',
      undefined,
      { 'x-crewdesk-board-token': token },
    ).then((res) => {
      earlyWaitResult = res;
      return res;
    });

    // 确保 waitingOn 已登记后再发起 beta -> alpha 反向 --wait 请求
    await new Promise((r) => setTimeout(r, 80));
    expect(earlyWaitResult).toBeNull();

    const cycleSayRes = await apiJson<{ error: string; cycle: string[] }>(
      handle,
      `/api/tasks/${taskId}/board/agent-say`,
      'POST',
      { senderHandle: 'beta', content: '@alpha 先告诉我表名', targetHandles: ['alpha'], expectReply: true },
      { 'x-crewdesk-board-token': token },
    );
    expect(cycleSayRes.status).toBe(409);
    expect(cycleSayRes.body.error).toBe('deadlock_detected');
    expect(cycleSayRes.body.cycle).toEqual(['beta', 'alpha', 'beta']);

    // 暂停全部可立即释放挂起等待与阻塞中的 beta 成员
    const pauseRes = await apiJson<{ ok: boolean; stoppedCount: number; releasedWaiters: number }>(
      handle,
      `/api/tasks/${taskId}/board/pause-all`,
      'POST',
    );
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.releasedWaiters).toBe(1);

    const waitFinished = await waitPromise;
    expect(waitFinished.status).toBe(200);
    expect(waitFinished.body.cancelled).toBe(true);
  });

  it('支持 maxAutoHops 护栏通知 @human、只读成员强制 readonly，且 pause-all 立即回收子进程并释放等待', async () => {
    createTempBinDir();
    const repoDir = initRepo({ 'README.md': 'guardrail\n' });
    let serverHandle!: DaemonServerHandle;

    let workerStartedResolve!: () => void;
    const workerStarted = new Promise<void>((resolve) => {
      workerStartedResolve = resolve;
    });

    const codexAdapter = new ScriptedAdapter('codex', async (options) => {
      workerStartedResolve();
      // 模拟长期阻塞的子进程，验证 pause-all 能中止信号并回收整组子进程
      await runSpawnedScript(serverHandle.processManager, options, 'setInterval(() => {}, 1000);');
      return {
        finalText: 'worker aborted',
        sessionId: 'sess-worker',
        exitCode: 0,
        aborted: options.signal.aborted,
        quotaExceeded: false,
      };
    });

    const claudeAdapter = new ScriptedAdapter('claude', (options) => {
      expect(options.executionMode).toBe('readonly');
      return {
        finalText: '只读顾问审查完成，无需改动',
        sessionId: 'sess-rev-ro',
        exitCode: 0,
        aborted: false,
        quotaExceeded: false,
      };
    });

    serverHandle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(serverHandle);
    serverHandle.repos.upsertEngine(mockEngine('mock-codex', 'Worker', 'codex'));
    serverHandle.repos.upsertEngine(mockEngine('mock-claude', 'Reviewer', 'claude'));
    serverHandle.registry.register(codexAdapter);
    serverHandle.registry.register(claudeAdapter);

    const projRes = await apiJson<{ project: Project }>(serverHandle, '/api/projects', 'POST', {
      name: 'Guardrail Project',
      rootPath: repoDir,
      worktreeIsolationMode: 'direct',
    });

    const taskRes = await apiJson<{ task: Task }>(serverHandle, '/api/tasks', 'POST', {
      projectId: projRes.body.project.id,
      title: '护栏与紧急暂停测试',
      engineId: 'mock-claude',
      orchestrationMode: 'multi',
    });
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.body.task.id;

    const cfgRes = await apiJson<{ task: Task }>(serverHandle, `/api/tasks/${taskId}/config`, 'PATCH', {
      multiAgentConfig: {
        bossEngineId: 'mock-claude',
        bossModel: null,
        maxConcurrency: 2,
        maxAutoHops: 2,
        workerEngineIds: ['mock-codex'],
        reviewerEngineId: 'mock-claude',
        reviewerModel: null,
      },
    });
    expect(cfgRes.status).toBe(200);

    const modeRes = await apiJson<{ task: Task }>(serverHandle, `/api/tasks/${taskId}/mode`, 'PATCH', {
      orchestrationMode: 'multi',
      teamSubMode: 'group_chat',
    });
    expect(modeRes.status).toBe(200);

    await apiJson<{ member: CrewMember }>(serverHandle, `/api/tasks/${taskId}/crew`, 'POST', {
      handle: 'reviewer',
      displayName: '只读架构师',
      engineId: 'mock-claude',
      writable: false,
    });
    await apiJson<{ member: CrewMember }>(serverHandle, `/api/tasks/${taskId}/crew`, 'POST', {
      handle: 'worker',
      displayName: '开发',
      engineId: 'mock-codex',
      writable: true,
    });

    // 1. 验证 writable: false -> executionMode === 'readonly'
    await apiJson(serverHandle, `/api/tasks/${taskId}/board/messages`, 'POST', {
      content: '@reviewer 请只读审阅一次',
    });
    await waitFor(() => claudeAdapter.calls.length === 1, 5_000);

    // 2. 验证 maxAutoHops: 2 护栏（将 worker 的跳数推进到 2 后触发 @reviewer -> hopLimitReached）
    const token = serverHandle.teamBoardRouter.getOrCreateBoardToken(taskId);
    const hop1Res = await apiJson<AgentSayResponse>(
      serverHandle,
      `/api/tasks/${taskId}/board/agent-say`,
      'POST',
      { senderHandle: 'reviewer', content: '@worker 第 1 跳', targetHandles: ['worker'] },
      { 'x-crewdesk-board-token': token },
    );
    expect(hop1Res.body.hopLimitReached).toBe(false);

    // 等待 worker 启动长阻塞子进程（其当前跳数为 2）
    await workerStarted;
    await waitFor(() => serverHandle.processManager.activeCount() === 1, 5_000);

    // 此时 worker 在 hop=2 尝试继续 @reviewer，应立刻触发 maxAutoHops=2 护栏
    const hop2Res = await apiJson<AgentSayResponse>(
      serverHandle,
      `/api/tasks/${taskId}/board/agent-say`,
      'POST',
      { senderHandle: 'worker', content: '@reviewer 请再审一轮', targetHandles: ['reviewer'] },
      { 'x-crewdesk-board-token': token },
    );
    expect(hop2Res.status).toBe(201);
    expect(hop2Res.body.hopLimitReached).toBe(true);
    expect(hop2Res.body.wokenHandles).toEqual([]);

    const boardAfterHop = serverHandle.repos.listTeamMessages(taskId);
    expect(
      boardAfterHop.some((m) => m.senderType === 'system' && m.mentions.includes('human') && m.content.includes('2 轮')),
    ).toBe(true);

    // 3. 挂起一个 wait-reply 后调用 pause-all，验证释放 waiter + 回收全部子进程
    const blockedWaitPromise = apiJson<WaitBoardReplyResponse>(
      serverHandle,
      `/api/tasks/${taskId}/board/wait-reply?forHandle=reviewer&afterSeq=${hop2Res.body.message.seq}&fromHandles=worker&timeoutMs=15000`,
      'GET',
      undefined,
      { 'x-crewdesk-board-token': token },
    );
    await new Promise((r) => setTimeout(r, 30));

    const pauseAllRes = await apiJson<{ ok: boolean; stoppedCount: number; releasedWaiters: number }>(
      serverHandle,
      `/api/tasks/${taskId}/board/pause-all`,
      'POST',
    );
    expect(pauseAllRes.status).toBe(200);
    expect(pauseAllRes.body.ok).toBe(true);
    expect(pauseAllRes.body.stoppedCount).toBeGreaterThanOrEqual(1);
    expect(pauseAllRes.body.releasedWaiters).toBe(1);

    const released = await blockedWaitPromise;
    expect(released.body.cancelled).toBe(true);

    await waitFor(() => serverHandle.processManager.activeCount() === 0, 5_000);
  });
});
