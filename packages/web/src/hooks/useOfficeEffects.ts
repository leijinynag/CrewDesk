import { TeamMessageSchema, type NormalizedEvent } from '@crewdesk/shared';
import { useEffect, useRef, useState } from 'react';

import type { DeskSlot } from '../utils/officeActivity';

export type OfficeEffectItem =
  | {
      id: string;
      kind: 'paper';
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      color: string;
      accentColor: string;
      delayMs: number;
      laneIndex: number;
      label?: string;
    }
  | {
      id: string;
      kind: 'confetti';
    };

const EFFECT_LIFETIME_MS = 1900;
const MAX_CONCURRENT_PAPERS = 5;
const HUMAN_COORDINATOR_ANCHOR = { xPct: 50, yPct: 16 };

function findSlotByHandle(slots: readonly DeskSlot[], handle: string): DeskSlot | undefined {
  const target = handle.trim().replace(/^@+/, '').toLowerCase();
  if (target.length === 0) return undefined;
  return slots.find(
    (slot) => slot.handleBadge?.trim().replace(/^@+/, '').toLowerCase() === target,
  );
}

/**
 * 监听高信号事件生成办公室瞬时粒子与点对点沟通轨迹（纸飞机 / 验收彩带），到点自动销毁。
 */
export function useOfficeEffects(
  taskId: string | null,
  events: readonly NormalizedEvent[],
  slots: readonly DeskSlot[],
): OfficeEffectItem[] {
  const [effects, setEffects] = useState<OfficeEffectItem[]>([]);
  const seenKeyRef = useRef<Set<string>>(new Set());
  const hydratedTaskRef = useRef<string | null>(null);
  const timersRef = useRef<number[]>([]);
  const laneCursorRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      for (const timer of timersRef.current) {
        window.clearTimeout(timer);
      }
      timersRef.current = [];
    };
  }, []);

  useEffect(() => {
    setEffects([]);
    seenKeyRef.current = new Set();
    hydratedTaskRef.current = null;
    laneCursorRef.current = 0;
  }, [taskId]);

  useEffect(() => {
    if (taskId === null) return;

    // 首次切换进来只记历史水位，不把历史事件重放成动画
    if (hydratedTaskRef.current !== taskId) {
      hydratedTaskRef.current = taskId;
      for (const ev of events) {
        seenKeyRef.current.add(`${ev.seq}:${ev.type}`);
      }
      return;
    }

    const spawned: OfficeEffectItem[] = [];

    for (const ev of events) {
      const key = `${ev.seq}:${ev.type}`;
      if (seenKeyRef.current.has(key)) continue;
      seenKeyRef.current.add(key);

      if (ev.type === 'node.handoff') {
        const fromSlot = slots.find((s) => s.node?.id === ev.nodeId);
        const bossSlot = slots.find((s) => s.role === 'boss');
        const reviewerSlot = slots.find((s) => s.role === 'reviewer');
        const toSlot =
          fromSlot?.role === 'boss'
            ? (slots.find((s) => s.role === 'worker') ?? reviewerSlot)
            : (reviewerSlot ?? bossSlot);
        if (fromSlot !== undefined && toSlot !== undefined) {
          const laneIndex = laneCursorRef.current % 3;
          laneCursorRef.current += 1;
          spawned.push({
            id: `paper-${ev.seq}`,
            kind: 'paper',
            fromX: fromSlot.xPct,
            fromY: fromSlot.yPct,
            toX: toSlot.xPct,
            toY: toSlot.yPct,
            color: '#f4c95d',
            accentColor: '#d97706',
            delayMs: 0,
            laneIndex,
          });
        }
        continue;
      }

      if (ev.type === 'board.message') {
        const parsedMsg = TeamMessageSchema.safeParse(ev.payload?.message);
        if (!parsedMsg.success) continue;
        const msg = parsedMsg.data;
        if (msg.mentions.length === 0) continue;

        const senderLower = msg.senderHandle.trim().toLowerCase();
        const senderAnchor =
          msg.senderType === 'human'
            ? HUMAN_COORDINATOR_ANCHOR
            : (findSlotByHandle(slots, senderLower) ?? HUMAN_COORDINATOR_ANCHOR);

        msg.mentions.forEach((rawMention, index) => {
          const targetLower = rawMention.trim().toLowerCase();
          if (targetLower === senderLower) return;
          const targetAnchor =
            targetLower === 'human'
              ? HUMAN_COORDINATOR_ANCHOR
              : findSlotByHandle(slots, targetLower);
          if (targetAnchor === undefined) return;

          const laneIndex = laneCursorRef.current % 3;
          laneCursorRef.current += 1;
          const isHumanAlert = targetLower === 'human';
          const isFromHuman = msg.senderType === 'human';

          spawned.push({
            id: `board-paper-${ev.seq}-${targetLower}`,
            kind: 'paper',
            fromX: senderAnchor.xPct,
            fromY: senderAnchor.yPct,
            toX: targetAnchor.xPct,
            toY: targetAnchor.yPct,
            color: isHumanAlert ? '#f59e0b' : isFromHuman ? '#fbbf24' : '#60a5fa',
            accentColor: isHumanAlert ? '#b45309' : isFromHuman ? '#b45309' : '#2563eb',
            delayMs: index * 110,
            laneIndex,
            label: `@${rawMention}`,
          });
        });
        continue;
      }

      if (ev.type === 'review.completed' && ev.payload?.verdict === 'PASS') {
        spawned.push({
          id: `confetti-${ev.seq}`,
          kind: 'confetti',
        });
      }
    }

    if (spawned.length === 0) return;

    setEffects((prev) => {
      const merged = [...prev, ...spawned];
      const papers = merged.filter((item) => item.kind === 'paper');
      if (papers.length <= MAX_CONCURRENT_PAPERS) return merged;
      const keepPaperIds = new Set(papers.slice(-MAX_CONCURRENT_PAPERS).map((item) => item.id));
      return merged.filter((item) => item.kind !== 'paper' || keepPaperIds.has(item.id));
    });

    const removeIds = new Set(spawned.map((item) => item.id));
    const timer = window.setTimeout(() => {
      setEffects((prev) => prev.filter((item) => !removeIds.has(item.id)));
    }, EFFECT_LIFETIME_MS);
    timersRef.current.push(timer);
  }, [taskId, events, slots]);

  return effects;
}
