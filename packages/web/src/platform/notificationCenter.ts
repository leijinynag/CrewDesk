import {
  TaskStatusSchema,
  TeamMessageSchema,
  type NormalizedEvent,
  type Task,
  type TaskStatus,
} from '@crewdesk/shared';

import type { HostNotificationPayload } from './desktopBridge';

export const ATTENTION_TASK_STATUSES: readonly TaskStatus[] = [
  'awaiting_approval',
  'paused_quota',
  'awaiting_human',
  'failed',
];

export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [
  'planning',
  'running',
  'merging',
  'reviewing',
];

const DEFAULT_DEDUPE_WINDOW_MS = 5_000;

/**
 * 统计需要人工关注/介入的任务数，驱动浏览器标题 `[N]` 与未来桌面 Dock / 托盘角标。
 */
export function countAttentionTasks(tasks: readonly Task[]): number {
  let total = 0;
  for (const task of tasks) {
    if (ATTENTION_TASK_STATUSES.includes(task.status)) {
      total += 1;
    }
  }
  return total;
}

/**
 * 从全局高信号事件提取可更新任务列表状态的权威 status（若该事件不决定任务状态则返回 null）。
 */
export function extractTaskStatusFromEvent(event: NormalizedEvent): TaskStatus | null {
  if (event.type === 'task.status_changed') {
    const parsed = TaskStatusSchema.safeParse(event.payload?.status);
    return parsed.success ? parsed.data : null;
  }
  if (event.type === 'plan.ready') {
    return 'awaiting_approval';
  }
  if (event.type === 'node.quota_exceeded') {
    return 'paused_quota';
  }
  if (event.type === 'node.failed') {
    return 'failed';
  }
  return null;
}

export interface NotificationEvaluationContext {
  task?: Task;
  activeTaskId: string | null;
  isPageHidden: boolean;
  notificationsEnabled: boolean;
  now?: number;
  recentKeys?: Map<string, number>;
  dedupeWindowMs?: number;
}

function shouldEmitWithDedupe(
  key: string,
  now: number,
  windowMs: number,
  recentKeys?: Map<string, number>,
): boolean {
  if (recentKeys === undefined) return true;
  const last = recentKeys.get(key);
  if (last !== undefined && now - last < windowMs) {
    return false;
  }
  recentKeys.set(key, now);
  return true;
}

/**
 * 评估全局高信号事件是否应当弹出系统/桌面通知。
 *
 * 规则：
 * - 急需决策或受阻类状态（待审批 / 额度受限 / 需人工介入 / 失败）：无论前后台都提醒，依赖短窗去重防连弹；
 * - 完成类状态（completed）：仅在页面退到后台或属于非当前活跃会话时提醒，避免正盯着屏幕时打扰。
 */
export function evaluateTaskNotification(
  event: NormalizedEvent,
  ctx: NotificationEvaluationContext,
): HostNotificationPayload | null {
  if (!ctx.notificationsEnabled) return null;

  const taskTitle = ctx.task?.title ?? event.taskId;
  const statusFromEvent = extractTaskStatusFromEvent(event);
  const now = ctx.now ?? Date.now();
  const dedupeWindowMs = ctx.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  const isBackgroundOrOtherTask = ctx.isPageHidden || event.taskId !== ctx.activeTaskId;

  let category: string | null = null;
  let title = '';
  let body = '';

  if (statusFromEvent === 'awaiting_approval') {
    category = 'awaiting_approval';
    title = `方案待审批 · ${taskTitle}`;
    body = event.summary.trim().length > 0 ? event.summary : 'Boss 已提交执行方案，等待你的确认';
  } else if (statusFromEvent === 'paused_quota') {
    category = 'paused_quota';
    title = `额度受限 · ${taskTitle}`;
    body = event.summary.trim().length > 0 ? event.summary : '节点触发限流或异常冻结，点击前往切换/接管';
  } else if (statusFromEvent === 'awaiting_human') {
    category = 'awaiting_human';
    title = `需要人工介入 · ${taskTitle}`;
    body = event.summary.trim().length > 0 ? event.summary : '任务执行过程中遇到冲突或阻断，请前往处理';
  } else if (statusFromEvent === 'failed') {
    category = 'failed';
    title = `任务失败 · ${taskTitle}`;
    body = event.summary.trim().length > 0 ? event.summary : '任务执行失败，点击查看日志详情';
  } else if (statusFromEvent === 'completed' && isBackgroundOrOtherTask) {
    category = 'completed';
    title = `任务已完成 · ${taskTitle}`;
    body = event.summary.trim().length > 0 ? event.summary : '执行与验收已完成，可审阅 Diff 并安全落地';
  } else if (event.type === 'report.ready' && isBackgroundOrOtherTask) {
    category = 'report.ready';
    title = `验收报告已生成 · ${taskTitle}`;
    body = '离线图文 HTML 验收报告已就绪';
  } else if (event.type === 'board.message') {
    const parsedMsg = TeamMessageSchema.safeParse(event.payload?.message);
    if (
      parsedMsg.success &&
      parsedMsg.data.senderType !== 'human' &&
      parsedMsg.data.mentions.some((m) => m.toLowerCase() === 'human')
    ) {
      category = 'board.human_mention';
      title = `群聊需要你确认 · ${taskTitle}`;
      body =
        event.summary.trim().length > 0
          ? event.summary
          : `@${parsedMsg.data.senderHandle} 在群聊中提到了你`;
    }
  }

  if (category === null) return null;

  const dedupeKey = `${event.taskId}:${category}`;
  if (!shouldEmitWithDedupe(dedupeKey, now, dedupeWindowMs, ctx.recentKeys)) {
    return null;
  }

  return {
    title,
    body,
    tag: dedupeKey,
    taskId: event.taskId,
  };
}
