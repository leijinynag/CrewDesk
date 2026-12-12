import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';

import {
  AbortError,
  asArray,
  asRecord,
  asString,
  awaitChildExit,
  createLinkedAbortController,
  extractToolParamSummary,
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

export interface PiParseResult {
  events: NormalizedEventDraft[];
  finalText?: string;
  finished?: boolean;
  rpcError?: string;
  quotaExceeded?: boolean;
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

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function extractContentFromMessage(message: Record<string, unknown>): string | undefined {
  const role = asString(message.role);
  if (role !== undefined && role !== 'assistant') {
    return undefined;
  }

  const direct = firstString(message, ['text', 'content', 'summary']);
  if (direct !== undefined) return direct;

  // Pi 真实 RPC 的 assistant message.content 是分块数组：[{ type: 'text', text: '...' }]。
  const blocks = asArray(message.content);
  if (blocks === undefined) return undefined;
  const parts: string[] = [];
  for (const item of blocks) {
    const block = asRecord(item);
    if (block === undefined || asString(block.type) !== 'text') continue;
    const text = asString(block.text);
    if (text !== undefined && text.length > 0) {
      parts.push(text);
    }
  }
  const joined = parts.join('');
  return joined.length > 0 ? joined : undefined;
}

function extractAssistantText(record: Record<string, unknown>): string | undefined {
  const message = asRecord(record.assistantMessage) ?? asRecord(record.message);
  if (message !== undefined) {
    return extractContentFromMessage(message);
  }

  const messages = asArray(record.messages);
  if (messages !== undefined) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const msgRecord = asRecord(messages[index]);
      if (msgRecord === undefined) continue;
      const text = extractContentFromMessage(msgRecord);
      if (text !== undefined) return text;
    }
  }

  return firstString(record, ['text', 'assistant_text', 'summary']);
}

function extractPiToolOutput(record: Record<string, unknown>): string {
  const direct = asString(record.output) ?? asString(record.result);
  if (direct !== undefined) return direct;

  const resultObj = asRecord(record.result);
  if (resultObj === undefined) return '';

  const structured = asRecord(resultObj.structuredContent);
  const structuredOutput = structured === undefined ? undefined : asString(structured.output);
  if (structuredOutput !== undefined) return structuredOutput;

  const structuredStr = asString(resultObj.structuredContent);
  if (structuredStr !== undefined) return structuredStr;

  const blocks = asArray(resultObj.content);
  if (blocks !== undefined) {
    const parts: string[] = [];
    for (const item of blocks) {
      const block = asRecord(item);
      const text = block === undefined ? undefined : asString(block.text);
      if (text !== undefined) parts.push(text);
    }
    if (parts.length > 0) return parts.join('\n');
  }

  return '';
}

