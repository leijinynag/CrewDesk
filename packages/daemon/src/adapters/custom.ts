import {
  AbortError,
  awaitChildExit,
  createLinkedAbortController,
  mergeProcessEnv,
  probeBinary,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
  type NormalizedEventDraft,
  type ProbeResult,
} from './base.js';
import type { ProcessManager } from './processManager.js';
import { QuotaWatchdog } from './quotaDetector.js';
import { SSEReducer } from './sseReducer.js';

export interface BuiltCustomArgs {
  args: string[];
  usesPromptPlaceholder: boolean;
}

/**
 * 构建通用 CLI 参数。
 *
 * 为什么支持 `{prompt}` / `{cwd}` 占位符：
 * - 不同自定义 CLI 的 prompt 传参方式不同：有的通过参数（如 `--prompt`），有的只能读 stdin；
 * - 检测到 `{prompt}` 时把 prompt 替换进参数，未检测到时走 stdin 注入，保证两种模式都可用。
 */
export function buildCustomArgs(options: AgentRunOptions): BuiltCustomArgs {
  const extraArgs = options.extraArgs ?? [];
  const usesPromptPlaceholder = extraArgs.some((arg) => arg.includes('{prompt}'));
  const args = extraArgs.map((arg) =>
    arg.replaceAll('{prompt}', options.prompt).replaceAll('{cwd}', options.cwd),
  );
  return { args, usesPromptPlaceholder };
}

/**
 * 通用自定义 CLI 适配器。
 *
 * 约定：
 * - 使用 `options.binaryPath` 作为可执行文件；
 * - `extraArgs` 含 `{prompt}` / `{cwd}` 时替换占位符，否则通过 stdin 注入 prompt；
 * - stdout 按行发 `node.text_delta`，stderr 参与错误与限流识别；
 * - 支持 AbortSignal 整组取消。
 */
export class CustomCliAdapter implements AgentAdapter {
  readonly adapterType = 'custom' as const;

  constructor(private readonly processManager: ProcessManager) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const binaryPath = options.binaryPath ?? 'custom';
    const { args, usesPromptPlaceholder } = buildCustomArgs(options);

    const reducer = new SSEReducer(options.onEvent);
    const linked = createLinkedAbortController(options.signal);
    let quotaExceeded = false;
    let errorMessage: string | undefined;
    let stderr = '';
    let stdoutBuffer = '';
    let quotaEventPushed = false;
    const outputLines: string[] = [];

    const watchdog = new QuotaWatchdog({
      heartbeatTimeoutMs: options.heartbeatTimeoutMs,
      onTriggered: (signal) => {
        quotaExceeded = true;
        errorMessage = errorMessage ?? signal.rawText;
        if (!quotaEventPushed) {
          quotaEventPushed = true;
          reducer.push({
            taskId: options.taskId,
            nodeId: options.nodeId,
            agentId: options.agentId,
            type: 'node.quota_exceeded',
            summary: '检测到限流，需要切换引擎或稍后重试',
            payload: {
              category: signal.category,
              reason: signal.reason,
              matchedPattern: signal.matchedPattern,
              message: signal.rawText,
            },
          });
        }
        linked.controller.abort();
      },
    });

    const handleLine = (line: string): void => {
      if (line.trim().length === 0) return;
      outputLines.push(line);
      const event: NormalizedEventDraft = {
        taskId: options.taskId,
        nodeId: options.nodeId,
        agentId: options.agentId,
        type: 'node.text_delta',
        summary: line,
        payload: { delta: line },
      };
      reducer.push(event);
    };

    try {
      const child = this.processManager.spawn({
        taskId: options.taskId,
        nodeId: options.nodeId,
        command: binaryPath,
        args,
        cwd: options.cwd,
        env: mergeProcessEnv(options.env),
        signal: linked.controller.signal,
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        watchdog.touchHeartbeat();
        stdoutBuffer += chunk;
        let newlineIndex = stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0) {
          const line = stdoutBuffer.slice(0, newlineIndex);
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
          handleLine(line);
          newlineIndex = stdoutBuffer.indexOf('\n');
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        watchdog.inspectText(chunk);
        // 累计窗口兜底：防止关键字被 chunk 边界切半导致漏检。
        watchdog.inspectText(stderr.slice(-1024));
      });
      child.stdin.on('error', (error: Error) => {
        if (!options.signal.aborted) errorMessage = errorMessage ?? error.message;
      });

      try {
        if (usesPromptPlaceholder) {
          child.stdin.end();
        } else {
          child.stdin.end(options.prompt);
        }
      } catch (error) {
        errorMessage = errorMessage ?? (error instanceof Error ? error.message : String(error));
      }

      const exit = await awaitChildExit(child);

      if (stdoutBuffer.trim().length > 0) {
        handleLine(stdoutBuffer);
        stdoutBuffer = '';
      }

      // 进程退出后仍做一次 stderr 兜底探测，覆盖进程先于信号输出关闭的边界情况。
      watchdog.inspectText(stderr);

      reducer.flush();

      // 为什么限流主动终止不能误判为人工停止：
      // QuotaWatchdog 触发时会 abort 内部 linked signal，由 ProcessManager 发送 SIGTERM，
      // 因此 exit.signalCode 可能不为 null；若不加 quotaExceeded 守卫，会把它当成用户停止。
      const aborted = !quotaExceeded && (options.signal.aborted || exit.signalCode !== null);
      const exitCode = exit.exitCode;
      if (exitCode !== 0 && errorMessage === undefined) {
        errorMessage = stderr.trim().length > 0 ? stderr.trim() : `Custom CLI 进程退出码 ${exitCode}`;
      }

      return {
        finalText: outputLines.join('\n'),
        exitCode,
        aborted,
        quotaExceeded,
        errorMessage,
        quotaCategory: watchdog.getSignal()?.category,
        quotaReason: watchdog.getSignal()?.reason,
      };
    } catch (error) {
      reducer.flush();
      if (error instanceof AbortError) {
        return {
          finalText: outputLines.join('\n'),
          exitCode: 0,
          aborted: true,
          quotaExceeded,
          errorMessage: '任务已取消',
          quotaCategory: watchdog.getSignal()?.category,
          quotaReason: watchdog.getSignal()?.reason,
        };
      }
      return {
        finalText: outputLines.join('\n'),
        exitCode: 1,
        aborted: options.signal.aborted,
        quotaExceeded,
        errorMessage: errorMessage ?? (error instanceof Error ? error.message : String(error)),
        quotaCategory: watchdog.getSignal()?.category,
        quotaReason: watchdog.getSignal()?.reason,
      };
    } finally {
      watchdog.dispose();
      linked.dispose();
    }
  }

  probe(binaryPath?: string): Promise<ProbeResult> {
    return probeBinary(binaryPath ?? 'custom');
  }
}
