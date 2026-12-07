import {
  BossPlanSchema,
  DiffSnapshotSchema,
  ReviewResultSchema,
  TaskStatusSchema,
  type ApprovePlanRequest,
  type CreateTaskRequest,
  type DiffSnapshot,
  type EngineProfile,
  type NormalizedEvent,
  type OrchestrationMode,
  type Task,
  type TaskNode,
  type TaskStatus,
  type UpdateTaskConfigRequest,
} from '@crewdesk/shared';
import { z } from 'zod';
import { create } from 'zustand';

import * as api from '../api/client';
import { TaskSSEClient, type SseConnectionStatus } from '../api/sse';

const UI_PREFS_KEY = 'crewdesk:ui-prefs:v1';

const UiPrefsSchema = z.object({
  diffDrawerOpen: z.boolean().default(false),
  diffDrawerWidth: z.number().int().min(340).max(820).default(480),
  officeHeight: z.number().int().min(120).max(380).default(240),
  officeCollapsed: z.boolean().default(false),
  sidebarCollapsed: z.boolean().default(false),
});
export type UiPrefs = z.infer<typeof UiPrefsSchema>;

const DEFAULT_UI_PREFS: UiPrefs = {
  diffDrawerOpen: false,
  diffDrawerWidth: 480,
  officeHeight: 240,
  officeCollapsed: false,
  sidebarCollapsed: false,
};

/**
 * 从 localStorage 安全读取界面偏好：
 * 不信任本地存储内容，统一经 `unknown` + Zod 校验，损坏时回退默认值。
 */
