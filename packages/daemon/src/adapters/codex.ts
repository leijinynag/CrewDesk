import {
  AbortError,
  asRecord,
  asString,
  awaitChildExit,
  createLinkedAbortController,
  formatToolCallSummary,
  isReadonlyExecutionMode,
  isUnsupportedFlagError,
  mergeProcessEnv,
  normalizeModelFlag,
  probeBinary,
  safeJsonParse,
  wrapReadonlyPrompt,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
  type AdapterParseContext,
  type NormalizedEventDraft,
  type ProbeResult,
} from './base.js';
import type { ProcessManager } from './processManager.js';
import { detectQuotaSignal, QuotaWatchdog } from './quotaDetector.js';
import { SSEReducer } from './sseReducer.js';

export interface CodexParseResult {
  events: NormalizedEventDraft[];
  sessionId?: string;
  finalText?: string;
  quotaExceeded?: boolean;
  errorMessage?: string;
}

function makeEvent(
  ctx: AdapterParseContext,
  type: NormalizedEventDraft['type'],
  summary: string,
  payload?: Record<string, unknown>,
): NormalizedEventDraft {
  return {
    taskId: ctx.taskId,
    nodeId: ctx.nodeId,
    agentId: ctx.agentId,
    type,
    summary,
    ...(payload === undefined ? {} : { payload }),
  };
}

function extractErrorMessage(record: Record<string, unknown>): string {
  const direct = asString(record.message) ?? asString(record.error) ?? asString(record.detail);
  if (direct !== undefined) return direct;

  const errorRecord = asRecord(record.error);
  if (errorRecord !== undefined) {
    return asString(errorRecord.message) ?? asString(errorRecord.detail) ?? JSON.stringify(errorRecord);
  }

  return JSON.stringify(record);
}

/**
 * 解析单行 Codex `exec --json` JSONL。
 *
 * 纯函数：不依赖任何 I/O，便于 fixture 单测。
 * 未知事件不做崩溃处理，统一降级为简洁 `node.step`。
 */
