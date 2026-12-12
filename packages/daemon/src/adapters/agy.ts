import {
  AbortError,
  asRecord,
  asString,
  awaitChildExit,
  createLinkedAbortController,
  formatToolCallSummary,
  isReadonlyExecutionMode,
  mergeProcessEnv,
  normalizeModelFlag,
  probeBinary,
  safeJsonParse,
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

export interface AgyParseResult {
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

/** 返回非空字符串，避免把空 delta / 空 conversation_id 当成有效载荷。 */
function nonEmptyString(value: unknown): string | undefined {
  const str = asString(value);
  return str !== undefined && str.trim().length > 0 ? str : undefined;
}

function extractToolName(update: Record<string, unknown>): string | undefined {
  return asString(update.tool_name) ?? asString(update.toolName) ?? asString(update.name);
}

/**
 * 解析单行 Agy `--output-format stream-json` NDJSON。
 *
 * 严格对齐本机实测 agy 1.5.25 协议；未知事件宽容降级，绝不崩溃。
 */
export function parseAgyStreamLine(rawLine: string, ctx: AdapterParseContext): AgyParseResult {
  const parsed = safeJsonParse(rawLine);
  const record = asRecord(parsed);
  if (record === undefined) {
    return { events: [] };
  }

  const event = asString(record.event);
  if (event === undefined) {
    return { events: [] };
  }

  switch (event) {
    case 'init': {
      // conversation_id 优先取顶层，回退到嵌套 init 对象；这是 agy 真实 NDJSON 的兼容写法。
      const initRecord = asRecord(record.init);
      const sessionId =
        nonEmptyString(record.conversation_id) ?? nonEmptyString(initRecord?.conversation_id);
      return {
        events: [
          makeEvent(ctx, 'node.step', '已建立 Agy 会话', sessionId === undefined ? undefined : { sessionId }),
        ],
        ...(sessionId === undefined ? {} : { sessionId }),
      };
    }

    case 'step_update': {
      const update = asRecord(record.step_update);
      const sessionId =
        nonEmptyString(update?.conversation_id) ?? nonEmptyString(record.conversation_id);

      if (update === undefined) {
        return { events: [], ...(sessionId === undefined ? {} : { sessionId }) };
      }

      const stepType = asString(update.step_type) ?? asString(update.stepType) ?? '';
      // user_input 是用户回显，不产生前端可见噪音。
      if (stepType === 'user_input') {
        return { events: [], ...(sessionId === undefined ? {} : { sessionId }) };
      }

      const events: NormalizedEventDraft[] = [];
      const thinkingDelta = nonEmptyString(update.thinking_delta);
      if (thinkingDelta !== undefined) {
        events.push(makeEvent(ctx, 'node.thinking', thinkingDelta, { text: thinkingDelta }));
      }

      const textDelta = nonEmptyString(update.text_delta);
      if (textDelta !== undefined) {
        events.push(makeEvent(ctx, 'node.text_delta', textDelta, { delta: textDelta }));
      }

      const lowerStepType = stepType.toLowerCase();
      const toolName = extractToolName(update);
      const isToolStep =
        lowerStepType.includes('tool') ||
        lowerStepType.includes('command') ||
        lowerStepType.includes('file') ||
        lowerStepType.includes('search') ||
        toolName !== undefined;

      if (isToolStep) {
        const tool = toolName ?? stepType;
        const toolCallId =
          asString(update.tool_call_id) ?? asString(update.toolCallId) ?? asString(update.id);
        const args = asRecord(update.input) ?? asRecord(update.arguments) ?? asRecord(update.args);
        const state = asString(update.state) ?? '';
        const output = asString(update.output) ?? asString(update.result);

        if (state === 'DONE') {
          events.push(
            makeEvent(ctx, 'node.tool_result', `工具执行完成 ${tool}`, {
              tool,
              ...(toolCallId === undefined ? {} : { toolCallId }),
              isError: false,
              ...(output !== undefined && output.length > 0 ? { output } : {}),
            }),
          );
        } else {
          events.push(
            makeEvent(ctx, 'node.tool_call', formatToolCallSummary(tool, args), {
              tool,
              ...(toolCallId === undefined ? {} : { toolCallId }),
              ...(args === undefined ? {} : { input: args }),
            }),
          );
        }
      }

      return { events, ...(sessionId === undefined ? {} : { sessionId }) };
    }

    case 'result': {
      const resultRecord = asRecord(record.result);
      const sessionId =
        nonEmptyString(resultRecord?.conversation_id) ?? nonEmptyString(record.conversation_id);

      if (resultRecord === undefined) {
        return { events: [], ...(sessionId === undefined ? {} : { sessionId }) };
      }

      const status = asString(resultRecord.status) ?? '';
      // error 字段可能是字符串，也可能是嵌套对象；对象形态时降级为 JSON 文本，避免静默吞掉失败。
      const rawError = resultRecord.error !== undefined ? resultRecord.error : record.error;
      const error =
        asString(rawError) ??
        asString(resultRecord.message) ??
        (rawError === undefined ? undefined : JSON.stringify(rawError));
      const isErrorStatus = status === 'ERROR' || status === 'FAILED' || rawError !== undefined;
      const events: NormalizedEventDraft[] = [];

      if (isErrorStatus) {
        const message = error ?? status ?? 'Agy 执行失败';
        const signal = detectQuotaSignal(message);
        if (signal !== null) {
          events.push(
            makeEvent(ctx, 'node.quota_exceeded', '检测到限流，需要切换引擎或稍后重试', {
              message,
              category: signal.category,
              reason: signal.reason,
              matchedPattern: signal.matchedPattern,
            }),
          );
          return {
            events,
            ...(sessionId === undefined ? {} : { sessionId }),
            quotaExceeded: true,
            errorMessage: message,
          };
        }
        return { events, ...(sessionId === undefined ? {} : { sessionId }), errorMessage: message };
      }

      const response = nonEmptyString(resultRecord.response) ?? nonEmptyString(resultRecord.result);
      return {
        events,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(response === undefined ? {} : { finalText: response }),
      };
    }

    default: {
      // 未知事件类型宽容降级，保证 agy 未来新增事件不会打崩适配器。
      return { events: [makeEvent(ctx, 'node.step', `未知 Agy 事件: ${event}`, { eventType: event })] };
    }
  }
}

/**
 * 构建 Agy CLI 参数。
 *
 * 实测关键不变量：`agy` 的 `-p` / `--print` 必须把 prompt 绑定在同一参数中
 * （`--print=<prompt>`），绝不能拆成 `['-p', ...]`，否则 `-p` 会把后续 flag 吞作 prompt。
 */
export function buildAgyArgs(options: AgentRunOptions): string[] {
  const extraArgs = options.extraArgs ?? [];
  const model = normalizeModelFlag(options.model);

  const args: string[] = [
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--dangerously-skip-permissions',
  ];

  if (isReadonlyExecutionMode(options.executionMode)) {
    args.push('--mode', 'plan');
  } else if (options.executionMode === 'edit' || options.executionMode === 'auto') {
    args.push('--mode', 'auto');
  }

  if (model !== undefined) {
    args.push('--model', model);
  }
  if (options.sessionId !== undefined) {
    args.push('--resume', options.sessionId);
  }
  if (options.jsonSchemaPath !== undefined) {
    args.push('--json-schema', options.jsonSchemaPath);
  }

  args.push(...extraArgs);
  // 放在最后，避免 prompt 吞掉任何后续 flag。
  args.push(`--print=${options.prompt}`);
  return args;
}

/**
 * Agy 适配器：`agy --output-format stream-json --print=<prompt>`。
 *
 * prompt 通过参数传入而非 stdin，避免 shell 转义与 `-p` 参数绑定问题。
 */
export class AgyAdapter implements AgentAdapter {
  readonly adapterType = 'agy' as const;

  constructor(private readonly processManager: ProcessManager) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const binaryPath = options.binaryPath ?? 'agy';
    const args = buildAgyArgs(options);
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
      const parsed = parseAgyStreamLine(line, ctx);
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
        if (!options.signal.aborted) errorMessage = errorMessage ?? error.message;
      });

      // prompt 已在 `--print=<prompt>` 中，stdin 关闭即可，不要重复写入。
      try {
        child.stdin.end();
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
        errorMessage = stderr.trim().length > 0 ? stderr.trim() : `Agy 进程退出码 ${exitCode}`;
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
    return probeBinary(binaryPath ?? 'agy');
  }
}
