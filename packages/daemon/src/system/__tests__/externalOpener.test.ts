import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startDaemonServer, type DaemonServerHandle } from '../../server.js';
import {
  assertAllowedTargetPath,
  detectExternalApps,
  ExternalOpenError,
  openPathInExternalApp,
} from '../externalOpener.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe('externalOpener 与全局 /api/events SSE', () => {
  it('detectExternalApps 能按平台探测编辑器/终端/文件管理器，并支持 CLI 回退', async () => {
    const appsDarwin = await detectExternalApps({
      platform: 'darwin',
      homeDir: '/Users/demo',
      pathExists: async (p) => p === '/Applications/Cursor.app' || p === '/Applications/Devin.app',
      exec: async (cmd, args) => {
        if (cmd === 'which' && args[0] === 'code') {
          return { stdout: '/usr/local/bin/code\n', stderr: '' };
        }
        throw new Error('not found');
      },
    });

    const mapDarwin = new Map(appsDarwin.map((item) => [item.id, item]));
    expect(mapDarwin.get('cursor')?.available).toBe(true);
    expect(mapDarwin.get('devin')?.available).toBe(true);
    expect(mapDarwin.get('vscode')?.available).toBe(true);
    expect(mapDarwin.get('zed')?.available).toBe(false);
    expect(mapDarwin.get('terminal')?.available).toBe(true);
    expect(mapDarwin.get('finder')?.available).toBe(true);

    const appsLinux = await detectExternalApps({
      platform: 'linux',
      exec: async (cmd, args) => {
        if (cmd === 'which' && (args[0] === 'xdg-open' || args[0] === 'cursor')) {
          return { stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
        }
        throw new Error('not found');
      },
    });
    const mapLinux = new Map(appsLinux.map((item) => [item.id, item]));
    expect(mapLinux.get('cursor')?.available).toBe(true);
    expect(mapLinux.get('finder')?.label).toBe('文件管理器');
    expect(mapLinux.get('finder')?.available).toBe(true);
    expect(mapLinux.get('iterm')?.available).toBe(false);
  });

  it('assertAllowedTargetPath 与 openPathInExternalApp 严格校验白名单目录并使用 execFile', async () => {
    const allowedRoot = makeTempDir('crewdesk-allowed-');
    const worktreeSub = path.join(allowedRoot, '.crewdesk', 'worktrees', 't-1');
    mkdirSync(worktreeSub, { recursive: true });
    const outsideDir = makeTempDir('crewdesk-outside-');

    const resolvedSub = await assertAllowedTargetPath(worktreeSub, [allowedRoot]);
    expect(resolvedSub).toBe(realpathSync(worktreeSub));

    await expect(assertAllowedTargetPath(outsideDir, [allowedRoot])).rejects.toThrow(
      ExternalOpenError,
    );
    await expect(
      assertAllowedTargetPath(path.join(allowedRoot, 'missing-dir'), [allowedRoot]),
    ).rejects.toMatchObject({ status: 404 });

    const calls: Array<{ command: string; args: string[] }> = [];
    const opened = await openPathInExternalApp(
      { path: worktreeSub, appId: 'cursor' },
      [allowedRoot],
      {
        platform: 'darwin',
        homeDir: '/Users/demo',
        pathExists: async (p) => p === '/Applications/Cursor.app',
        exec: async (command, args) => {
          calls.push({ command, args });
          return { stdout: '', stderr: '' };
        },
      },
    );

    expect(opened.ok).toBe(true);
    expect(calls).toEqual([
      {
        command: 'open',
        args: ['-a', '/Applications/Cursor.app', realpathSync(worktreeSub)],
      },
    ]);

    const devinCalls: Array<{ command: string; args: string[] }> = [];
    const openedDevin = await openPathInExternalApp(
      { path: worktreeSub, appId: 'devin' },
      [allowedRoot],
      {
        platform: 'darwin',
        homeDir: '/Users/demo',
        pathExists: async (p) => p === '/Applications/Devin.app',
        exec: async (command, args) => {
          devinCalls.push({ command, args });
          return { stdout: '', stderr: '' };
        },
      },
    );
    expect(openedDevin.ok).toBe(true);
    expect(devinCalls).toEqual([
      {
        command: 'open',
        args: ['-a', '/Applications/Devin.app', realpathSync(worktreeSub)],
      },
    ]);
  });

  it('HTTP 接口校验越界路径返回 400，且 GET /api/events 只推送高信号事件', async () => {
    const dataDir = makeTempDir('crewdesk-sys-data-');
    const repoDir = makeTempDir('crewdesk-sys-repo-');
    const unregDir = makeTempDir('crewdesk-sys-unreg-');

    const handle = await startDaemonServer({
      port: 0,
      dbPath: path.join(dataDir, 'state.db'),
      heartbeatIntervalMs: 60_000,
    });
    handles.push(handle);

    const project = handle.repos.ensureProject({
      rootPath: repoDir,
      name: 'sys-repo',
      isGitRepo: false,
    });
    const now = Date.now();
    const task = handle.repos.createTask({
      id: 'task-sse-1',
      projectId: project.id,
      title: '测试全局事件',
      targetDir: repoDir,
      isGitRepo: false,
      worktreePath: null,
      branchName: null,
      orchestrationMode: 'single',
      autoApprovePlan: false,
      defaultEngineId: 'pi-main',
      defaultModel: null,
      status: 'idle',
      plan: null,
      multiAgentConfig: null,
      reviewResult: null,
      reportPath: null,
      createdAt: now,
      updatedAt: now,
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // 1) 外部应用列表接口
    const appsRes = await fetch(`${baseUrl}/api/system/external-apps`);
    expect(appsRes.status).toBe(200);
    const appsBody = (await appsRes.json()) as { apps: Array<{ id: string }> };
    expect(appsBody.apps.length).toBeGreaterThan(0);

    // 2) 未登记目录必须返回 400 拒绝打开
    const rejectRes = await fetch(`${baseUrl}/api/system/open-external`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: unregDir, appId: 'finder' }),
    });
    expect(rejectRes.status).toBe(400);

    // 3) 全局 SSE 过滤低频高信号事件
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    if (reader === undefined) return;

    const decoder = new TextDecoder();
    let buffer = '';

    // 等待服务端写出 : connected 首帧，确认订阅已注册
    while (!buffer.includes(': connected')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }

    // 先发一条低信号 text_delta（应被过滤），再发一条高信号 plan.ready
    handle.eventBus.publish({
      taskId: task.id,
      nodeId: 'node-1',
      agentId: 'pi-main',
      type: 'node.text_delta',
      summary: 'streaming chunk',
    });
    handle.eventBus.publish({
      taskId: task.id,
      nodeId: 'node-1',
      agentId: 'pi-main',
      type: 'plan.ready',
      summary: '方案已生成，等待审批',
    });

    while (!buffer.includes('event: plan.ready')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }

    expect(buffer).toContain('event: plan.ready');
    expect(buffer).not.toContain('node.text_delta');

    controller.abort();
    await reader.cancel().catch(() => undefined);
  });
});