export function parseCodexJsonLine(rawLine: string, ctx: AdapterParseContext): CodexParseResult {
  const parsed = safeJsonParse(rawLine);
  const record = asRecord(parsed);
  if (record === undefined) {
    return { events: [] };
  }

  const type = asString(record.type);
  if (type === undefined) {
    return { events: [makeEvent(ctx, 'node.step', '收到无法识别的 Codex 事件', { eventType: 'unknown' })] };
  }

  switch (type) {
    case 'thread.started': {
      const sessionId = asString(record.thread_id) ?? asString(record.session_id);
      return {
        events: [
          makeEvent(ctx, 'node.step', '已建立会话', sessionId === undefined ? undefined : { sessionId }),
        ],
        ...(sessionId === undefined ? {} : { sessionId }),
      };
    }

    case 'item.started':
    case 'item.completed': {
      const item = asRecord(record.item);
      const itemType = asString(item?.type);
      if (item === undefined || itemType === undefined) {
        return { events: [makeEvent(ctx, 'node.step', '收到无 item 类型的 Codex 事件')] };
      }

      if (itemType === 'reasoning') {
        const text = asString(item.text);
        if (text === undefined || text.length === 0) return { events: [] };
        return { events: [makeEvent(ctx, 'node.thinking', text, { text })] };
      }

      if (itemType === 'command_execution') {
        const command = asString(item.command) ?? '';
        const toolCallId = asString(item.id);
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
        if (type === 'item.started') {
          return {
            events: [
              makeEvent(ctx, 'node.tool_call', formatToolCallSummary('bash', { command }), {
                tool: 'bash',
                ...(toolCallId === undefined ? {} : { toolCallId }),
                command,
                input: { command },
              }),
            ],
          };
        }
        const output = asString(item.aggregated_output) ?? asString(item.output) ?? '';
        const isError = exitCode !== undefined && exitCode !== 0;
        return {
          events: [
            makeEvent(ctx, 'node.tool_result', `命令执行${isError ? '失败' : '完成'} ${command}`.trim(), {
              tool: 'bash',
              ...(toolCallId === undefined ? {} : { toolCallId }),
              isError,
              command,
              output,
            }),
          ],
        };
      }

      if (itemType === 'file_change') {
        const filePath = asString(item.path) ?? '';
        const toolCallId = asString(item.id);
        if (type === 'item.started') {
          return {
            events: [
              makeEvent(ctx, 'node.tool_call', formatToolCallSummary('edit', { path: filePath }), {
                tool: 'edit',
                ...(toolCallId === undefined ? {} : { toolCallId }),
                path: filePath,
                input: { path: filePath },
              }),
            ],
          };
        }
        return {
          events: [
            makeEvent(ctx, 'node.tool_result', `文件修改完成 ${filePath}`.trim(), {
              tool: 'edit',
              ...(toolCallId === undefined ? {} : { toolCallId }),
              isError: false,
              path: filePath,
            }),
          ],
        };
      }

      if (itemType === 'mcp_tool_call') {
        const tool = asString(item.tool) ?? asString(item.name) ?? 'mcp_tool';
        const toolCallId = asString(item.id);
        const args = asRecord(item.arguments);
        if (type === 'item.started') {
          return {
            events: [
              makeEvent(ctx, 'node.tool_call', formatToolCallSummary(tool, args), {
                tool,
                ...(toolCallId === undefined ? {} : { toolCallId }),
                ...(args === undefined ? {} : { input: args }),
              }),
            ],
          };
        }
        const output = asString(item.result) ?? asString(item.output) ?? '';
        return {
          events: [
            makeEvent(ctx, 'node.tool_result', `工具执行完成 ${tool}`, {
              tool,
              ...(toolCallId === undefined ? {} : { toolCallId }),
              isError: item.status === 'failed',
              ...(output.length > 0 ? { output } : {}),
            }),
          ],
        };
      }

      if (itemType === 'agent_message') {
        const text = asString(item.text);
        if (text === undefined || text.length === 0) return { events: [] };
        return {
          events: [makeEvent(ctx, 'node.text_delta', text, { delta: text })],
          finalText: text,
        };
      }

      // 其他 item 类型（如 mcp_tool_call 等）宽容降级为 step。
      return { events: [makeEvent(ctx, 'node.step', `Codex item: ${itemType}`, { itemType })] };
    }

    case 'error':
    case 'turn.failed': {
      const message = extractErrorMessage(record);
      const signal = detectQuotaSignal(message);
      if (signal !== null) {
        return {
          events: [
            makeEvent(ctx, 'node.quota_exceeded', '检测到限流，需要切换引擎或稍后重试', {
              message,
              category: signal.category,
              reason: signal.reason,
              matchedPattern: signal.matchedPattern,
            }),
          ],
          quotaExceeded: true,
          errorMessage: message,
        };
      }
      return { events: [], errorMessage: message };
    }

    default: {
      // 未知 JSON 对象：宽容降级，绝不崩溃。
      return { events: [makeEvent(ctx, 'node.step', `未知 Codex 事件: ${type}`, { eventType: type })] };
    }
  }
}

export function buildCodexArgs(
  options: AgentRunOptions,
  opts: { skipReadonlyFlag?: boolean } = {},
): string[] {
  const extraArgs = options.extraArgs ?? [];
  const model = normalizeModelFlag(options.model);
  const readonlyMode =
    isReadonlyExecutionMode(options.executionMode) && opts.skipReadonlyFlag !== true;
  if (options.sessionId === undefined) {
    return [
      'exec',
      '--json',
      '-C',
      options.cwd,
      '-s',
      readonlyMode ? 'read-only' : 'workspace-write',
      ...(model !== undefined ? ['-m', model] : []),
      ...(options.jsonSchemaPath !== undefined ? ['--output-schema', options.jsonSchemaPath] : []),
      ...extraArgs,
      '-',
    ];
  }
  return [
    'exec',
    // `-C` 属于 `exec` 层全局目录选项，必须放在 `resume` 子命令前，否则 `codex exec resume` 会报 unexpected argument '-C'。
    '-C',
    options.cwd,
    'resume',
    options.sessionId,
    '--json',
    ...(readonlyMode ? ['-c', 'sandbox_mode="read-only"'] : []),
    ...(model !== undefined ? ['-m', model] : []),
    ...extraArgs,
    '-',
  ];
}

