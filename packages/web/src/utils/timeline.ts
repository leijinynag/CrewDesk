import type { NormalizedEvent, TaskNode } from '@crewdesk/shared';

export type TimelineEntry =
  | {
      kind: 'single_turn';
      key: string;
      userEvent?: NormalizedEvent;
      nodeId: string;
      node?: TaskNode;
      events: NormalizedEvent[];
    }
  | {
      kind: 'boss_direct';
      key: string;
      userEvent?: NormalizedEvent;
      nodeId: string;
      node?: TaskNode;
      events: NormalizedEvent[];
    }
  | {
      kind: 'team_run';
      key: string;
      userEvents: NormalizedEvent[];
      nodes: TaskNode[];
      systemEvents: NormalizedEvent[];
    }
  | {
      kind: 'orphan_user';
      key: string;
      userEvent: NormalizedEvent;
    };

const TEAM_SYSTEM_EVENT_TYPES = new Set<NormalizedEvent['type']>([
  'merge.started',
  'merge.conflict',
  'merge.completed',
]);

function isBossDirectNode(node: TaskNode, eventsByNode: Map<string, NormalizedEvent[]>): boolean {
  if (node.role !== 'boss') return false;
  const nodeEvents = eventsByNode.get(node.id) ?? [];
  const completed = [...nodeEvents].reverse().find((ev) => ev.type === 'node.completed');
  return completed?.payload?.directReply === true;
}

/**
 * 将混合历史（单人问答、团队 Boss 直答、团队多 Agent 编排）按真实时间线统一归并。
 *
 * 为什么不再按当前模式过滤掉另一侧的消息：
 * - 旧实现切到「团队」后会隐藏 single 节点回复，却把历史 user.message 全留下来，
 *   造成顶部堆满孤立黄色用户气泡、底下才挂团队卡片的错乱感；
 * - 统一按轮次归并后，无论用户把顶部开关拨到「单人」还是「团队」，历史时间线始终完整且一一对齐。
 */
export function buildUnifiedTimeline(nodes: TaskNode[], events: NormalizedEvent[]): TimelineEntry[] {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const eventsByNode = new Map<string, NormalizedEvent[]>();
  const userMessagesByNode = new Map<string, NormalizedEvent[]>();
  const systemEvents: NormalizedEvent[] = [];
  const orphanUsers: NormalizedEvent[] = [];

  for (const ev of events) {
    if (ev.type === 'diff.updated' || ev.type === 'task.status_changed') continue;

    if (ev.type === 'user.message') {
      if (nodeById.has(ev.nodeId)) {
        const list = userMessagesByNode.get(ev.nodeId) ?? [];
        list.push(ev);
        userMessagesByNode.set(ev.nodeId, list);
      } else {
        orphanUsers.push(ev);
      }
      continue;
    }

    if (TEAM_SYSTEM_EVENT_TYPES.has(ev.type)) {
      systemEvents.push(ev);
      continue;
    }

    if (nodeById.has(ev.nodeId)) {
      const list = eventsByNode.get(ev.nodeId) ?? [];
      list.push(ev);
      eventsByNode.set(ev.nodeId, list);
    }
  }

  // 按节点 round / startedAt 升序组织轮次
  const orderedNodes = [...nodes].sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round;
    return (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER);
  });

  const entries: TimelineEntry[] = [];
  let i = 0;

  // 若存在未关联具体节点的历史用户气泡（兼容老数据），先按时间放入
  for (const orphan of orphanUsers) {
    entries.push({ kind: 'orphan_user', key: `orphan-${orphan.seq}`, userEvent: orphan });
  }

  while (i < orderedNodes.length) {
    const node = orderedNodes[i]!;

    if (node.role === 'single') {
      const userEvents = userMessagesByNode.get(node.id) ?? [];
      entries.push({
        kind: 'single_turn',
        key: `single-${node.id}`,
        userEvent: userEvents[0],
        nodeId: node.id,
        node,
        events: eventsByNode.get(node.id) ?? [],
      });
      i += 1;
      continue;
    }

    if (node.role === 'boss' && isBossDirectNode(node, eventsByNode)) {
      const userEvents = userMessagesByNode.get(node.id) ?? [];
      entries.push({
        kind: 'boss_direct',
        key: `boss-direct-${node.id}`,
        userEvent: userEvents[0],
        nodeId: node.id,
        node,
        events: eventsByNode.get(node.id) ?? [],
      });
      i += 1;
      continue;
    }

    // 团队编排轮次：以 boss 为首，聚合其后紧跟的 worker / reviewer，直到下一个 single 或 boss
    const groupNodes: TaskNode[] = [node];
    let j = i + 1;
    while (
      j < orderedNodes.length &&
      (orderedNodes[j]!.role === 'worker' || orderedNodes[j]!.role === 'reviewer')
    ) {
      groupNodes.push(orderedNodes[j]!);
      j += 1;
    }

    const groupUserEvents = groupNodes.flatMap((n) => userMessagesByNode.get(n.id) ?? []);
    const startSeq = Math.min(
      ...groupNodes.flatMap((n) => [
        ...(userMessagesByNode.get(n.id) ?? []).map((e) => e.seq),
        ...(eventsByNode.get(n.id) ?? []).map((e) => e.seq),
      ]),
      Number.MAX_SAFE_INTEGER,
    );
    const nextNode = orderedNodes[j];
    const endSeq =
      nextNode !== undefined
        ? Math.min(
            ...(userMessagesByNode.get(nextNode.id) ?? []).map((e) => e.seq),
            ...(eventsByNode.get(nextNode.id) ?? []).map((e) => e.seq),
            Number.MAX_SAFE_INTEGER,
          )
        : Number.MAX_SAFE_INTEGER;

    const groupSysEvents = systemEvents.filter((ev) => ev.seq >= startSeq && ev.seq < endSeq);

    entries.push({
      kind: 'team_run',
      key: `team-${node.id}`,
      userEvents: groupUserEvents,
      nodes: groupNodes,
      systemEvents: groupSysEvents,
    });

    i = j;
  }

  return entries;
}
