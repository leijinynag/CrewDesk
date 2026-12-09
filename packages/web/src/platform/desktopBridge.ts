export type NotificationPermissionState = 'default' | 'granted' | 'denied' | 'unsupported';

export interface HostNotificationPayload {
  title: string;
  body: string;
  tag?: string;
  taskId?: string;
  onClick?: () => void;
}

/**
 * 桌面 / 浏览器统一宿主桥接协议。
 *
 * 为什么先抽离一层 Bridge：
 * - 当前 Web 端通过浏览器 `Notification API` 与 `document.title` 计数兜底运行；
 * - 未来打包为 Electron / Tauri 原生应用（P4-02）时，只需在 preload 脚本注入
 *   `window.__CREWDESK_HOST__`，即可无痛切换为 macOS 原生系统通知、Dock 角标与窗口前置聚焦，
 *   不需要修改任何业务组件或 Store 逻辑。
 */
export interface CrewDeskHostBridge {
  readonly runtime: 'browser' | 'electron' | 'tauri';
  getNotificationPermission(): NotificationPermissionState;
  requestNotificationPermission(): Promise<NotificationPermissionState>;
  notify(payload: HostNotificationPayload): Promise<boolean>;
  setBadgeCount(count: number): void;
  focusWindow(): void;
}

declare global {
  interface Window {
    __CREWDESK_HOST__?: CrewDeskHostBridge;
  }
}

export interface BrowserNotificationInstance {
  onclick: (() => void) | null;
  close?: () => void;
}

export interface BrowserNotificationStatic {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstance;
}

export interface WebHostBridgeDeps {
  docTitleBase?: string;
  notificationApi?: BrowserNotificationStatic;
  setTitle?: (title: string) => void;
  focusWindow?: () => void;
}

function normalizePermission(permission: NotificationPermission | undefined): NotificationPermissionState {
  if (permission === 'granted' || permission === 'denied' || permission === 'default') {
    return permission;
  }
  return 'unsupported';
}

export function createWebHostBridge(deps: WebHostBridgeDeps = {}): CrewDeskHostBridge {
  const baseTitle = deps.docTitleBase ?? 'CrewDesk';
  const resolveNotificationApi = (): BrowserNotificationStatic | undefined => {
    if (deps.notificationApi !== undefined) return deps.notificationApi;
    if (typeof window !== 'undefined' && 'Notification' in window) {
      return window.Notification as unknown as BrowserNotificationStatic;
    }
    return undefined;
  };
  const applyTitle = (title: string): void => {
    if (deps.setTitle !== undefined) {
      deps.setTitle(title);
      return;
    }
    if (typeof document !== 'undefined') {
      document.title = title;
    }
  };
  const focus = (): void => {
    if (deps.focusWindow !== undefined) {
      deps.focusWindow();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.focus === 'function') {
      window.focus();
    }
  };

  return {
    runtime: 'browser',

    getNotificationPermission(): NotificationPermissionState {
      const api = resolveNotificationApi();
      if (api === undefined) return 'unsupported';
      return normalizePermission(api.permission);
    },

    async requestNotificationPermission(): Promise<NotificationPermissionState> {
      const api = resolveNotificationApi();
      if (api === undefined) return 'unsupported';
      if (api.permission === 'granted' || api.permission === 'denied') {
        return api.permission;
      }
      try {
        const result = await api.requestPermission();
        return normalizePermission(result);
      } catch {
        return 'denied';
      }
    },

    async notify(payload: HostNotificationPayload): Promise<boolean> {
      const api = resolveNotificationApi();
      if (api === undefined || api.permission !== 'granted') {
        return false;
      }
      try {
        const instance = new api(payload.title, {
          body: payload.body,
          tag: payload.tag,
        });
        instance.onclick = () => {
          focus();
          payload.onClick?.();
          instance.close?.();
        };
        return true;
      } catch {
        return false;
      }
    },

    setBadgeCount(count: number): void {
      const safe = Math.max(0, Math.floor(count));
      applyTitle(safe > 0 ? `[${safe}] ${baseTitle}` : baseTitle);
    },

    focusWindow(): void {
      focus();
    },
  };
}

let cachedWebBridge: CrewDeskHostBridge | null = null;

/**
 * 获取当前宿主桥接实现：优先使用桌面壳注入的 `window.__CREWDESK_HOST__`，否则回退浏览器实现。
 */
export function getHostBridge(): CrewDeskHostBridge {
  if (typeof window !== 'undefined' && window.__CREWDESK_HOST__ !== undefined) {
    return window.__CREWDESK_HOST__;
  }
  if (cachedWebBridge === null) {
    cachedWebBridge = createWebHostBridge();
  }
  return cachedWebBridge;
}