function sanitizeToolInput(args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (args === undefined) return undefined;
  // write 类工具可能携带整文件超长 content，存入事件库前适度截断防膨胀。
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === 'string' && val.length > 800) {
      next[key] = `${val.slice(0, 800)}...[已省略 ${val.length - 800} 字符]`;
    } else if (val !== null && val !== undefined) {
      next[key] = val;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * 解析单行 Pi `--mode rpc` stdout JSONL。
 *
 * 严格对齐真实 RPC 协议事件，未知事件类型宽容跳过，不崩溃。
 */
export function parsePiRpcLine(rawLine: string, ctx: AdapterParseContext): PiParseResult {
  const parsed = safeJsonParse(rawLine);
  const record = asRecord(parsed);
  if (record === undefined) {
    return { events: [] };
  }

  const type = asString(record.type);
  if (type === undefined) {
    return { events: [] };
  }

  switch (type) {
    case 'response': {
      if (record.success !== false) return { events: [] };
      const rpcError = firstString(record, ['error', 'message', 'detail']) ?? 'Pi RPC 请求失败';
      const signal = detectQuotaSignal(rpcError);
      if (signal !== null) {
        return {
          events: [
            makeEvent(ctx, 'node.quota_exceeded', '检测到限流，需要切换引擎或稍后重试', {
              message: rpcError,
              category: signal.category,
              reason: signal.reason,
              matchedPattern: signal.matchedPattern,
            }),
          ],
          rpcError,
          quotaExceeded: true,
        };
      }
      return { events: [], rpcError };
    }

    case 'tool_execution_start': {
      const toolName = asString(record.toolName) ?? asString(record.tool_name) ?? 'unknown';
      const toolCallId = asString(record.toolCallId) ?? asString(record.tool_call_id);
      const args = asRecord(record.args) ?? asRecord(record.input) ?? record;
      const param = extractToolParamSummary(args);
      const summary = formatToolCallSummary(toolName, args);
      const input = sanitizeToolInput(asRecord(record.args) ?? asRecord(record.input));
      return {
        events: [
          makeEvent(ctx, 'node.tool_call', summary, {
            tool: toolName,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            ...(param === undefined ? {} : { param }),
            ...(input === undefined ? {} : { input }),
          }),
        ],
      };
    }

    case 'tool_execution_end': {
      const toolName = asString(record.toolName) ?? asString(record.tool_name) ?? 'unknown';
      const toolCallId = asString(record.toolCallId) ?? asString(record.tool_call_id);
      const isError = record.isError === true || record.is_error === true;
      const durationMs = typeof record.durationMs === 'number' ? record.durationMs : undefined;
      const output = extractPiToolOutput(record);
      const durationText = durationMs === undefined ? '' : ` (${durationMs}ms)`;
      return {
        events: [
          makeEvent(ctx, 'node.tool_result', `工具执行${isError ? '失败' : '完成'} ${toolName}${durationText}`, {
            tool: toolName,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            isError,
            ...(durationMs === undefined ? {} : { durationMs }),
            ...(output.length > 0 ? { output } : {}),
          }),
        ],
      };
    }

    case 'message_update': {
      const assistantEvent =
        asRecord(record.assistantMessageEvent) ?? asRecord(asRecord(record.message)?.assistantMessageEvent);
      if (assistantEvent === undefined) return { events: [] };

      const innerType = asString(assistantEvent.type);
      const text = firstString(assistantEvent, ['text', 'delta', 'content']) ?? '';
      if (innerType === 'text_delta' && text.length > 0) {
        return { events: [makeEvent(ctx, 'node.text_delta', text, { delta: text })] };
      }
      if (innerType === 'thinking_delta' && text.length > 0) {
        return { events: [makeEvent(ctx, 'node.thinking', text, { text })] };
      }
      return { events: [] };
    }

    case 'message_end': {
      const finalText = extractAssistantText(record);
      return { events: [], ...(finalText === undefined ? {} : { finalText }) };
    }

    case 'agent_end':
    case 'agent_settled': {
      const finalText = extractAssistantText(record);
      return { events: [], finished: true, ...(finalText === undefined ? {} : { finalText }) };
    }

    default: {
      // Pi RPC 还有大量控制类事件（agent_start / user_message / heartbeat 等），
      // 与前端展示无关，宽容跳过，避免噪声。
      return { events: [] };
    }
  }
}

export function buildPiArgs(
  options: AgentRunOptions,
  resolvedSessionId?: string,
  opts: { skipToolsFlag?: boolean } = {},
): string[] {
  const extraArgs = options.extraArgs ?? [];
  const model = normalizeModelFlag(options.model);
  const useReadonlyTools =
    isReadonlyExecutionMode(options.executionMode) && opts.skipToolsFlag !== true;
  const sessionArgs =
    options.ephemeralSession === true
      ? ['--no-session']
      : [
          ...(options.sessionDir !== undefined ? ['--session-dir', options.sessionDir] : []),
          ...(resolvedSessionId !== undefined ? ['--session-id', resolvedSessionId] : ['--no-session']),
        ];

  return [
    '--mode',
    'rpc',
    ...(useReadonlyTools ? ['--tools', 'read,grep,find,ls'] : []),
    ...(model !== undefined ? ['--model', model] : []),
    ...(options.thinking !== undefined ? ['--thinking', options.thinking] : []),
    ...sessionArgs,
    '--no-extensions',
    '--no-mcp',
    ...extraArgs,
  ];
}

/**
 * Pi RPC 适配器：`pi --mode rpc`。
 *
 * 为什么写入 prompt 后不能立刻关闭 stdin：
 * - Pi RPC 是长连接协议，prompt 只是首条请求，之后服务端还会在 stdout 上持续推送
 *   tool_execution / message_update / agent_end 等事件；
 * - 若过早 `stdin.end()`，子进程可能把 stdin EOF 当成会话结束，导致后半段事件丢失；
 * - 正确做法是收到 `agent_end`（或出错）后再 `stdin.end()`，让对端优雅收敛。
 */
export class PiAdapter implements AgentAdapter {
  readonly adapterType = 'pi' as const;

  constructor(private readonly processManager: ProcessManager) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const first = await this.runOnce(options, false);
    if (
      isReadonlyExecutionMode(options.executionMode) &&
      first.exitCode !== 0 &&
      !first.aborted &&
      !first.quotaExceeded &&
      isUnsupportedFlagError(first.errorMessage ?? '', ['--tools'])
    ) {
      options.onEvent({
        taskId: options.taskId,
        nodeId: options.nodeId,
        agentId: options.agentId,
        type: 'node.step',
        summary: '当前 Pi CLI 不支持 --tools 参数，降级为只读提示词重试',
      });
      return this.runOnce(
        { ...options, prompt: wrapReadonlyPrompt(options.prompt, options.executionMode) },
        true,
      );
    }
    return first;
  }

  private async runOnce(options: AgentRunOptions, skipToolsFlag: boolean): Promise<AgentRunResult> {
    const binaryPath = options.binaryPath ?? 'pi';
    // 非一次性模式必须分配并持久化 sessionId，使后续同引擎多轮对话可按 --session-id 原生续接。
    const sessionId = options.ephemeralSession === true ? undefined : (options.sessionId ?? randomUUID());
    if (options.ephemeralSession !== true && options.sessionDir !== undefined) {
      fs.mkdirSync(options.sessionDir, { recursive: true });
    }
    const args = buildPiArgs(options, sessionId, { skipToolsFlag });
    const ctx: AdapterParseContext = {
      taskId: options.taskId,
      nodeId: options.nodeId,
      agentId: options.agentId,
    };

    const reducer = new SSEReducer(options.onEvent);
    const linked = createLinkedAbortController(options.signal);
    let childRef: ChildProcessWithoutNullStreams | null = null;
    let finalText = '';
    let finished = false;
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
        // Pi 是长连接 RPC：先优雅关闭 stdin，再 abort 整组进程，避免对端把 EOF 误判为会话结束。
        if (childRef !== null && !childRef.stdin.destroyed) {
          try {
            childRef.stdin.end();
          } catch {
            // stdin 可能刚好关闭，忽略竞争窗口。
          }
        }
        linked.controller.abort();
      },
    });

    const handleLine = (line: string): void => {
      const parsed = parsePiRpcLine(line, ctx);
      for (const event of parsed.events) {
        reducer.push(event);
      }
      if (parsed.finalText !== undefined) finalText = parsed.finalText;
      if (parsed.finished === true) finished = true;
      if (parsed.rpcError !== undefined) errorMessage = parsed.rpcError;
      if (parsed.quotaExceeded === true) {
        quotaExceeded = true;
        quotaEventPushed = true;
        const signal = detectQuotaSignal(parsed.rpcError ?? '');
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
      childRef = child;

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

        // 收到 agent_end 或出错（含限流）后立即优雅关闭 stdin，让 RPC 长连接自然收敛。
        if ((finished || quotaExceeded || errorMessage !== undefined) && !child.stdin.destroyed) {
          child.stdin.end();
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

      const rpcPayload = JSON.stringify({
        id: `crewdesk-${Date.now()}`,
        type: 'prompt',
        message: options.prompt,
      });

      // 写入 prompt 请求，但保持 stdin 打开，等待 agent_end 再结束。
      try {
        child.stdin.write(`${rpcPayload}\n`);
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
        errorMessage = stderr.trim().length > 0 ? stderr.trim() : `Pi 进程退出码 ${exitCode}`;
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
    return probeBinary(binaryPath ?? 'pi');
  }
}
