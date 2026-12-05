import type { NormalizedEvent } from '@crewdesk/shared';
import { describe, expect, it } from 'vitest';

import { buildToolDisplayItems, formatToolDetail, mergeThinkingEvents } from '../utils/formatStream';

function makeThinking(seq: number, text: string): NormalizedEvent {
  return {
    seq,
    taskId: 't1',
    nodeId: 'n1',
    agentId: 'pi',
    type: 'node.thinking',
    timestamp: 1000 + seq,
    summary: text,
    payload: { text },
  };
}

describe('formatStream 跨引擎流式渲染辅助函数', () => {
  it('流式逐 token 思考片段无损拼接为连续段落，不再逐字断行', () => {
    const events = [
      makeThinking(1, 'The'),
      makeThinking(2, ' user'),
      makeThinking(3, ' is'),
      makeThinking(4, ' asking'),
      makeThinking(5, ' "'),
      makeThinking(6, '你好'),
      makeThinking(7, '，'),
      makeThinking(8, '你是什么模型'),
      makeThinking(9, '"'),
    ];

    expect(mergeThinkingEvents(events)).toBe('The user is asking "你好，你是什么模型"');
  });

  it('整段式推理事件（如 Codex/Claude）之间自动补齐段落空行', () => {
    const events = [
      makeThinking(1, 'First I need to inspect the repository layout and locate the entry file.'),
      makeThinking(2, 'Then I will update the token refresher and run the unit test suite.'),
    ];

    expect(mergeThinkingEvents(events)).toBe(
      'First I need to inspect the repository layout and locate the entry file.\n\nThen I will update the token refresher and run the unit test suite.',
    );
  });

  it('formatToolDetail 提取真实命令输出或折叠明细', () => {
    const toolResult: NormalizedEvent = {
      seq: 10,
      taskId: 't1',
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.tool_result',
      timestamp: 2000,
      summary: '工具执行完成 bash',
      payload: { tool: 'bash', output: 'PASS 12/12 tests' },
    };
    expect(formatToolDetail(toolResult)).toBe('PASS 12/12 tests');

    const collapsedStep: NormalizedEvent = {
      seq: 11,
      taskId: 't1',
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.step',
      timestamp: 2001,
      summary: '代码调研：连续执行 2 次只读查看',
      payload: {
        collapsedCount: 2,
        tools: [
          { tool: 'read_file', summary: '调用工具 read_file src/a.ts' },
          { tool: 'grep', summary: '调用工具 grep foo' },
        ],
      },
    };
    expect(formatToolDetail(collapsedStep)).toBe('• 调用工具 read_file src/a.ts\n• 调用工具 grep foo');
  });

  it('buildToolDisplayItems 按 toolCallId 将工具开始与结束合并为默认收起的一张卡', () => {
    const start: NormalizedEvent = {
      seq: 1,
      taskId: 't1',
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.tool_call',
      timestamp: 1000,
      summary: '执行命令 echo hello',
      payload: { tool: 'bash', toolCallId: 'call-1', input: { command: 'echo hello' } },
    };
    const end: NormalizedEvent = {
      seq: 2,
      taskId: 't1',
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.tool_result',
      timestamp: 1009,
      summary: '工具执行完成 bash (9ms)',
      payload: { tool: 'bash', toolCallId: 'call-1', isError: false, durationMs: 9, output: 'hello\n' },
    };

    const items = buildToolDisplayItems([start, end]);
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('执行命令 echo hello');
    expect(items[0]?.statusLabel).toBe('✅ 完成 9ms');
    expect(items[0]?.commandOrInput).toContain('echo hello');
    expect(items[0]?.output).toBe('hello\n');
  });
});