export function loadUiPrefs(storage?: Pick<Storage, 'getItem'>): UiPrefs {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (store === undefined) return { ...DEFAULT_UI_PREFS };
    const raw = store.getItem(UI_PREFS_KEY);
    if (raw === null) return { ...DEFAULT_UI_PREFS };
    const parsedJson: unknown = JSON.parse(raw);
    const parsed = UiPrefsSchema.safeParse(parsedJson);
    return parsed.success ? parsed.data : { ...DEFAULT_UI_PREFS };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

function saveUiPrefs(prefs: UiPrefs): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;
    window.localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式或配额不足时静默忽略，不阻断交互。
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

export type ContextSwitchPrompt =
  | { kind: 'mode'; targetMode: OrchestrationMode }
  | { kind: 'engine'; targetEngineId: string }
  | null;

/**
 * 前端数据态（与 Zustand actions 分离，便于对 `reduceTaskEvent` 做纯函数单测）。
 */
export interface CrewDataState {
  engines: EngineProfile[];
  tasks: Task[];
  activeTaskId: string | null;
  nodesByTask: Record<string, TaskNode[]>;
  eventsByTask: Record<string, NormalizedEvent[]>;
  diffByTask: Record<string, DiffSnapshot | undefined>;
  sseStatus: SseConnectionStatus;
  probing: boolean;
  creatingTask: boolean;
  sending: boolean;
  errorBanner: string | null;
  newTaskModalOpen: boolean;
  /** 每个任务当前已打开的独立 Agent 对话窗口列表（按打开顺序挤压并排）。 */
  openChatNodeIdsByTask: Record<string, string[]>;
  /** 当前双击最大化的窗口节点 id；null 表示正常挤压并排。 */
  maximizedChatNodeId: string | null;
  /** 右侧 Diff 挤压抽屉是否展开（默认收起）。 */
  diffDrawerOpen: boolean;
  /** 右侧 Diff 抽屉宽度（px）。 */
  diffDrawerWidth: number;
  /** 抽屉收起期间收到 diff.updated 时标红点提醒。 */
  diffUnseenByTask: Record<string, boolean>;
  /** 像素办公室舞台高度（px，可拖拽调整）。 */
  officeHeight: number;
  /** 像素办公室舞台是否折叠为迷你条。 */
  officeCollapsed: boolean;
  /** 左侧任务栏是否折叠为图标栏。 */
  sidebarCollapsed: boolean;
  teamConfigModalOpen: boolean;
  contextSwitchModal: ContextSwitchPrompt;
  approvingPlan: boolean;
  savingConfig: boolean;
}

export interface SendMessageOptions {
  engineId?: string;
  model?: string;
  forceOrchestrate?: boolean;
}

interface CrewActions {
  bootstrap(): Promise<void>;
  probeEngines(): Promise<void>;
  selectTask(taskId: string): Promise<void>;
  createTask(req: CreateTaskRequest): Promise<boolean>;
  sendMessage(content: string, options?: SendMessageOptions): Promise<void>;
  stopActiveTask(): Promise<void>;
  toggleOrchestrationMode(mode: OrchestrationMode): Promise<void>;
  requestSwitchMode(mode: OrchestrationMode): void;
  requestSwitchEngine(targetEngineId?: string): void;
  closeContextSwitchModal(): void;
  confirmContextSwitch(targetEngineId?: string): Promise<void>;
  toggleChatWindow(taskId: string, nodeId: string): void;
  openChatWindow(taskId: string, nodeId: string): void;
  closeChatWindow(taskId: string, nodeId: string): void;
  toggleMaximizeChatWindow(nodeId: string): void;
  toggleDiffDrawer(): void;
  setDiffDrawerOpen(open: boolean): void;
  setDiffDrawerWidth(px: number): void;
  setOfficeHeight(px: number): void;
  toggleOfficeCollapsed(): void;
  toggleSidebarCollapsed(): void;
  openTeamConfigModal(): void;
  closeTeamConfigModal(): void;
  updateTaskConfig(req: UpdateTaskConfigRequest): Promise<boolean>;
  approveTaskPlan(req: ApprovePlanRequest): Promise<boolean>;
  refreshDiff(): Promise<void>;
  deleteTask(taskId: string): Promise<void>;
  clearError(): void;
  openNewTaskModal(): void;
  closeNewTaskModal(): void;
  dispose(): void;
}

export type CrewStore = CrewDataState & CrewActions;

const NODE_EVENT_TYPES = new Set<NormalizedEvent['type']>([
  'node.started',
  'node.step',
  'node.thinking',
  'node.tool_call',
  'node.tool_result',
  'node.text_delta',
  'node.quota_exceeded',
  'node.completed',
  'node.failed',
  'node.stopped',
]);

/** 当前活跃任务的 SSE 客户端，模块级单例，任务切换 / 页面卸载时彻底释放。 */
let activeSse: TaskSSEClient | null = null;

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function upsertNode(nodes: TaskNode[], node: TaskNode): TaskNode[] {
  const index = nodes.findIndex((item) => item.id === node.id);
  if (index === -1) return [...nodes, node];
  return nodes.map((item) => (item.id === node.id ? node : item));
}

/** 从归一化事件中提取节点状态变化与气泡文案。 */
function patchNodeForEvent(node: TaskNode, event: NormalizedEvent): TaskNode {
  const payload = event.payload ?? {};

  switch (event.type) {
    case 'node.started':
      return { ...node, status: 'working', bubble: event.summary };
    case 'node.step':
    case 'node.tool_call':
      return { ...node, bubble: event.summary };
    case 'node.quota_exceeded':
      return { ...node, status: 'paused_quota', bubble: event.summary };
    case 'node.completed': {
      const finalText = typeof payload.finalText === 'string' ? payload.finalText : undefined;
      return {
        ...node,
        status: 'done',
        endedAt: event.timestamp,
        bubble: finalText?.slice(0, 120) || event.summary,
      };
    }
    case 'node.failed':
      return { ...node, status: 'failed', endedAt: event.timestamp, bubble: event.summary };
    case 'node.stopped':
      return { ...node, status: 'stopped', endedAt: event.timestamp, bubble: event.summary };
    default:
      return node;
  }
}

/** 节点级事件映射到任务级状态机（仅单 Agent 模式直接使用）。 */
function taskStatusForEvent(type: NormalizedEvent['type']): TaskStatus | null {
  switch (type) {
    case 'node.started':
      return 'running';
    case 'node.completed':
      return 'idle';
    case 'node.quota_exceeded':
      return 'paused_quota';
    case 'node.failed':
      return 'failed';
    case 'node.stopped':
      return 'stopped';
    default:
      return null;
  }
}

/**
 * 纯函数事件归并器。
 * 按 `seq` 幂等去重，统一处理 Diff、多 Agent 状态机、Boss 规划、Reviewer 结论与节点状态。
 */
export function reduceTaskEvent(state: CrewDataState, event: NormalizedEvent): CrewDataState {
  const taskId = event.taskId;
  const existingEvents = state.eventsByTask[taskId] ?? [];

  if (existingEvents.some((item) => item.seq === event.seq)) {
    return state;
  }

  const events = [...existingEvents, event].sort((a, b) => a.seq - b.seq);
  let next: CrewDataState = {
    ...state,
    eventsByTask: {
      ...state.eventsByTask,
      [taskId]: events,
    },
  };

  // diff.updated：校验后更新 Diff；若抽屉收起，给按钮打未读红点。
  if (event.type === 'diff.updated') {
    const parsed = DiffSnapshotSchema.safeParse(event.payload?.diff);
    if (parsed.success) {
      next = {
        ...next,
        diffByTask: {
          ...next.diffByTask,
          [taskId]: parsed.data,
        },
        diffUnseenByTask: state.diffDrawerOpen
          ? next.diffUnseenByTask
          : {
              ...next.diffUnseenByTask,
              [taskId]: true,
            },
      };
    }
  }

  if (event.type === 'task.status_changed') {
    const parsed = TaskStatusSchema.safeParse(event.payload?.status);
    if (parsed.success) {
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === taskId ? { ...task, status: parsed.data, updatedAt: event.timestamp } : task,
        ),
      };
    }
  }

  if (event.type === 'plan.ready' || event.type === 'plan.approved') {
    const parsed = BossPlanSchema.safeParse(event.payload?.plan);
    if (parsed.success) {
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === taskId ? { ...task, plan: parsed.data, updatedAt: event.timestamp } : task,
        ),
      };
    }
  }

  if (event.type === 'review.completed') {
    const parsed = ReviewResultSchema.safeParse(event.payload?.reviewResult);
    if (parsed.success) {
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === taskId ? { ...task, reviewResult: parsed.data, updatedAt: event.timestamp } : task,
        ),
      };
    }
  }

  if (NODE_EVENT_TYPES.has(event.type)) {
    const nodes = next.nodesByTask[taskId] ?? [];
    next = {
      ...next,
      nodesByTask: {
        ...next.nodesByTask,
        [taskId]: nodes.map((node) => (node.id === event.nodeId ? patchNodeForEvent(node, event) : node)),
      },
    };
  }

  // 多 Agent 模式的任务级状态必须严格由 task.status_changed 驱动，绝不由单节点事件覆写。
  const taskStatus = taskStatusForEvent(event.type);
  if (taskStatus !== null) {
    next = {
      ...next,
      tasks: next.tasks.map((task) => {
        if (task.id !== taskId) return task;
        if (task.orchestrationMode !== 'single') return task;
        return { ...task, status: taskStatus, updatedAt: event.timestamp };
      }),
    };
  }

  return next;
}

