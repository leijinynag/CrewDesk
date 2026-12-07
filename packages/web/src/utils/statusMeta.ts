import type { EngineStatus, NodeRole, NodeStatus, TaskStatus } from '@crewdesk/shared';

export type ChipTone = 'neutral' | 'info' | 'success' | 'warn' | 'danger';

export interface StatusMeta {
  label: string;
  tone: ChipTone;
}

/** 全局唯一 TaskStatus 文案与色调映射，避免顶栏、侧栏、舞台各写一套产生割裂。 */
export const TASK_STATUS_META: Record<TaskStatus, StatusMeta> = {
  idle: { label: '空闲', tone: 'neutral' },
  planning: { label: '规划中', tone: 'info' },
  awaiting_approval: { label: '待审批', tone: 'warn' },
  running: { label: '执行中', tone: 'info' },
  merging: { label: '合并中', tone: 'info' },
  reviewing: { label: '审阅中', tone: 'info' },
  paused_quota: { label: '额度不足', tone: 'danger' },
  awaiting_human: { label: '需介入', tone: 'danger' },
  completed: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  stopped: { label: '已停止', tone: 'neutral' },
};

/** 全局唯一 NodeStatus 文案与色调映射。 */
export const NODE_STATUS_META: Record<NodeStatus, StatusMeta> = {
  pending: { label: '待命', tone: 'neutral' },
  working: { label: '工作中', tone: 'info' },
  paused_quota: { label: '额度不足', tone: 'danger' },
  done: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  stopped: { label: '已停止', tone: 'neutral' },
};

/** 全局唯一 EngineStatus 文案与状态点颜色。 */
export const ENGINE_STATUS_META: Record<EngineStatus, { label: string; dotClass: string }> = {
  available: { label: '在线', dotClass: 'bg-[var(--px-green)]' },
  unavailable: { label: '未安装', dotClass: 'bg-[var(--px-muted)]' },
  rate_limited: { label: '限流', dotClass: 'bg-[var(--px-amber)]' },
  unknown: { label: '未知', dotClass: 'bg-[var(--px-muted)]' },
};

/** 节点角色短标签（不使用 emoji，保持与像素徽章风格统一）。 */
export const ROLE_LABEL: Record<NodeRole, string> = {
  boss: 'Boss',
  worker: 'Worker',
  reviewer: 'Reviewer',
  single: 'Agent',
};

export function chipClassForTone(tone: ChipTone): string {
  return `px-chip px-chip--${tone}`;
}
