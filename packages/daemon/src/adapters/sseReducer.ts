import { asRecord, asString, type NormalizedEventDraft } from './base.js';

interface SSEReducerOptions {
  /** 文本增量合并窗口，默认 80ms。 */
  coalesceMs?: number;
  /** 工具输出截断阈值，默认 1200 字符。 */
  maxToolOutputChars?: number;
}

/** 只读工具名集合（大小写不敏感）。 */
const READ_ONLY_TOOLS = new Set([
  'read',
  'read_file',
  'grep',
  'ripgrep',
  'rg',
  'glob',
  'ls',
  'list_dir',
  'listdir',
  'find',
  'view_file',
  'view',
  'cat',
]);

/**
 * “适量 SSE”降噪器。
 *
 * 目标：把高频 token 与重复只读动作压成适合前端渲染的稀疏事件流，
 * 但绝不允许改变事件语义顺序。
 *
 * 为什么必须严格“先刷缓冲再发新事件”：
 * - 前端按 seq/时间线顺序渲染，若先发后到的 tool_call 再补发先到的 text_delta，
 *   会出现文字跑到工具之后的重排，破坏可读性；
 * - 因此任何非 text_delta 到达时，都必须先把已缓冲文本 flush 出去再继续。
 */
export class SSEReducer {
  private readonly emit: (event: NormalizedEventDraft) => void;
  private readonly coalesceMs: number;
  private readonly maxToolOutputChars: number;

  private textMeta: { taskId: string; nodeId: string; agentId: string; timestamp?: number } | null = null;
  private textParts: string[] = [];
  private textTimer: ReturnType<typeof setTimeout> | null = null;
  private thinkingMeta: { taskId: string; nodeId: string; agentId: string; timestamp?: number } | null = null;
  private thinkingParts: string[] = [];
  private thinkingTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly readOnlyBuffer: NormalizedEventDraft[] = [];

  constructor(emit: (event: NormalizedEventDraft) => void, options: SSEReducerOptions = {}) {
    this.emit = emit;
    this.coalesceMs = options.coalesceMs ?? 80;
    this.maxToolOutputChars = options.maxToolOutputChars ?? 1200;
  }

  push(event: NormalizedEventDraft): void {
    if (event.type === 'node.text_delta') {
      // 严格保序：新文本到来前先刷出已缓冲的思考流与只读折叠。
      this.flushThinking();
      this.flushReadOnly();
      this.bufferText(event);
      return;
    }

    if (event.type === 'node.thinking') {
      // 与 text_delta 同理：Pi 等流式引擎会逐 token 吐 thinking，80ms 窗口合并可避免刷库与前端碎片化。
      this.flushText();
      this.flushReadOnly();
      this.bufferThinking(event);
      return;
    }

    this.flushText();
    this.flushThinking();

    if (event.type === 'node.tool_call' && isReadOnlyTool(event)) {
      this.readOnlyBuffer.push(event);
      return;
    }

    this.flushReadOnly();
    this.emit(this.transform(event));
  }

  /** 清理所有定时器与缓冲，保证测试 / 结束无挂起 timer。 */
  flush(): void {
    this.flushText();
    this.flushThinking();
    this.flushReadOnly();
  }

  private bufferText(event: NormalizedEventDraft): void {
    if (this.textMeta === null) {
      this.textMeta = {
        taskId: event.taskId,
        nodeId: event.nodeId,
        agentId: event.agentId,
        timestamp: event.timestamp,
      };
    } else if (this.textMeta.nodeId !== event.nodeId) {
      // 不同节点之间的文本边界必须立即切开，不能跨节点串行合并。
      this.flushText();
      this.textMeta = {
        taskId: event.taskId,
        nodeId: event.nodeId,
        agentId: event.agentId,
        timestamp: event.timestamp,
      };
    }

    this.textParts.push(extractTextDelta(event));

    if (this.coalesceMs <= 0) {
      this.flushText();
      return;
    }

    if (this.textTimer === null) {
      this.textTimer = setTimeout(() => {
        this.textTimer = null;
        this.flushText();
      }, this.coalesceMs);
      this.textTimer.unref?.();
    }
  }

  private flushText(): void {
    if (this.textTimer !== null) {
      clearTimeout(this.textTimer);
      this.textTimer = null;
    }

    if (this.textMeta === null || this.textParts.length === 0) return;

    const meta = this.textMeta;
    const text = this.textParts.join('');
    this.textMeta = null;
    this.textParts = [];

    this.emit({
      taskId: meta.taskId,
      nodeId: meta.nodeId,
      agentId: meta.agentId,
      type: 'node.text_delta',
      summary: text,
      payload: { delta: text },
      ...(meta.timestamp === undefined ? {} : { timestamp: meta.timestamp }),
    });
  }