const persistedPrefs = loadUiPrefs();

const initialDataState: CrewDataState = {
  engines: [],
  tasks: [],
  activeTaskId: null,
  nodesByTask: {},
  eventsByTask: {},
  diffByTask: {},
  sseStatus: 'disconnected',
  probing: false,
  creatingTask: false,
  sending: false,
  errorBanner: null,
  newTaskModalOpen: false,
  openChatNodeIdsByTask: {},
  maximizedChatNodeId: null,
  diffDrawerOpen: persistedPrefs.diffDrawerOpen,
  diffDrawerWidth: persistedPrefs.diffDrawerWidth,
  diffUnseenByTask: {},
  officeHeight: persistedPrefs.officeHeight,
  officeCollapsed: persistedPrefs.officeCollapsed,
  sidebarCollapsed: persistedPrefs.sidebarCollapsed,
  teamConfigModalOpen: false,
  contextSwitchModal: null,
  approvingPlan: false,
  savingConfig: false,
};

/** 新节点 / 编排阶段事件的详情补拉节流定时器。 */
let detailRefreshTimer: number | null = null;

function persistFromState(state: CrewDataState): void {
  saveUiPrefs({
    diffDrawerOpen: state.diffDrawerOpen,
    diffDrawerWidth: state.diffDrawerWidth,
    officeHeight: state.officeHeight,
    officeCollapsed: state.officeCollapsed,
    sidebarCollapsed: state.sidebarCollapsed,
  });
}

