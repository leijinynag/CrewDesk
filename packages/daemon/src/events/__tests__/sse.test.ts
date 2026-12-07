import { afterEach, describe, expect, it } from 'vitest';

import type { Task } from '@crewdesk/shared';

import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

function makeTask(overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: 'task-sse',
    title: 'SSE 测试任务',
    targetDir: '/tmp/crewdesk-sse',
    isGitRepo: false,
    worktreePath: null,
    branchName: null,
    orchestrationMode: 'single',
    autoApprovePlan: false,
    defaultEngineId: 'pi',
    defaultModel: null,
    status: 'idle',
    plan: null,
    multiAgentConfig: null,
    reviewResult: null,
    reportPath: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor 超时');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** 从 SSE 响应中读取事件 id，直到收集到 count 个后取消连接。 */
async function readEventIds(response: Response, count: number, timeoutMs = 5000): Promise<number[]> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error('SSE 响应缺少 body');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  const ids: number[] = [];
  const deadline = Date.now() + timeoutMs;

  try {
    while (ids.length < count && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('SSE 读取超时')), remaining);
        }),
      ]);

      if (result.done) break;

      buffer += decoder.decode(result.value, { stream: true }).replace(/\r\n/g, '\n');

      let frameEnd = buffer.indexOf('\n\n');
      while (frameEnd >= 0) {
        const frame = buffer.slice(0, frameEnd);
        buffer = buffer.slice(frameEnd + 2);

        for (const line of frame.split('\n')) {
          if (line.startsWith('id:')) {
            const id = Number(line.slice(3).trim());
            if (Number.isSafeInteger(id) && !ids.includes(id)) {
              ids.push(id);
            }
          }
        }

        frameEnd = buffer.indexOf('\n\n');
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return ids;
}

const handles: DaemonServerHandle[] = [];

async function boot(): Promise<DaemonServerHandle> {
  const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 50 });
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close();
  }
});

describe('Daemon HTTP/SSE 服务', () => {
  it('GET /api/health 返回 200 与正确结构', async () => {
    const handle = await boot();
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.service).toBe('crewdesk-daemon');
    expect(body.version).toBe('0.1.0');
    expect(typeof body.uptimeMs).toBe('number');
    expect(typeof body.timestamp).toBe('number');
  });

  it('GET /api/tasks/non-existent/events 返回 404', async () => {
    const handle = await boot();
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/non-existent/events`);
    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it('GET /api/tasks/:id/events 对非法 afterSeq 返回 400', async () => {
    const handle = await boot();
    for (const query of ['afterSeq=-1', 'afterSeq=abc']) {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/whatever/events?${query}`);
      expect(response.status).toBe(400);
      await response.body?.cancel();
    }
  });

  it('断线重连：afterSeq=1 时严格收到 seq=2,3,4，且断开后订阅者清零', async () => {
    const handle = await boot();
    const task = makeTask();
    handle.repos.createTask(task);

    // 先落盘 3 条历史事件（seq 1..3）。
    for (const summary of ['历史 1', '历史 2', '历史 3']) {
      handle.eventBus.publish({
        taskId: task.id,
        nodeId: 'node-1',
        agentId: 'pi',
        type: 'node.step',
        summary,
      });
    }

    const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${task.id}/events?afterSeq=1`);
    expect(response.status).toBe(200);

    // 等待服务端 SSE 路由完成订阅后再发实时事件，避免实时事件落在订阅之前。
    await waitFor(() => handle.eventBus.subscriberCount(task.id) === 1);

    handle.eventBus.publish({
      taskId: task.id,
      nodeId: 'node-1',
      agentId: 'pi',
      type: 'node.completed',
      summary: '实时 4',
    });

    const ids = await readEventIds(response, 3);
    expect(ids).toEqual([2, 3, 4]);

    // 连接取消后应触发 onAbort 清理，订阅者数量归零（无泄漏）。
    await waitFor(() => handle.eventBus.subscriberCount(task.id) === 0);
    expect(handle.eventBus.subscriberCount(task.id)).toBe(0);
  });
});
