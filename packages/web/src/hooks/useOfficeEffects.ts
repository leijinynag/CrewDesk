import { useEffect, useRef, useState } from 'react';

import type { NormalizedEvent } from '@crewdesk/shared';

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
      delayMs: number;
    }
  | {
      id: string;
      kind: 'confetti';
    };

/**
 * 将实时新到达的关键编排事件转化为一次性办公室特效（纸飞机、彩色纸屑）。
 *
 * 为什么必须记录初始游标：
 * - 切换任务或刷新页面时会一次性拉回历史 events，若不跳过初始历史，
 *   用户每次切任务都会被满屏重播的纸飞机和纸屑打扰。
 */
export function useOfficeEffects(
  taskId: string | null,
  events: NormalizedEvent[],
  slots: DeskSlot[],
): OfficeEffectItem[] {
  const [effects, setEffects] = useState<OfficeEffectItem[]>([]);
  const lastSeqRef = useRef<{ taskId: string | null; seq: number }>({ taskId: null, seq: 0 });
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      for (const t of timersRef.current) {
        window.clearTimeout(t);
      }
      timersRef.current = [];
    };
  }, []);

  useEffect(() => {
    // 切换任务时直接同步当前最大 seq，不回放历史特效。
    if (lastSeqRef.current.taskId !== taskId) {
      const maxSeq = events.reduce((m, e) => Math.max(m, e.seq), 0);
      lastSeqRef.current = { taskId, seq: maxSeq };
      setEffects([]);
      return;
    }

    const fresh = events.filter((e) => e.seq > lastSeqRef.current.seq);
    if (fresh.length === 0) return;
    lastSeqRef.current.seq = fresh[fresh.length - 1]?.seq ?? lastSeqRef.current.seq;

    const bossSlot = slots.find((s) => s.role === 'boss');
    const reviewerSlot = slots.find((s) => s.role === 'reviewer');
    const workerSlots = slots.filter((s) => s.role === 'worker');

    const spawned: OfficeEffectItem[] = [];

    for (const ev of fresh) {
      if (ev.type === 'plan.approved' && bossSlot !== undefined) {
        workerSlots.forEach((w, idx) => {
          spawned.push({
            id: `paper-plan-${ev.seq}-${w.id}`,
            kind: 'paper',
            fromX: bossSlot.xPct,
            fromY: bossSlot.yPct,
            toX: w.xPct,
            toY: w.yPct,
            color: '#F4C95D',
            delayMs: idx * 180,
          });
        });
      } else if (ev.type === 'node.completed' && reviewerSlot !== undefined) {
        const source = workerSlots.find((w) => w.id === ev.nodeId);
        if (source !== undefined) {
          spawned.push({
            id: `paper-done-${ev.seq}-${source.id}`,
            kind: 'paper',
            fromX: source.xPct,
            fromY: source.yPct,
            toX: reviewerSlot.xPct,
            toY: reviewerSlot.yPct,
            color: '#2F7D4E',
            delayMs: 0,
          });
        }
      } else if (ev.type === 'review.completed') {
        const verdict = ev.payload?.reviewResult;
        const isPass =
          typeof verdict === 'object' &&
          verdict !== null &&
          'verdict' in verdict &&
          (verdict as { verdict?: unknown }).verdict === 'PASS';
        if (isPass) {
          spawned.push({ id: `confetti-${ev.seq}`, kind: 'confetti' });
        } else if (reviewerSlot !== undefined) {
          workerSlots.forEach((w, idx) => {
            spawned.push({
              id: `paper-fix-${ev.seq}-${w.id}`,
              kind: 'paper',
              fromX: reviewerSlot.xPct,
              fromY: reviewerSlot.yPct,
              toX: w.xPct,
              toY: w.yPct,
              color: '#C83737',
              delayMs: idx * 150,
            });
          });
        }
      }
    }

    if (spawned.length === 0) return;

    setEffects((prev) => [...prev, ...spawned]);
    const ids = new Set(spawned.map((item) => item.id));
    const timer = window.setTimeout(() => {
      setEffects((prev) => prev.filter((item) => !ids.has(item.id)));
    }, 2100);
    timersRef.current.push(timer);
  }, [taskId, events, slots]);

  return effects;
}