  private bufferThinking(event: NormalizedEventDraft): void {
    if (this.thinkingMeta === null) {
      this.thinkingMeta = {
        taskId: event.taskId,
        nodeId: event.nodeId,
        agentId: event.agentId,
        timestamp: event.timestamp,
      };
    } else if (this.thinkingMeta.nodeId !== event.nodeId) {
      this.flushThinking();
      this.thinkingMeta = {
        taskId: event.taskId,
        nodeId: event.nodeId,
        agentId: event.agentId,
        timestamp: event.timestamp,
      };
    }

    this.thinkingParts.push(extractThinkingText(event));

    if (this.coalesceMs <= 0) {
      this.flushThinking();
      return;
    }

    if (this.thinkingTimer === null) {
      this.thinkingTimer = setTimeout(() => {
        this.thinkingTimer = null;
        this.flushThinking();
      }, this.coalesceMs);
      this.thinkingTimer.unref?.();
    }
  }

  private flushThinking(): void {
    if (this.thinkingTimer !== null) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = null;
    }

    if (this.thinkingMeta === null || this.thinkingParts.length === 0) return;

    const meta = this.thinkingMeta;
    const text = this.thinkingParts.join('');
    this.thinkingMeta = null;
    this.thinkingParts = [];

    this.emit({
      taskId: meta.taskId,
      nodeId: meta.nodeId,
      agentId: meta.agentId,
      type: 'node.thinking',
      summary: text,
      payload: { text },
      ...(meta.timestamp === undefined ? {} : { timestamp: meta.timestamp }),
    });
  }

  private flushReadOnly(): void {
    const items = this.readOnlyBuffer.splice(0);
    if (items.length === 0) return;

    // 单次只读调用不能丢信息，原样发出。
    if (items.length === 1) {
      this.emit(items[0]!);
      return;
    }

    const first = items[0]!;
    const counts = new Map<string, number>();
    const tools: Record<string, unknown>[] = [];

    for (const event of items) {
      const tool = extractToolName(event);
      counts.set(tool, (counts.get(tool) ?? 0) + 1);
      tools.push({ tool, summary: event.summary, payload: event.payload ?? {} });
    }

    const parts = [...counts.entries()].map(([tool, count]) => `${tool} × ${count}`);
    const summary = `代码调研：连续执行 ${items.length} 次只读查看（${parts.join(', ')}）`;

    this.emit({
      taskId: first.taskId,
      nodeId: first.nodeId,
      agentId: first.agentId,
      type: 'node.step',
      summary,
      payload: { collapsedCount: items.length, tools },
      ...(first.timestamp === undefined ? {} : { timestamp: first.timestamp }),
    });
  }

  private transform(event: NormalizedEventDraft): NormalizedEventDraft {
    if (event.type !== 'node.tool_result') return event;

    const truncatedSummary = truncateLongOutput(event.summary, this.maxToolOutputChars);
    const payload = event.payload;
    const output = payload === undefined ? undefined : asRecord(payload)?.output;
    const truncatedOutput = typeof output === 'string' ? truncateLongOutput(output, this.maxToolOutputChars) : output;

    return {
      ...event,
      summary: truncatedSummary,
      ...(payload === undefined
        ? {}
        : { payload: { ...payload, ...(typeof truncatedOutput === 'string' ? { output: truncatedOutput } : {}) } }),
    };
  }
}

function extractTextDelta(event: NormalizedEventDraft): string {
  const payload = asRecord(event.payload);
  const delta = payload === undefined ? undefined : asString(payload.delta);
  return delta ?? event.summary;
}

function extractThinkingText(event: NormalizedEventDraft): string {
  const payload = asRecord(event.payload);
  const text = payload === undefined ? undefined : asString(payload.text) ?? asString(payload.thinking);
  return text ?? event.summary;
}

function extractToolName(event: NormalizedEventDraft): string {
  const payload = asRecord(event.payload);
  const fromPayload =
    payload === undefined
      ? undefined
      : asString(payload.tool) ?? asString(payload.toolName) ?? asString(payload.name);
  return (fromPayload ?? event.summary).trim();
}

function isReadOnlyTool(event: NormalizedEventDraft): boolean {
  const name = extractToolName(event).toLowerCase().trim();
  return READ_ONLY_TOOLS.has(name);
}

/**
 * 长工具输出截断：保留前 600 字符 + 省略标记 + 后 500 字符。
 *
 * 为什么前后各保留一段而不是只保留头部：
 * - 工具输出经常“命令/文件路径在开头、结论或报错在结尾”，只留头部会丢掉关键结论；
 * - 标注省略字符数让前端能提示用户有内容被折叠。
 */
function truncateLongOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const head = 600;
  const tail = 500;
  if (maxChars <= head + tail) {
    return `${text.slice(0, maxChars)}...`;
  }
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n...[已省略 ${omitted} 字符]...\n${text.slice(text.length - tail)}`;
}
