import { describe, expect, it } from 'vitest';

import { AbortError } from '../base.js';
import { ProcessManager } from '../processManager.js';

function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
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

describe('ProcessManager 进程托管', () => {
  it('AbortSignal 触发后整组回收且 activeCount 归零', async () => {
    const manager = new ProcessManager();
    const controller = new AbortController();

    const child = manager.spawn({
      taskId: 'task-abort',
      nodeId: 'node-abort',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      signal: controller.signal,
    });

    expect(manager.activeCount()).toBe(1);

    const closed = new Promise<void>((resolve) => {
      child.once('close', () => resolve());
    });

    controller.abort();
    await closed;

    expect(manager.activeCount()).toBe(0);
  });

  it('killAll 一次性清理多个活跃子进程', async () => {
    const manager = new ProcessManager();
    const controller = new AbortController();

    const children = [1, 2, 3].map((index) =>
      manager.spawn({
        taskId: 'task-kill-all',
        nodeId: `node-${index}`,
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: process.cwd(),
        signal: controller.signal,
      }),
    );

    expect(manager.activeCount()).toBe(3);

    const closed = Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            child.once('close', () => resolve());
          }),
      ),
    );

    await manager.killAll();
    await closed;

    expect(manager.activeCount()).toBe(0);
  });

  it('传入已 aborted 的 signal 直接拒绝启动且不产生子进程', () => {
    const manager = new ProcessManager();
    const controller = new AbortController();
    controller.abort();

    expect(() =>
      manager.spawn({
        taskId: 'task-pre-abort',
        nodeId: 'node-pre-abort',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: process.cwd(),
        signal: controller.signal,
      }),
    ).toThrowError(AbortError);

    expect(manager.activeCount()).toBe(0);
  });

  it('abortTask 只回收指定任务的子进程', async () => {
    const manager = new ProcessManager();
    const controller = new AbortController();

    const target = manager.spawn({
      taskId: 'task-a',
      nodeId: 'node-a',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      signal: controller.signal,
    });
    const other = manager.spawn({
      taskId: 'task-b',
      nodeId: 'node-b',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      signal: controller.signal,
    });

    const targetClosed = new Promise<void>((resolve) => target.once('close', () => resolve()));
    await manager.abortTask('task-a');
    await targetClosed;

    expect(manager.activeCount()).toBe(1);
    expect(other.exitCode).toBeNull();

    await manager.killAll();
    await waitFor(() => manager.activeCount() === 0);
  });
});
