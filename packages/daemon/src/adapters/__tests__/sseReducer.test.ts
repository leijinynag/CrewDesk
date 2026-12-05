import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedEventDraft } from '../base.js';
import { SSEReducer } from '../sseReducer.js';

const CTX = { taskId: 'task-1', nodeId: 'node-1', agentId: 'pi' };

function textDelta(text: string): NormalizedEventDraft {
  return { ...CTX, type: 'node.text_delta', summary: text, payload: { delta: text } };
}

function toolCall(tool: string, summary = `调用工具 ${tool}`): NormalizedEventDraft {
  return { ...CTX, type: 'node.tool_call', summary, payload: { tool } };
}

function toolResult(output: string): NormalizedEventDraft {
  return { ...CTX, type: 'node.tool_result', summary: output, payload: { tool: 'read_file', output } };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SSEReducer 文本增量节流合并', () => {
  it('80ms 窗口内连续 text_delta 合并为 1 条', () => {
    vi.useFakeTimers();
    const events: NormalizedEventDraft[] = [];
    const reducer = new SSEReducer((event) => events.push(event));

    reducer.push(textDelta('你'));
    reducer.push(textDelta('好'));
    reducer.push(textDelta('世界'));

    expect(events).toHaveLength(0);
    vi.advanceTimersByTime(79);
    expect(events).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'node.text_delta', summary: '你好世界' });
    expect((events[0]?.payload as { delta?: string }).delta).toBe('你好世界');
  });

  it('遇到 tool_call 时先刷出缓冲文本再发工具事件，严格保序', () => {
    const events: NormalizedEventDraft[] = [];
    const reducer = new SSEReducer((event) => events.push(event));

    reducer.push(textDelta('开始调研'));
    reducer.push(toolCall('write_file'));

    expect(events.map((event) => event.type)).toEqual(['node.text_delta', 'node.tool_call']);
    expect(events[0]?.summary).toBe('开始调研');
  });
});

describe('SSEReducer 连续只读工具折叠', () => {
  it('连续 3 次只读调用折叠为 1 条 node.step 且保留 collapsedCount', () => {
    const events: NormalizedEventDraft[] = [];
    const reducer = new SSEReducer((event) => events.push(event));

    reducer.push(toolCall('read_file'));
    reducer.push(toolCall('grep'));
    reducer.push(toolCall('ls'));
    reducer.flush();

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('node.step');
    const payload = events[0]?.payload as { collapsedCount?: number; tools?: unknown[] };
    expect(payload.collapsedCount).toBe(3);
    expect(payload.tools).toHaveLength(3);
    expect(events[0]?.summary).toContain('read_file × 1');
    expect(events[0]?.summary).toContain('grep × 1');
    expect(events[0]?.summary).toContain('ls × 1');
  });

  it('单次只读调用在 flush 时原样发出不丢信息', () => {
    const events: NormalizedEventDraft[] = [];
    const reducer = new SSEReducer((event) => events.push(event));

    reducer.push(toolCall('read_file', '查看 src/index.ts'));
    reducer.flush();

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('node.tool_call');
    expect(events[0]?.summary).toBe('查看 src/index.ts');
  });
});

describe('SSEReducer 长工具输出截断', () => {
  it('超长 tool_result 保留头尾并标注省略字符数', () => {
    const events: NormalizedEventDraft[] = [];
    const reducer = new SSEReducer((event) => events.push(event));

    const longText = 'x'.repeat(2000);
    reducer.push(toolResult(longText));

    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.summary.length).toBeLessThan(2000);
    expect(event.summary).toContain('已省略 900 字符');

    const output = (event.payload as { output?: string }).output ?? '';
    expect(output.length).toBeLessThan(2000);
    expect(output).toContain('已省略 900 字符');
  });

  it('未超阈值的 tool_result 不截断', () => {
    const events: NormalizedEventDraft[] = [];
    const reducer = new SSEReducer((event) => events.push(event));

    reducer.push(toolResult('短输出'));

    expect(events[0]?.summary).toBe('短输出');
    expect((events[0]?.payload as { output?: string }).output).toBe('短输出');
  });
});

describe('SSEReducer 思考流合并', () => {
  it('连续 node.thinking 在窗口内合并，并在正文到来前按序刷出', () => {
    const events: NormalizedEventDraft[] = [];
    const reducer = new SSEReducer((event) => events.push(event), { coalesceMs: 80 });

    reducer.push({
      taskId: 't1',
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.thinking',
      summary: 'The',
      payload: { text: 'The' },
    });
    reducer.push({
      taskId: 't1',
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.thinking',
      summary: ' user',
      payload: { text: ' user' },
    });
    reducer.push({
      taskId: 't1',
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.text_delta',
      summary: '你好',
      payload: { delta: '你好' },
    });
    reducer.flush();

    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe('node.thinking');
    expect(events[0]?.summary).toBe('The user');
    expect(events[1]?.type).toBe('node.text_delta');
    expect(events[1]?.summary).toBe('你好');
  });
});