/**
 * Codex CLI 适配器：`codex exec --json`。
 *
 * 通过 stdin 传入 prompt，避免 shell 转义问题；
 * stderr 单独收集，用于非 JSON 路径下的错误与限流探测。
 */
export class CodexAdapter implements AgentAdapter {
  readonly adapterType = 'codex' as const;

  constructor(private readonly processManager: ProcessManager) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const first = await this.runOnce(options, false);
    if (
      isReadonlyExecutionMode(options.executionMode) &&
      first.exitCode !== 0 &&
      !first.aborted &&
      !first.quotaExceeded &&
      isUnsupportedFlagError(first.errorMessage ?? '', ['-s', '--sandbox', 'sandbox_mode'])
    ) {
      options.onEvent({
        taskId: options.taskId,
        nodeId: options.nodeId,
        agentId: options.agentId,
        type: 'node.step',
        summary: '当前 Codex CLI 不支持只读沙箱参数，降级为只读提示词重试',
      });
      return this.runOnce(
        { ...options, prompt: wrapReadonlyPrompt(options.prompt, options.executionMode) },
        true,
      );
    }
    return first;
  }

  private async runOnce(
    options: AgentRunOptions,
    skipReadonlyFlag: boolean,
  ): Promise<AgentRunResult> {
    const binaryPath = options.binaryPath ?? 'codex';
    const args = buildCodexArgs(options, { skipReadonlyFlag });
    const ctx: AdapterParseContext = {
      taskId: options.taskId,
      nodeId: options.nodeId,
      agentId: options.agentId,
    };

    const reducer = new SSEReducer(options.onEvent);
    const linked = createLinkedAbortController(options.signal);
    let sessionId = options.sessionId;
    let finalText = '';
    let quotaExceeded = false;
    let errorMessage: string | undefined;
    let stderr = '';
    let stdoutBuffer = '';
    let quotaEventPushed = false;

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
      const parsed = parseCodexJsonLine(line, ctx);
      for (const event of parsed.events) {
        reducer.push(event);
      }
      if (parsed.sessionId !== undefined) sessionId = parsed.sessionId;
      if (parsed.finalText !== undefined) finalText = parsed.finalText;
      if (parsed.errorMessage !== undefined) errorMessage = parsed.errorMessage;
      if (parsed.quotaExceeded === true) {
        quotaExceeded = true;
        quotaEventPushed = true;
        const signal = detectQuotaSignal(parsed.errorMessage ?? '');
        if (signal !== null) watchdog.recordSignal(signal);
      }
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
          if (line.trim().length > 0) handleLine(line);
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
        // 取消 / 进程提前退出时 stdin 可能 EPIPE，这里只记录，避免未处理 stream error 打崩 Daemon。
        if (!options.signal.aborted) errorMessage = errorMessage ?? error.message;
      });

      try {
        child.stdin.end(options.prompt);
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
        errorMessage = stderr.trim().length > 0 ? stderr.trim() : `Codex 进程退出码 ${exitCode}`;
      }

      return {
        finalText,
        sessionId,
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
          finalText,
          sessionId,
          exitCode: 0,
          aborted: true,
          quotaExceeded,
          errorMessage: '任务已取消',
          quotaCategory: watchdog.getSignal()?.category,
          quotaReason: watchdog.getSignal()?.reason,
        };
      }
      return {
        finalText,
        sessionId,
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
    return probeBinary(binaryPath ?? 'codex');
  }
}
