import type { NormalizedEvent } from '@crewdesk/shared';

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** 从 node.thinking 事件中提取原始思考文本片段。 */
export function extractThinkingChunk(event: NormalizedEvent): string {
  const payload = event.payload;
  const text = asString(payload?.text) ?? asString(payload?.thinking);
  return text ?? event.summary;
}

/**
 * 将跨引擎、异构协议产生的 `node.thinking` 事件合并为连续可读文本。
 *
 * 为什么不能简单地每个事件渲染一个 `<div>` 或一律 `\n` 拼接：
 * - Pi 等流式引擎会逐 token 推送片段（如 `"The"`、`" user"`、`"你好"`、`"，"`），
 *   每个事件单独换行会把整段话拆成竖排“乱码”；
 * - 而 Codex / Claude 有时会按完整思考段落推送（每条都是完整句子，末尾不带换行）；
 * - 这里自动识别相邻两段是否都是独立的完整句段：只有当两段都较长且前段以句末标点结尾、
 *   后段不以空白/标点开头时才补段落空行，其余流式片段直接无损拼接。
 */
export function mergeThinkingEvents(events: NormalizedEvent[]): string {
  if (events.length === 0) return '';

  let result = '';
  for (const event of events) {
    const chunk = extractThinkingChunk(event);
    if (chunk.length === 0) continue;

    if (result.length === 0) {
      result = chunk;
      continue;
    }

    const prevTrimmed = result.trimEnd();
    const nextTrimmed = chunk.trimStart();
    const prevEndsSentence = /[.!?。！？]$/.test(prevTrimmed);
    const nextStartsFreshBlock =
      chunk.length >= 24 &&
      prevTrimmed.length >= 24 &&
      prevEndsSentence &&
      !/^[\s,.;:!?，。；：！？)）\]】"'”’]/.test(chunk) &&
      nextTrimmed.length > 0 &&
      !result.endsWith('\n');

    result += nextStartsFreshBlock ? `\n\n${chunk}` : chunk;
  }

  return result.trim();
}

/**
 * 提取工具调用 / 步骤事件展开后的结构化详情。
 *
 * 避免展开时只是机械复读 `event.summary`，优先展示真实命令参数、工具输出或折叠明细。
 */
export function formatToolDetail(event: NormalizedEvent): string | null {
  const payload = event.payload;
  if (payload === undefined) return null;

  const output = asString(payload.output);
  if (output !== undefined && output.trim().length > 0) {
    return output;
  }

  const param = asString(payload.param) ?? asString(payload.command) ?? asString(payload.path);
  if (param !== undefined && param.trim().length > 0) {
    return param;
  }

  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    const lines: string[] = [];
    for (const item of payload.tools) {
      if (typeof item === 'object' && item !== null) {
        const record = item as Record<string, unknown>;
        const summary = asString(record.summary) ?? asString(record.tool);
        if (summary !== undefined) lines.push(`• ${summary}`);
      }
    }
    if (lines.length > 0) return lines.join('\n');
  }

  if (payload.input !== undefined) {
    try {
      return JSON.stringify(payload.input, null, 2);
    } catch {
      return null;
    }
  }

  return null;
}

export interface ToolDisplayItem {
  key: string;
  callEvent: NormalizedEvent;
  resultEvent?: NormalizedEvent;
  title: string;
  icon: string;
  statusLabel?: string;
  isError: boolean;
  collapsedCount?: number;
  commandOrInput: string | null;
  output: string | null;
}

function formatInputBlock(event: NormalizedEvent): string | null {
  const payload = event.payload;
  if (payload === undefined) return null;

  const param = asString(payload.param) ?? asString(payload.command) ?? asString(payload.path);
  if (payload.input !== undefined && typeof payload.input === 'object' && payload.input !== null) {
    try {
      return JSON.stringify(payload.input, null, 2);
    } catch {
      // ignore
    }
  }
  if (param !== undefined && param.trim().length > 0) {
    return param;
  }

  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    const lines: string[] = [];
    for (const item of payload.tools) {
      if (typeof item === 'object' && item !== null) {
        const record = item as Record<string, unknown>;
        const summary = asString(record.summary) ?? asString(record.tool);
        if (summary !== undefined) lines.push(`• ${summary}`);
      }
    }
    if (lines.length > 0) return lines.join('\n');
  }

  return null;
}

function pickToolIcon(event: NormalizedEvent): string {
  if (event.type === 'node.step') return '🧭';
  const tool = asString(event.payload?.tool)?.toLowerCase() ?? '';
  if (tool === 'read' || tool === 'read_file' || tool === 'view_file') return '📖';
  if (tool === 'edit' || tool === 'edit_file') return '✏️';
  if (tool === 'write' || tool === 'write_file') return '📝';
  if (tool === 'bash' || tool === 'command_execution' || tool === 'run_command') return '💻';
  if (tool === 'grep' || tool === 'rg' || tool === 'glob' || tool === 'ls' || tool === 'list_dir') return '🔍';
  return event.type === 'node.tool_result' ? '📦' : '🔧';
}

/**
 * 将同节点内的 `node.tool_call`、`node.tool_result` 与 `node.step` 整理为可折叠展示项。
 *
 * 为什么按 `toolCallId` 合并配对：
 * - 一次 `bash` 或 `read` 会先后产生“开始”和“结束”两条事件；
 * - 合并成一张卡片后，标题直接显示命令/文件名 + 耗时/状态，默认收起，点开同屏看参数与输出。
 */
export function buildToolDisplayItems(events: NormalizedEvent[]): ToolDisplayItem[] {
  const items: ToolDisplayItem[] = [];
  const byCallId = new Map<string, number>();

  for (const event of events) {
    const callId = asString(event.payload?.toolCallId) ?? asString(event.payload?.toolUseId);

    if (event.type === 'node.tool_result' && callId !== undefined) {
      const idx = byCallId.get(callId);
      const existing = idx === undefined ? undefined : items[idx];
      if (existing !== undefined) {
        const isErr = event.payload?.isError === true;
        const durationMs = typeof event.payload?.durationMs === 'number' ? event.payload.durationMs : undefined;
        existing.resultEvent = event;
        existing.isError = isErr;
        existing.statusLabel = `${isErr ? '❌ 失败' : '✅ 完成'}${durationMs === undefined ? '' : ` ${durationMs}ms`}`;
        const out = asString(event.payload?.output);
        if (out !== undefined && out.trim().length > 0) {
          existing.output = out;
        }
        continue;
      }
    }

    const collapsedCount =
      typeof event.payload?.collapsedCount === 'number' ? event.payload.collapsedCount : undefined;
    const isResultOnly = event.type === 'node.tool_result';
    const isErr = event.payload?.isError === true;

    const item: ToolDisplayItem = {
      key: `${event.nodeId}:${event.seq}`,
      callEvent: event,
      title: event.summary,
      icon: pickToolIcon(event),
      statusLabel: isResultOnly ? (isErr ? '❌ 失败' : '✅ 完成') : undefined,
      isError: isErr,
      collapsedCount,
      commandOrInput: isResultOnly ? null : formatInputBlock(event),
      output: isResultOnly ? (asString(event.payload?.output) ?? null) : null,
    };

    if (event.type === 'node.tool_call' && callId !== undefined) {
      byCallId.set(callId, items.length);
    }
    items.push(item);
  }

  return items;
}