export const useCrewStore = create<CrewStore>()((set, get) => ({
  ...initialDataState,

  bootstrap: async () => {
    set({ errorBanner: null });
    try {
      const [enginesRes, tasksRes] = await Promise.all([api.fetchEngines(), api.fetchTasks()]);
      set({ engines: enginesRes.engines, tasks: tasksRes.tasks });
      void get().probeEngines();
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  probeEngines: async () => {
    set({ probing: true, errorBanner: null });
    try {
      const result = await api.probeEngines();
      set({ engines: result.engines });
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    } finally {
      set({ probing: false });
    }
  },

  selectTask: async (taskId) => {
    activeSse?.close();
    activeSse = null;
    if (detailRefreshTimer !== null) {
      window.clearTimeout(detailRefreshTimer);
      detailRefreshTimer = null;
    }

    set({
      activeTaskId: taskId,
      maximizedChatNodeId: null,
      sseStatus: 'disconnected',
      errorBanner: null,
    });
    try {
      const detail = await api.fetchTaskDetail(taskId);
      const lastSeq = detail.events.reduce((max, event) => Math.max(max, event.seq), 0);

      set((state) => ({
        tasks: state.tasks.some((task) => task.id === taskId)
          ? state.tasks.map((task) => (task.id === taskId ? detail.task : task))
          : [...state.tasks, detail.task],
        nodesByTask: { ...state.nodesByTask, [taskId]: detail.nodes },
        eventsByTask: { ...state.eventsByTask, [taskId]: detail.events },
        diffByTask: { ...state.diffByTask, [taskId]: detail.diff },
      }));

      const client = new TaskSSEClient({
        taskId,
        initialSeq: lastSeq,
        onEvent: (event) => {
          const knownNode = (get().nodesByTask[event.taskId] ?? []).some((node) => node.id === event.nodeId);
          const needsDetailRefresh =
            (event.type === 'node.started' && !knownNode) ||
            event.type === 'plan.ready' ||
            event.type === 'review.completed';

          set((state) => reduceTaskEvent(state, event));

          if (needsDetailRefresh && detailRefreshTimer === null) {
            detailRefreshTimer = window.setTimeout(() => {
              detailRefreshTimer = null;
              void api
                .fetchTaskDetail(event.taskId)
                .then((freshDetail) => {
                  set((state) => ({
                    nodesByTask: {
                      ...state.nodesByTask,
                      [event.taskId]: freshDetail.nodes,
                    },
                  }));
                })
                .catch(() => {
                  // 静默忽略补拉错误，避免中断 SSE。
                });
            }, 300);
          }
        },
        onStatus: (status) => set({ sseStatus: status }),
      });
      activeSse = client;
      client.start();
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  createTask: async (req) => {
    set({ creatingTask: true, errorBanner: null });
    try {
      const { task } = await api.createTask(req);
      set((state) => ({ tasks: [...state.tasks, task] }));
      await get().selectTask(task.id);
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    } finally {
      set({ creatingTask: false });
    }
  },

  sendMessage: async (content, options) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return;

    set({ sending: true, errorBanner: null });
    try {
      const result = await api.sendTaskMessage(taskId, {
        content,
        engineId: options?.engineId,
        model: options?.model,
        forceOrchestrate: options?.forceOrchestrate ?? false,
      });
      set((state) => ({
        tasks: state.tasks.map((task) => (task.id === taskId ? result.task : task)),
        nodesByTask: {
          ...state.nodesByTask,
          [taskId]: upsertNode(state.nodesByTask[taskId] ?? [], result.node),
        },
      }));
      await get().refreshDiff();
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    } finally {
      set({ sending: false });
    }
  },

  stopActiveTask: async () => {
    const taskId = get().activeTaskId;
    if (taskId === null) return;

    set({ errorBanner: null });
    try {
      await api.stopTask(taskId);
      await get().refreshDiff();
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  toggleOrchestrationMode: async (mode) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return;

    set({ errorBanner: null });
    try {
      const { task } = await api.updateTaskMode(taskId, mode);
      set((state) => ({
        tasks: state.tasks.map((item) => (item.id === taskId ? task : item)),
        openChatNodeIdsByTask: { ...state.openChatNodeIdsByTask, [taskId]: [] },
        maximizedChatNodeId: null,
      }));
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  requestSwitchMode: (mode) => {
    const state = get();
    const task = state.tasks.find((item) => item.id === state.activeTaskId);
    if (task === undefined || task.orchestrationMode === mode) return;

    const hasHistory =
      (state.nodesByTask[task.id] ?? []).length > 0 || (state.eventsByTask[task.id] ?? []).length > 0;
    if (!hasHistory) {
      void state.toggleOrchestrationMode(mode);
      return;
    }
    set({ contextSwitchModal: { kind: 'mode', targetMode: mode } });
  },

  requestSwitchEngine: (targetEngineId) => {
    const state = get();
    const task = state.tasks.find((item) => item.id === state.activeTaskId);
    if (task === undefined) return;
    const target = targetEngineId ?? task.defaultEngineId;

    const hasHistory =
      (state.nodesByTask[task.id] ?? []).length > 0 || (state.eventsByTask[task.id] ?? []).length > 0;
    if (!hasHistory && target !== task.defaultEngineId) {
      void state.updateTaskConfig({ defaultEngineId: target });
      return;
    }
    set({ contextSwitchModal: { kind: 'engine', targetEngineId: target } });
  },

  closeContextSwitchModal: () => {
    set({ contextSwitchModal: null });
  },

  confirmContextSwitch: async (targetEngineId) => {
    const prompt = get().contextSwitchModal;
    if (prompt === null) return;
    set({ contextSwitchModal: null });
    if (prompt.kind === 'mode') {
      await get().toggleOrchestrationMode(prompt.targetMode);
      return;
    }
    const nextEngineId = targetEngineId ?? prompt.targetEngineId;
    await get().updateTaskConfig({ defaultEngineId: nextEngineId });
  },

  toggleChatWindow: (taskId, nodeId) => {
    set((state) => {
      const current = state.openChatNodeIdsByTask[taskId] ?? [];
      const exists = current.includes(nodeId);
      const nextList = exists ? current.filter((id) => id !== nodeId) : [...current, nodeId];
      return {
        openChatNodeIdsByTask: { ...state.openChatNodeIdsByTask, [taskId]: nextList },
        maximizedChatNodeId: exists && state.maximizedChatNodeId === nodeId ? null : state.maximizedChatNodeId,
      };
    });
  },

  openChatWindow: (taskId, nodeId) => {
    set((state) => {
      const current = state.openChatNodeIdsByTask[taskId] ?? [];
      if (current.includes(nodeId)) return state;
      return {
        openChatNodeIdsByTask: { ...state.openChatNodeIdsByTask, [taskId]: [...current, nodeId] },
      };
    });
  },

  closeChatWindow: (taskId, nodeId) => {
    set((state) => {
      const current = state.openChatNodeIdsByTask[taskId] ?? [];
      if (!current.includes(nodeId)) return state;
      return {
        openChatNodeIdsByTask: {
          ...state.openChatNodeIdsByTask,
          [taskId]: current.filter((id) => id !== nodeId),
        },
        maximizedChatNodeId: state.maximizedChatNodeId === nodeId ? null : state.maximizedChatNodeId,
      };
    });
  },

  toggleMaximizeChatWindow: (nodeId) => {
    set((state) => ({
      maximizedChatNodeId: state.maximizedChatNodeId === nodeId ? null : nodeId,
    }));
  },

  toggleDiffDrawer: () => {
    set((state) => {
      const nextOpen = !state.diffDrawerOpen;
      const nextState: CrewDataState = {
        ...state,
        diffDrawerOpen: nextOpen,
        diffUnseenByTask:
          nextOpen && state.activeTaskId !== null
            ? { ...state.diffUnseenByTask, [state.activeTaskId]: false }
            : state.diffUnseenByTask,
      };
      persistFromState(nextState);
      return {
        diffDrawerOpen: nextState.diffDrawerOpen,
        diffUnseenByTask: nextState.diffUnseenByTask,
      };
    });
  },

  setDiffDrawerOpen: (open) => {
    set((state) => {
      const nextState: CrewDataState = {
        ...state,
        diffDrawerOpen: open,
        diffUnseenByTask:
          open && state.activeTaskId !== null
            ? { ...state.diffUnseenByTask, [state.activeTaskId]: false }
            : state.diffUnseenByTask,
      };
      persistFromState(nextState);
      return {
        diffDrawerOpen: nextState.diffDrawerOpen,
        diffUnseenByTask: nextState.diffUnseenByTask,
      };
    });
  },

  setDiffDrawerWidth: (px) => {
    set((state) => {
      const width = clamp(px, 340, 820);
      persistFromState({ ...state, diffDrawerWidth: width });
      return { diffDrawerWidth: width };
    });
  },

  setOfficeHeight: (px) => {
    set((state) => {
      const height = clamp(px, 120, 380);
      persistFromState({ ...state, officeHeight: height });
      return { officeHeight: height };
    });
  },

  toggleOfficeCollapsed: () => {
    set((state) => {
      const collapsed = !state.officeCollapsed;
      persistFromState({ ...state, officeCollapsed: collapsed });
      return { officeCollapsed: collapsed };
    });
  },

  toggleSidebarCollapsed: () => {
    set((state) => {
      const collapsed = !state.sidebarCollapsed;
      persistFromState({ ...state, sidebarCollapsed: collapsed });
      return { sidebarCollapsed: collapsed };
    });
  },

  openTeamConfigModal: () => {
    set({ teamConfigModalOpen: true, errorBanner: null });
  },

  closeTeamConfigModal: () => {
    set({ teamConfigModalOpen: false, errorBanner: null });
  },

  updateTaskConfig: async (req) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return false;

    set({ savingConfig: true, errorBanner: null });
    try {
      const { task } = await api.updateTaskConfig(taskId, req);
      set((state) => ({
        tasks: state.tasks.map((item) => (item.id === taskId ? task : item)),
      }));
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    } finally {
      set({ savingConfig: false });
    }
  },

  approveTaskPlan: async (req) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return false;

    set({ approvingPlan: true, errorBanner: null });
    try {
      const result = await api.approveTaskPlan(taskId, req);
      set((state) => {
        let nodesByTask = state.nodesByTask;
        if (result.node !== undefined) {
          nodesByTask = {
            ...nodesByTask,
            [taskId]: upsertNode(nodesByTask[taskId] ?? [], result.node),
          };
        }
        return {
          tasks: state.tasks.map((item) => (item.id === taskId ? result.task : item)),
          nodesByTask,
        };
      });
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    } finally {
      set({ approvingPlan: false });
    }
  },

  refreshDiff: async () => {
    const taskId = get().activeTaskId;
    if (taskId === null) return;

    try {
      const { diff } = await api.fetchTaskDiff(taskId);
      set((state) => ({
        diffByTask: { ...state.diffByTask, [taskId]: diff },
      }));
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  deleteTask: async (taskId) => {
    set({ errorBanner: null });
    try {
      await api.deleteTask(taskId);

      if (get().activeTaskId === taskId) {
        activeSse?.close();
        activeSse = null;
      }

      set((state) => {
        const nodesByTask = { ...state.nodesByTask };
        delete nodesByTask[taskId];
        const eventsByTask = { ...state.eventsByTask };
        delete eventsByTask[taskId];
        const diffByTask = { ...state.diffByTask };
        delete diffByTask[taskId];
        const openChatNodeIdsByTask = { ...state.openChatNodeIdsByTask };
        delete openChatNodeIdsByTask[taskId];
        const diffUnseenByTask = { ...state.diffUnseenByTask };
        delete diffUnseenByTask[taskId];

        return {
          tasks: state.tasks.filter((task) => task.id !== taskId),
          nodesByTask,
          eventsByTask,
          diffByTask,
          openChatNodeIdsByTask,
          diffUnseenByTask,
          activeTaskId: state.activeTaskId === taskId ? null : state.activeTaskId,
          maximizedChatNodeId: state.activeTaskId === taskId ? null : state.maximizedChatNodeId,
          sseStatus: state.activeTaskId === taskId ? 'disconnected' : state.sseStatus,
        };
      });
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  clearError: () => {
    set({ errorBanner: null });
  },

  openNewTaskModal: () => {
    set({ newTaskModalOpen: true, errorBanner: null });
  },

  closeNewTaskModal: () => {
    set({ newTaskModalOpen: false, errorBanner: null });
  },

  dispose: () => {
    activeSse?.close();
    activeSse = null;
    if (detailRefreshTimer !== null) {
      window.clearTimeout(detailRefreshTimer);
      detailRefreshTimer = null;
    }
    set({ sseStatus: 'disconnected' });
  },
}));

export function reduceTaskEventForTest(state: CrewDataState, event: NormalizedEvent): CrewDataState {
  return reduceTaskEvent(state, event);
}
