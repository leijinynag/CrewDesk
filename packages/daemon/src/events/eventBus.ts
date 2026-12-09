import type { NormalizedEvent } from '@crewdesk/shared';

import type { CrewRepositories } from '../db/repositories.js';

type TaskEventListener = (event: NormalizedEvent) => void;
type NormalizedEventInput = Omit<NormalizedEvent, 'seq' | 'timestamp'> & { timestamp?: number };

/**
 * 任务级事件总线。
 *
 * 不变量：先落盘、后广播。
 * - `publish` 必须先把事件写入 SQLite 并取回权威 `seq`，再同步通知订阅者；
 *   这样实时订阅者与断线重连补拉的历史数据共享同一条 `seq` 时间线。
 * - 单个订阅者抛错不能影响其他订阅者，因此逐个 try/catch 并记录 stderr。
 */
export class TaskEventBus {
  private readonly listeners = new Map<string, Set<TaskEventListener>>();
  private readonly globalListeners = new Set<TaskEventListener>();

  constructor(private readonly repos: CrewRepositories) {}

  publish(input: NormalizedEventInput): NormalizedEvent {
    const event = this.repos.appendEvent(input);

    const subscribers = this.listeners.get(input.taskId);
    if (subscribers !== undefined) {
      // 复制一份再遍历，防止监听器在回调中退订导致迭代集合被修改。
      for (const listener of [...subscribers]) {
        try {
          listener(event);
        } catch (error) {
          console.error(`[TaskEventBus] 广播事件 seq=${event.seq} 时订阅者抛错:`, error);
        }
      }
    }

    if (this.globalListeners.size > 0) {
      for (const listener of [...this.globalListeners]) {
        try {
          listener(event);
        } catch (error) {
          console.error(`[TaskEventBus] 广播全局事件 seq=${event.seq} 时订阅者抛错:`, error);
        }
      }
    }

    return event;
  }

  subscribe(taskId: string, listener: TaskEventListener): () => void {
    let subscribers = this.listeners.get(taskId);
    if (subscribers === undefined) {
      subscribers = new Set<TaskEventListener>();
      this.listeners.set(taskId, subscribers);
    }
    subscribers.add(listener);

    return () => {
      subscribers.delete(listener);
      if (subscribers.size === 0) {
        this.listeners.delete(taskId);
      }
    };
  }

  /**
   * 订阅全部任务的高频/高信号事件（由调用方按需过滤），供全局通知流与未来桌面主进程消费。
   */
  subscribeAll(listener: TaskEventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  subscriberCount(taskId?: string): number {
    if (taskId !== undefined) {
      return this.listeners.get(taskId)?.size ?? 0;
    }

    let total = this.globalListeners.size;
    for (const subscribers of this.listeners.values()) {
      total += subscribers.size;
    }
    return total;
  }
}
