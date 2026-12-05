import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { AbortError } from './base.js';

interface SpawnMeta {
  taskId: string;
  nodeId: string;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

interface ManagedProcess {
  pid: number;
  taskId: string;
  nodeId: string;
  child: ChildProcessWithoutNullStreams;
  abortController: AbortController;
  abortListener: () => void;
}

const DEFAULT_GRACE_MS = 1500;

/**
 * 统一子进程组托管器。
 *
 * 不变量：
 * - 所有异步 CLI 子进程必须支持 `AbortSignal` 取消；
 * - 取消或退出时必须回收整组子进程，不留孤儿进程；
 * - 子进程 close 后立刻从活跃表移除并摘除 abort 监听器，防止内存泄漏。
 */
export class ProcessManager {
  private readonly active = new Map<string, ManagedProcess>();

  spawn(meta: SpawnMeta): ChildProcessWithoutNullStreams {
    if (meta.signal.aborted) {
      throw new AbortError('任务已取消，拒绝启动子进程');
    }

    const child = spawn(meta.command, meta.args, {
      cwd: meta.cwd,
      env: meta.env ?? process.env,
      // 为什么 POSIX 上必须 detached: true：
      // 子进程可能再派生孙进程（例如 CLI 内部又启动 git / linter）。
      // 若只在父进程上 SIGTERM，孙进程会脱离控制变成孤儿；
      // detached 让子进程成为独立进程组领头，之后可用 `process.kill(-pid, ...)` 整组回收。
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const abortController = new AbortController();
    const nodeId = meta.nodeId;

    const abortListener = (): void => {
      // abort 事件是同步回调，这里只能 fire-and-forget；terminateGroup 内部保证幂等。
      void this.terminateGroup(child);
    };

    const closeListener = (): void => {
      meta.signal.removeEventListener('abort', abortListener);
      this.active.delete(nodeId);
    };

    const errorListener = (): void => {
      // spawn 失败（如 ENOENT）时 Node 会发出 error 事件；
      // 必须挂监听器避免未处理 error 把整个 Daemon 打崩，具体失败由 run() 通过 close/error 感知。
      meta.signal.removeEventListener('abort', abortListener);
      this.active.delete(nodeId);
    };

    meta.signal.addEventListener('abort', abortListener);
    child.once('close', closeListener);
    child.once('error', errorListener);

    this.active.set(nodeId, {
      pid: child.pid ?? -1,
      taskId: meta.taskId,
      nodeId,
      child,
      abortController,
      abortListener,
    });

    return child;
  }

  abortTask(taskId: string): Promise<void> {
    const targets = [...this.active.values()].filter((entry) => entry.taskId === taskId);
    return this.terminateAll(targets);
  }

  abortNode(nodeId: string): Promise<void> {
    const entry = this.active.get(nodeId);
    return entry === undefined ? Promise.resolve() : this.terminateGroup(entry.child);
  }

  killAll(): Promise<void> {
    return this.terminateAll([...this.active.values()]);
  }

  activeCount(): number {
    return this.active.size;
  }

  private terminateAll(targets: ManagedProcess[]): Promise<void> {
    return Promise.all(targets.map((entry) => this.terminateGroup(entry.child))).then(() => undefined);
  }

  /**
   * 优雅终止子进程组：先 SIGTERM，宽限期后仍存活再 SIGKILL。
   *
   * 为什么必须发 `process.kill(-pid, signal)` 而不是 `child.kill(signal)`：
   * - `-pid` 是 POSIX 进程组语义，能把信号广播给该组内所有孙进程；
   * - 只用 `child.kill` 只会命中进程组领头，可能留下仍在读文件或跑命令的孤儿孙进程；
   * - Windows 不支持负 pid，因此降级为 `child.kill`（Windows 上默认子进程不创建新组）。
   */
  private async terminateGroup(child: ChildProcessWithoutNullStreams, graceMs = DEFAULT_GRACE_MS): Promise<void> {
    const pid = child.pid;
    if (pid === undefined || pid <= 0) {
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程可能已经退出，忽略竞争窗口内的重复 kill。
      }
      return;
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        // 进程组可能刚好退出，此时直接 fallback 到单进程 kill。
        try {
          child.kill('SIGTERM');
        } catch {
          return;
        }
      }
    } else {
      try {
        child.kill('SIGTERM');
      } catch {
        return;
      }
    }

    const exited = await waitForExit(child, graceMs);
    if (exited) return;

    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // 已退出。
        }
      }
    } else {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已退出。
      }
    }
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }

    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);

    child.once('exit', onExit);
  });
}
