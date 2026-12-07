import type { NormalizedEvent, TaskNode } from '@crewdesk/shared';
import { describe, expect, it } from 'vitest';

import { buildUnifiedTimeline } from '../utils/timeline';

function makeNode(id: string, role: TaskNode['role'], round: number): TaskNode {
  return {
    id,
    taskId: 't1',
    role,
    title: id,
    engineId: role === 'boss' ? 'agy' : 'pi',
    model: null,
    sessionId: null,
    worktreePath: null,
    status: 'done',
    dependsOn: [],
    brief: '',
    round,
    bubble: '',
    startedAt: round * 100,
    endedAt: round * 100 + 50,
  };
}

function makeEvent(
  seq: number,
  nodeId: string,
  type: NormalizedEvent['type'],
  payload?: Record<string, unknown>,
): NormalizedEvent {
  return {
    seq,
    taskId: 't1',
    nodeId,
    agentId: 'pi',
    type,
    timestamp: seq * 10,
    summary: `ev-${seq}`,
    ...(payload ? { payload } : {}),
  };
}

describe('buildUnifiedTimeline', () => {
  it('按时间顺序统一归并单人问答、Boss 直答与多 Agent 协作，互不丢失', () => {
    const nodes: TaskNode[] = [
      makeNode('s1', 'single', 1),
      makeNode('b-direct', 'boss', 2),
      makeNode('b-team', 'boss', 3),
      makeNode('w1', 'worker', 4),
      makeNode('r1', 'reviewer', 5),
      makeNode('s2', 'single', 6),
    ];

    const events: NormalizedEvent[] = [
      makeEvent(1, 's1', 'user.message', { content: '第一问' }),
      makeEvent(2, 's1', 'node.completed', { finalText: '第一答' }),
      makeEvent(3, 'b-direct', 'user.message', { content: '第二问（团队简单问答）' }),
      makeEvent(4, 'b-direct', 'node.completed', { finalText: 'Boss 直接答复', directReply: true }),
      makeEvent(5, 'b-team', 'user.message', { content: '第三问（团队写代码）' }),
      makeEvent(6, 'b-team', 'node.completed', { finalText: '{"subtasks":[]}', plan: { goalSummary: '实现' } }),
      makeEvent(7, 'w1', 'node.completed', { finalText: 'w1 done' }),
      makeEvent(8, 'system', 'merge.completed'),
      makeEvent(9, 'r1', 'node.completed', { finalText: 'PASS' }),
      makeEvent(10, 's2', 'user.message', { content: '第四问（切回单人追问）' }),
      makeEvent(11, 's2', 'node.completed', { finalText: '已接上团队改动' }),
    ];

    const timeline = buildUnifiedTimeline(nodes, events);
    expect(timeline.map((e) => e.kind)).toEqual([
      'single_turn',
      'boss_direct',
      'team_run',
      'single_turn',
    ]);

    const team = timeline[2];
    if (team?.kind === 'team_run') {
      expect(team.nodes.map((n) => n.id)).toEqual(['b-team', 'w1', 'r1']);
      expect(team.systemEvents.map((e) => e.seq)).toEqual([8]);
    }
  });
});
