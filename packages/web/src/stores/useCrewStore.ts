import {
  DiffSnapshotSchema,
  type CreateTaskRequest,
  type DiffSnapshot,
  type EngineProfile,
  type NodeStatus,
  type NormalizedEvent,
  type OrchestrationMode,
  type Task,
  type TaskNode,
  type TaskStatus,
} from '@crewdesk/shared';
import { create } from 'zustand';

import * as api from '../api/client';
import { TaskSSEClient, type SseConnectionStatus } from '../api/sse';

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
}

interface CrewActions {
  bootstrap(): Promise<void>;
  probeEngines(): Promise<void>;
  selectTask(taskId: string): Promise<void>;
  createTask(req: CreateTaskRequest): Promise<boolean>;
  sendMessage(content: string, engineId?: string, model?: string): Promise<void>;
  stopActiveTask(): Promise<void>;
  toggleOrchestrationMode(mode: OrchestrationMode): Promise<void>;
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
      // 步骤与工具调用不改变节点状态，只推进气泡，方便左侧与流内实时看到“正在做什么”。
      return { ...node, bubble: event.summary };
    case 'node.quota_exceeded':
      return { ...node, status: 'paused_quota', bubble: event.summary };
    case 'node.completed': {
      const finalText = typeof payload.finalText === 'string' ? payload.finalText : undefined;
      return { ...node, status: 'done', bubble: finalText?.slice(0, 120) || event.summary };
    }
    case 'node.failed':
      return { ...node, status: 'failed', bubble: event.summary };
    case 'node.stopped':
      return { ...node, status: 'stopped', bubble: event.summary };
    default:
      return node;
  }
}

/** 节点级事件映射到任务级状态机。 */
function taskStatusForEvent(type: NormalizedEvent['type']): TaskStatus | null {
  switch (type) {
    case 'node.started':
      return 'running';
    case 'node.completed':
      // 单 Agent 每轮完成后回到 idle，支持连续多轮对话。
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
 *
 * 为什么 seq 需要幂等去重：
 * - SSE 断线重连可能让同一事件在“历史补拉”和“实时推送”边界重复到达；
 * - seq 是任务级单调递增游标，重复投递同 seq 时必须整体跳过，
 *   否则事件列表重复插入、节点气泡回退、diff 面板闪烁。
 */
export function reduceTaskEvent(state: CrewDataState, event: NormalizedEvent): CrewDataState {
  const taskId = event.taskId;
  const existingEvents = state.eventsByTask[taskId] ?? [];

  // 幂等去重：同 seq 事件只保留第一次。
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

  // diff.updated 的 payload.diff 必须经过 DiffSnapshotSchema 校验，防止后端协议漂移污染 UI。
  if (event.type === 'diff.updated') {
    const parsed = DiffSnapshotSchema.safeParse(event.payload?.diff);
    if (parsed.success) {
      next = {
        ...next,
        diffByTask: {
          ...next.diffByTask,
          [taskId]: parsed.data,
        },
      };
    }
  }

  // 节点级事件：同步节点状态与气泡。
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

  // 任务级状态联动：node.completed 回置 idle，node.quota_exceeded 置 paused_quota 等。
  const taskStatus = taskStatusForEvent(event.type);
  if (taskStatus !== null) {
    next = {
      ...next,
      tasks: next.tasks.map((task) =>
        task.id === taskId ? { ...task, status: taskStatus, updatedAt: event.timestamp } : task,
      ),
    };
  }

  return next;
}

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
};

export const useCrewStore = create<CrewStore>()((set, get) => ({
  ...initialDataState,

  bootstrap: async () => {
    set({ errorBanner: null });
    try {
      // 引擎与任务并行拉取，再触发一次后台本机探活。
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
    // 切换任务前先释放旧 SSE，避免两个任务的事件流串扰。
    activeSse?.close();
    activeSse = null;

    set({ activeTaskId: taskId, sseStatus: 'disconnected', errorBanner: null });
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
        onEvent: (event) => set((state) => reduceTaskEvent(state, event)),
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

  sendMessage: async (content, engineId, model) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return;

    set({ sending: true, errorBanner: null });
    try {
      const result = await api.sendTaskMessage(taskId, { content, engineId, model });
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
      }));
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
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

        return {
          tasks: state.tasks.filter((task) => task.id !== taskId),
          nodesByTask,
          eventsByTask,
          diffByTask,
          activeTaskId: state.activeTaskId === taskId ? null : state.activeTaskId,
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
    set({ sseStatus: 'disconnected' });
  },
}));

export function reduceTaskEventForTest(state: CrewDataState, event: NormalizedEvent): CrewDataState {
  return reduceTaskEvent(state, event);
}
