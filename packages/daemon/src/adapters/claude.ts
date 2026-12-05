import {
  AbortError,
  asArray,
  asRecord,
  asString,
  awaitChildExit,
  extractToolParamSummary,
  formatToolCallSummary,
  isQuotaErrorText,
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
import { SSEReducer } from './sseReducer.js';

export interface ClaudeParseResult {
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

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function toolResultSummary(content: unknown): string {
  const record = asRecord(content);
  if (record !== undefined) {
    return firstString(record, ['content', 'text', 'summary']) ?? JSON.stringify(record);
  }
  if (typeof content === 'string') return content;
  return JSON.stringify(content);
}

/**
 * 解析单行 Claude `--output-format=stream-json` NDJSON。
 *
 * 覆盖 system / assistant / user / result 四类主事件，未知字段宽容降级。
 */
export function parseClaudeStreamLine(rawLine: string, ctx: AdapterParseContext): ClaudeParseResult {
  const parsed = safeJsonParse(rawLine);
  const record = asRecord(parsed);
  if (record === undefined) {
    return { events: [] };
  }

  const type = asString(record.type);
  if (type === undefined) {
    return { events: [makeEvent(ctx, 'node.step', '收到无法识别的 Claude 事件', { eventType: 'unknown' })] };
  }

  switch (type) {
    case 'system': {
      const sessionId = asString(record.session_id);
      return {
        events: [
          makeEvent(ctx, 'node.step', '已建立会话', sessionId === undefined ? undefined : { sessionId }),
        ],
        ...(sessionId === undefined ? {} : { sessionId }),
      };
    }

    case 'assistant': {
      const message = asRecord(record.message);
      const list = message === undefined ? [] : (asArray(message.content) ?? []);
      const events: NormalizedEventDraft[] = [];
      const textParts: string[] = [];

      for (const item of list) {
        const contentRecord = asRecord(item);
        if (contentRecord === undefined) continue;

        const contentKind = asString(contentRecord.type);
        if (contentKind === 'text') {
          const text = asString(contentRecord.text) ?? '';
          if (text.length > 0) {
            textParts.push(text);
            events.push(makeEvent(ctx, 'node.text_delta', text, { delta: text }));
          }
          continue;
        }

        if (contentKind === 'thinking') {
          const thinking = asString(contentRecord.thinking) ?? '';
          if (thinking.length > 0) {
            events.push(makeEvent(ctx, 'node.thinking', thinking, { text: thinking }));
          }
          continue;
        }

        if (contentKind === 'tool_use') {
          const name = asString(contentRecord.name) ?? 'unknown';
          const toolCallId = asString(contentRecord.id);
          const input = asRecord(contentRecord.input);
          const param = extractToolParamSummary(input);
          events.push(
            makeEvent(ctx, 'node.tool_call', formatToolCallSummary(name, input), {
              tool: name,
              ...(toolCallId === undefined ? {} : { toolCallId }),
              ...(param === undefined ? {} : { param }),
              ...(input === undefined ? {} : { input }),
            }),
          );
          continue;
        }
      }

      const finalText = textParts.join('');
      return { events, ...(finalText.length > 0 ? { finalText } : {}) };
    }

    case 'user': {
      const message = asRecord(record.message);
      const list = message === undefined ? [] : (asArray(message.content) ?? []);
      const events: NormalizedEventDraft[] = [];

      for (const item of list) {
        const contentRecord = asRecord(item);
        if (contentRecord === undefined) continue;
        if (asString(contentRecord.type) !== 'tool_result') continue;

        const toolUseId = asString(contentRecord.tool_use_id) ?? '';
        const summary = toolResultSummary(contentRecord.content);
        events.push(
          makeEvent(ctx, 'node.tool_result', `工具执行结果 ${toolUseId}`, {
            tool: 'tool_result',
            toolUseId,
            output: summary,
          }),
        );
      }

      return { events };
    }

    case 'result': {
      const sessionId = asString(record.session_id);
      const resultText = asString(record.result);
      const isError = record.is_error === true;
      const events: NormalizedEventDraft[] = [];

      if (isError) {
        const message = resultText ?? firstString(record, ['error', 'message']) ?? 'Claude 执行失败';
        if (isQuotaErrorText(message)) {
          events.push(makeEvent(ctx, 'node.quota_exceeded', '检测到限流，需要切换引擎或稍后重试', { message }));
          return { events, sessionId, quotaExceeded: true, errorMessage: message };
        }
        return { events, sessionId, errorMessage: message };
      }

      return {
        events,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(resultText === undefined ? {} : { finalText: resultText }),
      };
    }

    default: {
      return { events: [makeEvent(ctx, 'node.step', `未知 Claude 事件: ${type}`, { eventType: type })] };
    }
  }
}

function buildClaudeArgs(options: AgentRunOptions): string[] {
  const extraArgs = options.extraArgs ?? [];
  const model = normalizeModelFlag(options.model);
  return [
    '-p',
    '--output-format=stream-json',
    '--verbose',
    ...(model !== undefined ? ['--model', model] : []),
    ...(options.sessionId !== undefined ? ['--resume', options.sessionId] : []),
    ...extraArgs,
  ];
}

/**
 * Claude Code 适配器：`claude -p --output-format=stream-json --verbose`。
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly adapterType = 'claude' as const;

  constructor(private readonly processManager: ProcessManager) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const binaryPath = options.binaryPath ?? 'claude';
    const args = buildClaudeArgs(options);
    const ctx: AdapterParseContext = {
      taskId: options.taskId,
      nodeId: options.nodeId,
      agentId: options.agentId,
    };

    const reducer = new SSEReducer(options.onEvent);
    let sessionId = options.sessionId;
    let finalText = '';
    let quotaExceeded = false;
    let errorMessage: string | undefined;
    let stderr = '';
    let stdoutBuffer = '';

    const handleLine = (line: string): void => {
      const parsed = parseClaudeStreamLine(line, ctx);
      for (const event of parsed.events) {
        reducer.push(event);
      }
      if (parsed.sessionId !== undefined) sessionId = parsed.sessionId;
      if (parsed.finalText !== undefined) finalText = parsed.finalText;
      if (parsed.quotaExceeded === true) quotaExceeded = true;
      if (parsed.errorMessage !== undefined) errorMessage = parsed.errorMessage;
    };

    try {
      const child = this.processManager.spawn({
        taskId: options.taskId,
        nodeId: options.nodeId,
        command: binaryPath,
        args,
        cwd: options.cwd,
        signal: options.signal,
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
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
      });
      child.stdin.on('error', (error: Error) => {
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

      if (!quotaExceeded && isQuotaErrorText(stderr)) {
        quotaExceeded = true;
        reducer.push({
          taskId: options.taskId,
          nodeId: options.nodeId,
          agentId: options.agentId,
          type: 'node.quota_exceeded',
          summary: '检测到限流，需要切换引擎或稍后重试',
          payload: { raw: stderr.trim() },
        });
      }

      reducer.flush();

      const aborted = options.signal.aborted || exit.signalCode !== null;
      const exitCode = exit.exitCode;
      if (exitCode !== 0 && errorMessage === undefined) {
        errorMessage = stderr.trim().length > 0 ? stderr.trim() : `Claude 进程退出码 ${exitCode}`;
      }

      return { finalText, sessionId, exitCode, aborted, quotaExceeded, errorMessage };
    } catch (error) {
      reducer.flush();
      if (error instanceof AbortError) {
        return { finalText, sessionId, exitCode: 0, aborted: true, quotaExceeded, errorMessage: '任务已取消' };
      }
      return {
        finalText,
        sessionId,
        exitCode: 1,
        aborted: options.signal.aborted,
        quotaExceeded,
        errorMessage: errorMessage ?? (error instanceof Error ? error.message : String(error)),
      };
    }
  }

  probe(binaryPath?: string): Promise<ProbeResult> {
    return probeBinary(binaryPath ?? 'claude');
  }
}
