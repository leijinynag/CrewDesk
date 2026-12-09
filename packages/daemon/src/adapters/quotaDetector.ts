import type { QuotaReasonCategory } from '@crewdesk/shared';

/**
 * 多信号限流 / 异常探测器与心跳看门狗。
 *
 * 覆盖三类信号：
 * 1. rate_limit：HTTP 429 及额度 / 频率 / 资源耗尽类错误；
 * 2. auth_error：HTTP 401 及认证失效 / 登录态过期类错误；
 * 3. heartbeat_timeout：实时输出长时间静默，由看门狗触发。
 */

/** 面向适配器与编排层的统一限流信号。 */
export interface QuotaSignal {
  category: QuotaReasonCategory;
  /** 面向用户的简短中文摘要，如「检测到额度/频率受限（HTTP 429）」。 */
  reason: string;
  matchedPattern: string;
  rawText: string;
}

/** 限流 / 额度类关键字（统一小写，大小写不敏感匹配）。 */
const RATE_LIMIT_KEYWORDS = [
  'rate_limit',
  'rate limit',
  'insufficient_quota',
  'resource_exhausted',
  'quota exceeded',
  'usage_limit',
  'too many requests',
  'credit balance',
  'billing_hard_limit',
  'overloaded_error',
  'capacity_exhausted',
  'limit reached',
] as const;

/** 认证失效类关键字（统一小写，大小写不敏感匹配）。 */
const AUTH_ERROR_KEYWORDS = [
  'invalid_api_key',
  'authentication_error',
  'unauthorized',
  'not logged in',
  'login required',
  'token expired',
  'invalid_grant',
  'api key not valid',
] as const;

const RATE_LIMIT_REASON = '检测到额度/频率受限，已冻结现场等待接管';
const AUTH_ERROR_REASON = '检测到认证失效，已冻结现场等待接管';
const HEARTBEAT_TIMEOUT_REASON = '长时间无响应（心跳超时），已冻结现场等待接管';

/** rawText 截断上限，防止超长 stderr 污染事件库与前端展示。 */
const RAW_TEXT_MAX_CHARS = 500;

function truncateRaw(text: string): string {
  return text.length <= RAW_TEXT_MAX_CHARS ? text : text.slice(0, RAW_TEXT_MAX_CHARS);
}

/**
 * 探测纯文本中的限流 / 认证失效信号。
 *
 * 为什么绝不使用裸 `.includes('429')` / `.includes('401')`：
 * - UUID（如 `550e8400-e29b-4290-...`）、端口号（如 `14012`）、行号或时间戳中常包含连写的
 *   `429` / `401` 子串，裸子串匹配会误触发限流冻结；
 * - 这里对数字信号使用词边界 `\b429\b` / `\b401\b`，只有独立的 HTTP 状态码才会命中；
 * - 关键字同样统一小写后做包含匹配，并优先判定 rate_limit，再判定 auth_error。
 */
export function detectQuotaSignal(text: string): QuotaSignal | null {
  if (typeof text !== 'string' || text.length === 0) return null;

  if (/\b429\b/.test(text)) {
    return {
      category: 'rate_limit',
      reason: RATE_LIMIT_REASON,
      matchedPattern: '429',
      rawText: truncateRaw(text),
    };
  }

  const lower = text.toLowerCase();
  for (const keyword of RATE_LIMIT_KEYWORDS) {
    if (lower.includes(keyword)) {
      return {
        category: 'rate_limit',
        reason: RATE_LIMIT_REASON,
        matchedPattern: keyword,
        rawText: truncateRaw(text),
      };
    }
  }

  if (/\b401\b/.test(text)) {
    return {
      category: 'auth_error',
      reason: AUTH_ERROR_REASON,
      matchedPattern: '401',
      rawText: truncateRaw(text),
    };
  }

  for (const keyword of AUTH_ERROR_KEYWORDS) {
    if (lower.includes(keyword)) {
      return {
        category: 'auth_error',
        reason: AUTH_ERROR_REASON,
        matchedPattern: keyword,
        rawText: truncateRaw(text),
      };
    }
  }

  return null;
}

/**
 * 解析心跳超时阈值。
 *
 * 优先级：显式入参 -> `CREWDESK_HEARTBEAT_TIMEOUT_MS` 环境变量 -> 默认 5 分钟。
 * 返回值 <= 0 表示关闭心跳看门狗。
 */
export function resolveHeartbeatTimeoutMs(explicitMs?: number): number {
  if (explicitMs !== undefined) {
    return explicitMs > 0 ? explicitMs : 0;
  }

  const env = process.env.CREWDESK_HEARTBEAT_TIMEOUT_MS;
  if (env !== undefined) {
    const parsed = Number(env);
    if (Number.isFinite(parsed)) {
      return parsed > 0 ? parsed : 0;
    }
  }

  return 300_000;
}

/**
 * 实时限流 / 心跳看门狗。
 *
 * 不变量：
 * - 整个运行期只会触发一次 `onTriggered`，后续 `inspectText` / `recordSignal` 幂等返回；
 * - 触发时停止心跳定时器，避免冻结后仍残留 timer 句柄；
 * - `dispose` 必须在适配器 finally 中调用，杜绝定时器泄漏。
 */
export class QuotaWatchdog {
  private triggered = false;
  private signal: QuotaSignal | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly timeoutMs: number;
  private readonly onTriggered: (signal: QuotaSignal) => void;

  constructor(options: { heartbeatTimeoutMs?: number; onTriggered: (signal: QuotaSignal) => void }) {
    this.onTriggered = options.onTriggered;
    this.timeoutMs = resolveHeartbeatTimeoutMs(options.heartbeatTimeoutMs);
    if (this.timeoutMs > 0) {
      this.startTimer();
    }
  }

  /** 实时输出到达时重置心跳计时器；已触发或看门狗关闭时为空操作。 */
  touchHeartbeat(): void {
    if (this.timeoutMs <= 0 || this.triggered) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    this.startTimer();
  }

  /** 检查实时文本；命中信号则登记并触发一次 onTriggered。 */
  inspectText(text: string): QuotaSignal | null {
    if (this.triggered) return this.signal;
    const signal = detectQuotaSignal(text);
    if (signal !== null) {
      this.fire(signal);
    }
    return signal;
  }

  /**
   * 供结构化 stdout 事件在已识别限流时登记信号。
   *
   * 幂等：即使解析器已经推送过 `node.quota_exceeded`，这里也只登记并触发一次冻结。
   */
  recordSignal(signal: QuotaSignal): void {
    if (this.triggered) return;
    this.fire(signal);
  }

  getSignal(): QuotaSignal | null {
    return this.signal;
  }

  isTriggered(): boolean {
    return this.triggered;
  }

  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private startTimer(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.triggered) return;
      this.fire({
        category: 'heartbeat_timeout',
        reason: HEARTBEAT_TIMEOUT_REASON,
        matchedPattern: 'heartbeat_timeout',
        rawText: HEARTBEAT_TIMEOUT_REASON,
      });
    }, this.timeoutMs);
    this.timer.unref?.();
  }

  private fire(signal: QuotaSignal): void {
    if (this.triggered) return;
    this.triggered = true;
    this.signal = signal;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.onTriggered(signal);
  }
}
