import {
  HIGH_SIGNAL_EVENT_TYPES,
  NormalizedEventSchema,
  NormalizedEventTypeSchema,
  type NormalizedEvent,
} from '@crewdesk/shared';

/**
 * SSE 客户端。
 *
 * 为什么必须自己维护 `afterSeq` 游标：
 * - Daemon 用 `afterSeq=N` 提供任务级单调递增的增量补拉；
 * - 断线后若不用最新 `seq` 重连，会把已经渲染过的事件重复推送，
 *   前端需要再次做幂等去重，且可能引发 UI 抖动。
 *
 * 为什么 EventSource 原生会自动重连，这里还要再包一层指数退避：
 * - EventSource 的重连间隔由浏览器决定，前端无法精细控制，也没有连接状态回调；
 * - 这里在 onerror 时主动 close 旧实例，按 1s → 2s → 4s → 上限 10s 重建连接，
 *   既保证补拉游标正确，又能把 `connecting/connected/reconnecting/disconnected` 实时反映到顶栏。
 */

export type SseConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface TaskSSEClientOptions {
  taskId: string;
  initialSeq: number;
  onEvent: (event: NormalizedEvent) => void;
  onStatus: (status: SseConnectionStatus) => void;
}

export class TaskSSEClient {
  private readonly taskId: string;
  private readonly onEvent: (event: NormalizedEvent) => void;
  private readonly onStatus: (status: SseConnectionStatus) => void;

  private lastSeq: number;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private eventSource: EventSource | null = null;
  private manuallyClosed = false;

  constructor(options: TaskSSEClientOptions) {
    this.taskId = options.taskId;
    this.lastSeq = options.initialSeq;
    this.onEvent = options.onEvent;
    this.onStatus = options.onStatus;
  }

  start(): void {
    this.manuallyClosed = false;
    this.connect();
  }

  /** 彻底释放 EventSource 与重连定时器，供任务切换 / 页面卸载时调用。 */
  close(): void {
    this.manuallyClosed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.eventSource?.close();
    this.eventSource = null;
    this.onStatus('disconnected');
  }

  private connect(): void {
    if (this.manuallyClosed) return;

    this.onStatus(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting');

    const url = `/api/tasks/${encodeURIComponent(this.taskId)}/events?afterSeq=${this.lastSeq}`;
    const eventSource = new EventSource(url);
    this.eventSource = eventSource;

    eventSource.onopen = () => {
      // 连接恢复后立即重置退避次数，保证下次断线从 1s 重新开始。
      this.reconnectAttempt = 0;
      this.onStatus('connected');
    };

    eventSource.onerror = () => {
      this.handleDisconnect();
    };

    // 为协议中全部事件类型注册监听，保证不遗漏任何一种归一化事件。
    for (const type of NormalizedEventTypeSchema.options) {
      eventSource.addEventListener(type, (raw) => {
        this.handleMessage(raw);
      });
    }
  }

  private handleMessage(raw: Event): void {
    const message = raw as MessageEvent;
    if (typeof message.data !== 'string') return;

    let data: unknown;
    try {
      data = JSON.parse(message.data) as unknown;
    } catch {
      return;
    }

    const parsed = NormalizedEventSchema.safeParse(data);
    if (!parsed.success) return;

    const event = parsed.data;
    // 幂等游标：小于等于当前游标的事件说明已经处理过，直接丢弃。
    if (event.seq <= this.lastSeq) return;

    this.lastSeq = event.seq;
    this.reconnectAttempt = 0;
    this.onStatus('connected');
    this.onEvent(event);
  }

  private handleDisconnect(): void {
    if (this.manuallyClosed) return;

    // 先关闭旧实例，避免浏览器原生重连与我们手动重连并存导致双流。
    this.eventSource?.close();
    this.eventSource = null;
    this.onStatus('reconnecting');

    const delay = Math.min(10_000, 1000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}

/**
 * 全局高信号事件流客户端（连接 `/api/events`），用于跨任务同步状态与触发桌面/浏览器通知。
 */
export class GlobalSSEClient {
  private readonly onEvent: (event: NormalizedEvent) => void;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private eventSource: EventSource | null = null;
  private manuallyClosed = false;

  constructor(onEvent: (event: NormalizedEvent) => void) {
    this.onEvent = onEvent;
  }

  start(): void {
    if (typeof EventSource === 'undefined') return;
    this.manuallyClosed = false;
    this.connect();
  }

  close(): void {
    this.manuallyClosed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.eventSource?.close();
    this.eventSource = null;
  }

  private connect(): void {
    if (this.manuallyClosed) return;
    const eventSource = new EventSource('/api/events');
    this.eventSource = eventSource;

    eventSource.onopen = () => {
      this.reconnectAttempt = 0;
    };

    eventSource.onerror = () => {
      if (this.manuallyClosed) return;
      this.eventSource?.close();
      this.eventSource = null;
      const delay = Math.min(10_000, 1000 * 2 ** this.reconnectAttempt);
      this.reconnectAttempt += 1;
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    };

    for (const type of HIGH_SIGNAL_EVENT_TYPES) {
      eventSource.addEventListener(type, (raw) => {
        const message = raw as MessageEvent;
        if (typeof message.data !== 'string') return;
        try {
          const data: unknown = JSON.parse(message.data) as unknown;
          const parsed = NormalizedEventSchema.safeParse(data);
          if (parsed.success) {
            this.onEvent(parsed.data);
          }
        } catch {
          // 忽略异常事件帧。
        }
      });
    }
  }
}
