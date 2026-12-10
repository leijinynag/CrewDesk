import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';

import type { BossPlan, Project, Task } from '@crewdesk/shared';

import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import { resolveRepoTarget } from '../git/repoConcurrency.js';

export interface VerifyGateResult {
  command: string;
  repoAlias: string;
  cwd: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
  durationMs: number;
}

export interface VerifyGateOutcome {
  allPassed: boolean;
  aborted: boolean;
  results: VerifyGateResult[];
}

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 4096;

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      process.kill(pid, signal);
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    // 进程可能已自然退出，忽略 ESRCH。
  }
}

export async function runShellVerifyCommand(input: {
  command: string;
  repoAlias: string;
  cwd: string;
  timeoutMs?: number;
  signal: AbortSignal;
}): Promise<{ result: VerifyGateResult; aborted: boolean }> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const startedAt = Date.now();

  if (input.signal.aborted) {
    return {
      aborted: true,
      result: {
        command: input.command,
        repoAlias: input.repoAlias,
        cwd: input.cwd,
        exitCode: 130,
        passed: false,
        outputTail: '任务已停止',
        durationMs: 0,
      },
    };
  }

  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'cmd.exe' : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', input.command] : ['-lc', input.command];

    const child = spawn(cmd, args, {
      cwd: input.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWin,
      windowsHide: true,
    });

    let output = '';
    let timedOut = false;
    let settled = false;

    const appendOutput = (chunk: Buffer | string): void => {
      output += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (output.length > MAX_OUTPUT_CHARS * 2) {
        output = output.slice(-MAX_OUTPUT_CHARS * 2);
      }
    };

    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    const onAbort = (): void => {
      killProcessGroup(child.pid, 'SIGTERM');
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, 'SIGTERM');
      setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 1500).unref();
    }, timeoutMs);
    timer.unref();

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
      const tail = output.slice(-MAX_OUTPUT_CHARS).trim();
      const note = timedOut ? `命令执行超时 (${timeoutMs}ms)\n${tail}` : tail;
      resolve({
        aborted: input.signal.aborted,
        result: {
          command: input.command,
          repoAlias: input.repoAlias,
          cwd: input.cwd,
          exitCode,
          passed: !input.signal.aborted && !timedOut && exitCode === 0,
          outputTail: note,
          durationMs: Date.now() - startedAt,
        },
      });
    };

    child.on('error', (err) => {
      appendOutput(err.message);
      finish(1);
    });

    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : 1);
    });
  });
}

export async function runVerifyGateForTask(
  deps: { repos: CrewRepositories; eventBus: TaskEventBus },
  task: Task,
  project: Project | undefined,
  plan: BossPlan,
  signal: AbortSignal,
  timeoutMs?: number,
): Promise<VerifyGateOutcome> {
  const seen = new Set<string>();
  const jobs: Array<{ command: string; repoAlias: string; cwd: string }> = [];

  for (const sub of plan.subtasks) {
    const alias = sub.repoAlias ?? 'primary';
    let cwd = task.worktreePath ?? task.targetDir;
    if (alias !== 'primary' || task.worktreePath === null) {
      const target = resolveRepoTarget(project, task.targetDir, alias);
      cwd = target.rootPath;
    }
    for (const rawCmd of sub.verifyCommands) {
      const command = rawCmd.trim();
      if (command.length === 0) continue;
      const key = `${cwd}::${command}`;
      if (seen.has(key)) continue;
      seen.add(key);
      jobs.push({ command, repoAlias: alias, cwd });
    }
  }

  if (jobs.length === 0) {
    return { allPassed: true, aborted: false, results: [] };
  }

  deps.eventBus.publish({
    taskId: task.id,
    nodeId: 'system',
    agentId: 'verify-gate',
    type: 'node.step',
    summary: `开始执行验证门禁（${jobs.length} 条命令）`,
  });

  const results: VerifyGateResult[] = [];
  for (const job of jobs) {
    const { result, aborted } = await runShellVerifyCommand({
      ...job,
      timeoutMs,
      signal,
    });
    results.push(result);

    if (aborted) {
      return { allPassed: false, aborted: true, results };
    }

    deps.eventBus.publish({
      taskId: task.id,
      nodeId: 'system',
      agentId: 'verify-gate',
      type: 'node.step',
      summary: result.passed
        ? `验证通过 [${result.repoAlias}] ${result.command}`
        : `验证失败 (exit=${result.exitCode}) [${result.repoAlias}] ${result.command}`,
      payload: {
        command: result.command,
        repoAlias: result.repoAlias,
        exitCode: result.exitCode,
        passed: result.passed,
        outputTail: result.outputTail.slice(-800),
      },
    });
  }

  return {
    allPassed: results.every((r) => r.passed),
    aborted: false,
    results,
  };
}

/** 采集任务/仓库工作区的简短文件变更列表，供下游波次 Worker 交接参考。 */
export function collectChangedFilesStat(cwd: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.quotePath=false', 'status', '--porcelain=v1'],
      { cwd, encoding: 'utf8', windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve([]);
          return;
        }
        const items = stdout
          .split(/\r?\n/)
          .map((line) => line.trimEnd())
          .filter((line) => line.length > 3 && !line.includes('.crewdesk/'))
          .slice(0, 20);
        resolve(items);
      },
    );
  });
}
