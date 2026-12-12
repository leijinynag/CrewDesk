import {
  BossPlanSchema,
  CrewMemberSchema,
  DiffSnapshotSchema,
  ExternalAppIdSchema,
  ReviewResultSchema,
  TaskStatusSchema,
  TeamMessageSchema,
  TeamSubModeSchema,
  type ApprovePlanRequest,
  type CreateCrewMemberRequest,
  type CreateProjectRequest,
  type CreateTaskPlanRequest,
  type CreateTaskRequest,
  type CrewMember,
  type DiffSnapshot,
  type DispatchPlanToWorkflowRequest,
  type EngineProfile,
  type ExternalAppId,
  type ExternalAppInfo,
  type HandoffBundle,
  type HandoffNodeRequest,
  type LandTaskRequest,
  type LandTaskResponse,
  type NormalizedEvent,
  type OrchestrationMode,
  type Project,
  type Task,
  type TaskNode,
  type TaskPlan,
  type TaskStatus,
  type TeamMessage,
  type TeamSubMode,
  type UpdateProjectRequest,
  type UpdateTaskConfigRequest,
  type UpdateTaskPlanRequest,
} from '@crewdesk/shared';
import { z } from 'zod';
import { create } from 'zustand';

import * as api from '../api/client';
import { GlobalSSEClient, TaskSSEClient, type SseConnectionStatus } from '../api/sse';
import { getHostBridge, type NotificationPermissionState } from '../platform/desktopBridge';
import {
  ACTIVE_TASK_STATUSES,
  ATTENTION_TASK_STATUSES,
  countAttentionTasks,
  evaluateTaskNotification,
  extractTaskStatusFromEvent,
} from '../platform/notificationCenter';

const UI_PREFS_KEY = 'crewdesk:ui-prefs:v1';

const UiPrefsSchema = z.object({
  diffDrawerOpen: z.boolean().default(false),
  diffDrawerWidth: z.number().int().min(340).max(820).default(480),
  officeHeight: z.number().int().min(120).max(380).default(240),
  officeCollapsed: z.boolean().default(false),
  sidebarCollapsed: z.boolean().default(false),
  collapsedProjectIds: z.array(z.string().min(1)).default([]),
  preferredExternalApp: ExternalAppIdSchema.nullable().default(null),
  notificationsEnabled: z.boolean().default(true),
});
export type UiPrefs = z.infer<typeof UiPrefsSchema>;

const DEFAULT_UI_PREFS: UiPrefs = {
  diffDrawerOpen: false,
  diffDrawerWidth: 480,
  officeHeight: 240,
  officeCollapsed: false,
  sidebarCollapsed: false,
  collapsedProjectIds: [],
  preferredExternalApp: null,
  notificationsEnabled: true,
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
export interface ProjectGroup {
  project: Project;
  tasks: Task[];
}

/** 按置顶优先 + 最近更新降序排列项目，并把任务归组到所属项目下。 */
export function groupTasksByProject(projects: Project[], tasks: Task[]): ProjectGroup[] {
  const sortedProjects = [...projects].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
  );
  const byProjectId = new Map<string, Task[]>();
  const ungrouped: Task[] = [];

  for (const task of tasks) {
    if (task.projectId !== undefined && task.projectId !== null) {
      const list = byProjectId.get(task.projectId) ?? [];
      list.push(task);
      byProjectId.set(task.projectId, list);
    } else {
      ungrouped.push(task);
    }
  }

  const groups: ProjectGroup[] = sortedProjects.map((project) => ({
    project,
    tasks: (byProjectId.get(project.id) ?? []).sort((a, b) => b.updatedAt - a.updatedAt),
  }));

  // 兜底：若存在尚未带 projectId 的内存任务（如测试夹具），按 targetDir 临时聚合成虚拟组。
  const orphanBuckets = new Map<string, Task[]>();
  for (const task of ungrouped) {
    const list = orphanBuckets.get(task.targetDir) ?? [];
    list.push(task);
    orphanBuckets.set(task.targetDir, list);
  }
  for (const [dir, list] of orphanBuckets.entries()) {
    const segs = dir.split('/').filter((s) => s.length > 0);
    groups.push({
      project: {
        id: `orphan:${dir}`,
        name: segs[segs.length - 1] ?? dir,
        rootPath: dir,
        isGitRepo: list[0]?.isGitRepo ?? false,
        pinned: false,
        worktreeHooks: null,
        createdAt: list[0]?.createdAt ?? 0,
        updatedAt: Math.max(...list.map((t) => t.updatedAt)),
      },
      tasks: list.sort((a, b) => b.updatedAt - a.updatedAt),
    });
  }

  return groups;
}

export type SidebarStatusFilter = 'all' | 'active' | 'attention' | 'completed';

/**
 * 按关键字与任务状态胶囊过滤项目分组：
 * - 命中项目名或路径时保留该项目下符合状态过滤的会话（无项目过滤词时只保留命中的会话）；
 * - 纯状态过滤模式下，自动隐藏不包含匹配会话的空项目组。
 */
export function filterProjectGroups(
  groups: readonly ProjectGroup[],
  query: string,
  statusFilter: SidebarStatusFilter,
): ProjectGroup[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0 && statusFilter === 'all') {
    return [...groups];
  }

  const matchesStatus = (task: Task): boolean => {
    switch (statusFilter) {
      case 'active':
        return ACTIVE_TASK_STATUSES.includes(task.status);
      case 'attention':
        return ATTENTION_TASK_STATUSES.includes(task.status);
      case 'completed':
        return task.status === 'completed';
      case 'all':
      default:
        return true;
    }
  };

  const result: ProjectGroup[] = [];
  for (const group of groups) {
    const { project, tasks } = group;
    const projectMatches =
      q.length > 0 &&
      (project.name.toLowerCase().includes(q) || project.rootPath.toLowerCase().includes(q));

    const filteredTasks = tasks.filter((task) => {
      if (!matchesStatus(task)) return false;
      if (q.length === 0 || projectMatches) return true;
      return (
        task.title.toLowerCase().includes(q) ||
        (task.branchName ?? '').toLowerCase().includes(q) ||
        task.targetDir.toLowerCase().includes(q)
      );
    });

    if (filteredTasks.length > 0 || (statusFilter === 'all' && projectMatches)) {
      result.push({ project, tasks: filteredTasks });
    }
  }
  return result;
}

export interface CrewDataState {
  engines: EngineProfile[];
  projects: Project[];
  tasks: Task[];
  activeTaskId: string | null;
  nodesByTask: Record<string, TaskNode[]>;
  eventsByTask: Record<string, NormalizedEvent[]>;
  diffByTask: Record<string, DiffSnapshot | undefined>;
  handoffsByTask: Record<string, HandoffBundle[]>;
  plansByTask: Record<string, TaskPlan[]>;
  crewByTask: Record<string, CrewMember[]>;
  boardMessagesByTask: Record<string, TeamMessage[]>;
  sseStatus: SseConnectionStatus;
  probing: boolean;
  creatingProject: boolean;
  creatingTask: boolean;
  sending: boolean;
  errorBanner: string | null;
  newTaskModalOpen: boolean;
  newTaskModalProjectId: string | null;
  projectSettingsModalId: string | null;
  collapsedProjectIds: string[];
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
  handoffModalNodeId: string | null;
  handoffBusy: boolean;
  reportModalOpen: boolean;
  plansDrawerOpen: boolean;
  savingPlan: boolean;
  postingBoardMessage: boolean;
  dispatchingPlan: boolean;
  generatingReport: boolean;
  landingBusy: boolean;
  lastLandResult: LandTaskResponse | null;
  approvingPlan: boolean;
  savingConfig: boolean;
  /** 宿主机已探测到的外部编辑器 / 终端 / 文件管理器列表。 */
  externalApps: ExternalAppInfo[];
  preferredExternalApp: ExternalAppId | null;
  notificationsEnabled: boolean;
  notificationPermission: NotificationPermissionState;
  commandPaletteOpen: boolean;
  sidebarQuery: string;
  sidebarStatusFilter: SidebarStatusFilter;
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
  addProjectViaPicker(): Promise<Project | null>;
  createProject(req: CreateProjectRequest): Promise<Project | null>;
  updateProject(projectId: string, req: UpdateProjectRequest): Promise<boolean>;
  toggleProjectPinned(projectId: string): Promise<boolean>;
  deleteProject(projectId: string, cleanupWorktrees?: boolean): Promise<boolean>;
  toggleProjectCollapsed(projectId: string): void;
  openProjectSettings(projectId: string): void;
  closeProjectSettings(): void;
  openNewTaskModalForProject(projectId: string): void;
  renameTask(taskId: string, title: string): Promise<boolean>;
  sendMessage(content: string, options?: SendMessageOptions): Promise<void>;
  stopActiveTask(): Promise<void>;
  toggleOrchestrationMode(mode: OrchestrationMode): Promise<void>;
  switchTeamSubMode(subMode: TeamSubMode): Promise<void>;
  postBoardMessage(content: string, planId?: string | null): Promise<TeamMessage | null>;
  addCrewMember(req: CreateCrewMemberRequest): Promise<CrewMember | null>;
  removeCrewMember(memberId: string): Promise<boolean>;
  stopCrewMember(memberId: string): Promise<boolean>;
  requestPlanReviewInChat(plan: TaskPlan, mentionHandles?: string[]): Promise<boolean>;
  dispatchPlanToWorkflow(
    taskId: string,
    planId: string,
    req?: DispatchPlanToWorkflowRequest,
  ): Promise<boolean>;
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
  openHandoffModal(nodeId: string): void;
  closeHandoffModal(): void;
  handoffNode(nodeId: string, req: HandoffNodeRequest): Promise<boolean>;
  openReportModal(): void;
  closeReportModal(): void;
  openPlansDrawer(): void;
  closePlansDrawer(): void;
  refreshTaskPlans(taskId: string): Promise<void>;
  createTaskPlan(taskId: string, req: CreateTaskPlanRequest): Promise<TaskPlan | null>;
  updateTaskPlan(taskId: string, planId: string, req: UpdateTaskPlanRequest): Promise<TaskPlan | null>;
  generateReport(enhanceWithAi?: boolean): Promise<boolean>;
  landActiveTask(req: LandTaskRequest): Promise<LandTaskResponse | null>;
  clearLastLandResult(): void;
  updateTaskConfig(req: UpdateTaskConfigRequest): Promise<boolean>;
  approveTaskPlan(req: ApprovePlanRequest): Promise<boolean>;
  refreshDiff(): Promise<void>;
  deleteTask(taskId: string): Promise<void>;
  clearError(): void;
  openNewTaskModal(): void;
  closeNewTaskModal(): void;
  refreshExternalApps(): Promise<void>;
  openExternal(targetPath: string, appId?: ExternalAppId): Promise<boolean>;
  toggleNotifications(): Promise<void>;
  requestNotificationPermission(): Promise<NotificationPermissionState>;
  openCommandPalette(): void;
  closeCommandPalette(): void;
  toggleCommandPalette(): void;
  setSidebarQuery(query: string): void;
  setSidebarStatusFilter(filter: SidebarStatusFilter): void;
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
let globalSse: GlobalSSEClient | null = null;
const notificationDedupe = new Map<string, number>();

function syncHostBadge(tasks: readonly Task[]): void {
  if (typeof window === 'undefined') return;
  getHostBridge().setBadgeCount(countAttentionTasks(tasks));
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function upsertNode(nodes: TaskNode[], node: TaskNode): TaskNode[] {
  const index = nodes.findIndex((item) => item.id === node.id);
  if (index === -1) return [...nodes, node];
  return nodes.map((item) => (item.id === node.id ? node : item));
}

function upsertCrewMember(members: CrewMember[], member: CrewMember): CrewMember[] {
  const index = members.findIndex((item) => item.id === member.id);
  if (index === -1) return [...members, member];
  return members.map((item) => (item.id === member.id ? member : item));
}

function upsertTeamMessage(messages: TeamMessage[], msg: TeamMessage): TeamMessage[] {
  if (messages.some((item) => item.id === msg.id || item.seq === msg.seq)) {
    return messages.map((item) => (item.id === msg.id || item.seq === msg.seq ? msg : item));
  }
  return [...messages, msg].sort((a, b) => a.seq - b.seq);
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
    const subModeParsed = TeamSubModeSchema.safeParse(event.payload?.teamSubMode);
    if (parsed.success) {
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === taskId
            ? {
                ...task,
                status: parsed.data,
                ...(subModeParsed.success ? { teamSubMode: subModeParsed.data } : {}),
                updatedAt: event.timestamp,
              }
            : task,
        ),
      };
    }
  }

  if (event.type === 'board.message') {
    const parsed = TeamMessageSchema.safeParse(event.payload?.message);
    if (parsed.success) {
      next = {
        ...next,
        boardMessagesByTask: {
          ...next.boardMessagesByTask,
          [taskId]: upsertTeamMessage(next.boardMessagesByTask[taskId] ?? [], parsed.data),
        },
      };
    }
  }

  if (event.type === 'crew.updated') {
    const removedId = event.payload?.removedMemberId;
    if (typeof removedId === 'string' && removedId.length > 0) {
      next = {
        ...next,
        crewByTask: {
          ...next.crewByTask,
          [taskId]: (next.crewByTask[taskId] ?? []).filter((m) => m.id !== removedId),
        },
      };
    } else {
      const parsed = CrewMemberSchema.safeParse(event.payload?.member);
      if (parsed.success) {
        next = {
          ...next,
          crewByTask: {
            ...next.crewByTask,
            [taskId]: upsertCrewMember(next.crewByTask[taskId] ?? [], parsed.data),
          },
        };
      }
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

  if (event.type === 'report.ready') {
    const reportPath = event.payload?.reportPath;
    if (typeof reportPath === 'string' && reportPath.length > 0) {
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === taskId ? { ...task, reportPath, updatedAt: event.timestamp } : task,
        ),
      };
    }
  }

  if (event.type === 'task.landed') {
    const action = event.payload?.action;
    if (action === 'discard') {
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === taskId
            ? { ...task, worktreePath: null, branchName: null, status: 'stopped', updatedAt: event.timestamp }
            : task,
        ),
      };
    } else if (action === 'merge_uncommitted') {
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === taskId ? { ...task, status: 'completed', updatedAt: event.timestamp } : task,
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
  projects: [],
  tasks: [],
  activeTaskId: null,
  nodesByTask: {},
  eventsByTask: {},
  diffByTask: {},
  handoffsByTask: {},
  plansByTask: {},
  crewByTask: {},
  boardMessagesByTask: {},
  sseStatus: 'disconnected',
  probing: false,
  creatingProject: false,
  creatingTask: false,
  sending: false,
  errorBanner: null,
  newTaskModalOpen: false,
  newTaskModalProjectId: null,
  projectSettingsModalId: null,
  collapsedProjectIds: persistedPrefs.collapsedProjectIds,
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
  handoffModalNodeId: null,
  handoffBusy: false,
  reportModalOpen: false,
  plansDrawerOpen: false,
  savingPlan: false,
  postingBoardMessage: false,
  dispatchingPlan: false,
  generatingReport: false,
  landingBusy: false,
  lastLandResult: null,
  approvingPlan: false,
  savingConfig: false,
  externalApps: [],
  preferredExternalApp: persistedPrefs.preferredExternalApp,
  notificationsEnabled: persistedPrefs.notificationsEnabled,
  notificationPermission:
    typeof window !== 'undefined' ? getHostBridge().getNotificationPermission() : 'unsupported',
  commandPaletteOpen: false,
  sidebarQuery: '',
  sidebarStatusFilter: 'all',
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
    collapsedProjectIds: state.collapsedProjectIds,
    preferredExternalApp: state.preferredExternalApp,
    notificationsEnabled: state.notificationsEnabled,
  });
}

export const useCrewStore = create<CrewStore>()((set, get) => ({
  ...initialDataState,

  bootstrap: async () => {
    set({ errorBanner: null });
    try {
      const [enginesRes, tasksRes, projectsRes, appsRes] = await Promise.all([
        api.fetchEngines(),
        api.fetchTasks(),
        api.fetchProjects(),
        api.fetchExternalApps().catch(() => ({ apps: [] as ExternalAppInfo[] })),
      ]);
      const bridge = getHostBridge();
      set({
        engines: enginesRes.engines,
        tasks: tasksRes.tasks,
        projects: projectsRes.projects,
        externalApps: appsRes.apps,
        notificationPermission: bridge.getNotificationPermission(),
      });
      syncHostBadge(tasksRes.tasks);

      globalSse?.close();
      globalSse = new GlobalSSEClient((event) => {
        const nextStatus = extractTaskStatusFromEvent(event);
        if (nextStatus !== null) {
          set((state) => {
            const exists = state.tasks.some((item) => item.id === event.taskId);
            if (!exists) return state;
            const nextTasks = state.tasks.map((item) =>
              item.id === event.taskId
                ? { ...item, status: nextStatus, updatedAt: Math.max(item.updatedAt, event.timestamp) }
                : item,
            );
            syncHostBadge(nextTasks);
            return { tasks: nextTasks };
          });
        }

        const current = get();
        const payload = evaluateTaskNotification(event, {
          task: current.tasks.find((item) => item.id === event.taskId),
          activeTaskId: current.activeTaskId,
          isPageHidden: typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
          notificationsEnabled: current.notificationsEnabled,
          recentKeys: notificationDedupe,
        });
        if (payload !== null) {
          void getHostBridge().notify({
            ...payload,
            onClick: () => {
              void get().selectTask(event.taskId);
            },
          });
        }
      });
      globalSse.start();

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
      handoffModalNodeId: null,
      reportModalOpen: false,
      plansDrawerOpen: false,
      lastLandResult: null,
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
        handoffsByTask: { ...state.handoffsByTask, [taskId]: detail.handoffs ?? [] },
        plansByTask: { ...state.plansByTask, [taskId]: detail.plans ?? [] },
        crewByTask: { ...state.crewByTask, [taskId]: detail.crewMembers ?? [] },
        boardMessagesByTask: {
          ...state.boardMessagesByTask,
          [taskId]: detail.boardMessages ?? [],
        },
      }));

      const client = new TaskSSEClient({
        taskId,
        initialSeq: lastSeq,
        onEvent: (event) => {
          const knownNode = (get().nodesByTask[event.taskId] ?? []).some((node) => node.id === event.nodeId);
          const boardMsgPlanId =
            event.type === 'board.message' &&
            typeof event.payload?.message === 'object' &&
            event.payload?.message !== null
              ? (event.payload.message as { planId?: unknown }).planId
              : null;
          const needsDetailRefresh =
            (event.type === 'node.started' && !knownNode) ||
            (event.type === 'crew.updated' && !knownNode) ||
            (typeof boardMsgPlanId === 'string' && boardMsgPlanId.length > 0) ||
            event.type === 'node.handoff' ||
            event.type === 'plan.ready' ||
            event.type === 'review.completed';

          set((state) => reduceTaskEvent(state, event));
          syncHostBadge(get().tasks);

          const current = get();
          const notifPayload = evaluateTaskNotification(event, {
            task: current.tasks.find((item) => item.id === event.taskId),
            activeTaskId: current.activeTaskId,
            isPageHidden: typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
            notificationsEnabled: current.notificationsEnabled,
            recentKeys: notificationDedupe,
          });
          if (notifPayload !== null) {
            void getHostBridge().notify({
              ...notifPayload,
              onClick: () => {
                void get().selectTask(event.taskId);
              },
            });
          }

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
                    handoffsByTask: {
                      ...state.handoffsByTask,
                      [event.taskId]: freshDetail.handoffs ?? [],
                    },
                    plansByTask: {
                      ...state.plansByTask,
                      [event.taskId]: freshDetail.plans ?? state.plansByTask[event.taskId] ?? [],
                    },
                    crewByTask: {
                      ...state.crewByTask,
                      [event.taskId]: freshDetail.crewMembers ?? state.crewByTask[event.taskId] ?? [],
                    },
                    boardMessagesByTask: {
                      ...state.boardMessagesByTask,
                      [event.taskId]:
                        freshDetail.boardMessages ?? state.boardMessagesByTask[event.taskId] ?? [],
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
      const { task, project } = await api.createTask(req);
      set((state) => {
        const projects =
          project === undefined
            ? state.projects
            : state.projects.some((p) => p.id === project.id)
              ? state.projects.map((p) => (p.id === project.id ? project : p))
              : [project, ...state.projects];
        const collapsedProjectIds =
          project !== undefined
            ? state.collapsedProjectIds.filter((id) => id !== project.id)
            : state.collapsedProjectIds;
        return { tasks: [...state.tasks, task], projects, collapsedProjectIds };
      });
      await get().selectTask(task.id);
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    } finally {
      set({ creatingTask: false });
    }
  },

  addProjectViaPicker: async () => {
    set({ creatingProject: true, errorBanner: null });
    try {
      const pick = await api.pickDirectory();
      if (pick.canceled || pick.path === null) return null;
      return await get().createProject({ rootPath: pick.path });
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return null;
    } finally {
      set({ creatingProject: false });
    }
  },

  createProject: async (req) => {
    set({ creatingProject: true, errorBanner: null });
    try {
      const { project } = await api.createProject(req);
      set((state) => ({
        projects: state.projects.some((p) => p.id === project.id)
          ? state.projects.map((p) => (p.id === project.id ? project : p))
          : [project, ...state.projects],
        collapsedProjectIds: state.collapsedProjectIds.filter((id) => id !== project.id),
      }));
      return project;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return null;
    } finally {
      set({ creatingProject: false });
    }
  },

  updateProject: async (projectId, req) => {
    set({ errorBanner: null });
    try {
      const { project } = await api.updateProject(projectId, req);
      set((state) => ({
        projects: state.projects.map((p) => (p.id === projectId ? project : p)),
      }));
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    }
  },

  toggleProjectPinned: async (projectId) => {
    const existing = get().projects.find((p) => p.id === projectId);
    if (existing === undefined) return false;
    return get().updateProject(projectId, { pinned: !existing.pinned });
  },

  deleteProject: async (projectId, cleanupWorktrees = true) => {
    set({ errorBanner: null });
    try {
      await api.deleteProject(projectId, cleanupWorktrees);
      const removedTaskIds = new Set(
        get()
          .tasks.filter((t) => t.projectId === projectId)
          .map((t) => t.id),
      );
      const activeRemoved =
        get().activeTaskId !== null && removedTaskIds.has(get().activeTaskId!);
      if (activeRemoved) {
        activeSse?.close();
        activeSse = null;
      }

      set((state) => {
        const nodesByTask = { ...state.nodesByTask };
        const eventsByTask = { ...state.eventsByTask };
        const diffByTask = { ...state.diffByTask };
        const handoffsByTask = { ...state.handoffsByTask };
        const plansByTask = { ...state.plansByTask };
        const crewByTask = { ...state.crewByTask };
        const boardMessagesByTask = { ...state.boardMessagesByTask };
        const openChatNodeIdsByTask = { ...state.openChatNodeIdsByTask };
        const diffUnseenByTask = { ...state.diffUnseenByTask };
        for (const id of removedTaskIds) {
          delete nodesByTask[id];
          delete eventsByTask[id];
          delete diffByTask[id];
          delete handoffsByTask[id];
          delete plansByTask[id];
          delete crewByTask[id];
          delete boardMessagesByTask[id];
          delete openChatNodeIdsByTask[id];
          delete diffUnseenByTask[id];
        }

        return {
          projects: state.projects.filter((p) => p.id !== projectId),
          tasks: state.tasks.filter((t) => t.projectId !== projectId),
          collapsedProjectIds: state.collapsedProjectIds.filter((id) => id !== projectId),
          projectSettingsModalId:
            state.projectSettingsModalId === projectId ? null : state.projectSettingsModalId,
          nodesByTask,
          eventsByTask,
          diffByTask,
          handoffsByTask,
          plansByTask,
          crewByTask,
          boardMessagesByTask,
          openChatNodeIdsByTask,
          diffUnseenByTask,
          activeTaskId: activeRemoved ? null : state.activeTaskId,
          maximizedChatNodeId: activeRemoved ? null : state.maximizedChatNodeId,
          sseStatus: activeRemoved ? 'disconnected' : state.sseStatus,
        };
      });
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    }
  },

  toggleProjectCollapsed: (projectId) => {
    set((state) => {
      const exists = state.collapsedProjectIds.includes(projectId);
      const collapsedProjectIds = exists
        ? state.collapsedProjectIds.filter((id) => id !== projectId)
        : [...state.collapsedProjectIds, projectId];
      persistFromState({ ...state, collapsedProjectIds });
      return { collapsedProjectIds };
    });
  },

  openProjectSettings: (projectId) => {
    set({ projectSettingsModalId: projectId, errorBanner: null });
  },

  closeProjectSettings: () => {
    set({ projectSettingsModalId: null });
  },

  openNewTaskModalForProject: (projectId) => {
    set({ newTaskModalOpen: true, newTaskModalProjectId: projectId, errorBanner: null });
  },

  renameTask: async (taskId, title) => {
    const trimmed = title.trim();
    if (trimmed.length === 0) return false;
    set({ errorBanner: null });
    try {
      const { task } = await api.updateTaskConfig(taskId, { title: trimmed });
      set((state) => ({
        tasks: state.tasks.map((item) => (item.id === taskId ? task : item)),
      }));
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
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
    const task = get().tasks.find((item) => item.id === taskId);

    set({ errorBanner: null });
    try {
      if (task?.orchestrationMode === 'multi' && task.teamSubMode === 'group_chat') {
        await api.pauseAllBoard(taskId);
        const { members } = await api.fetchCrewMembers(taskId);
        set((state) => ({
          crewByTask: { ...state.crewByTask, [taskId]: members },
        }));
      } else {
        await api.stopTask(taskId);
      }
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

  switchTeamSubMode: async (subMode) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return;

    set({ errorBanner: null });
    try {
      const { task } = await api.updateTaskMode(taskId, 'multi', subMode);
      const detail = await api.fetchTaskDetail(taskId);
      set((state) => ({
        tasks: state.tasks.map((item) => (item.id === taskId ? task : item)),
        nodesByTask: { ...state.nodesByTask, [taskId]: detail.nodes },
        crewByTask: { ...state.crewByTask, [taskId]: detail.crewMembers ?? [] },
        boardMessagesByTask: { ...state.boardMessagesByTask, [taskId]: detail.boardMessages ?? [] },
        openChatNodeIdsByTask: { ...state.openChatNodeIdsByTask, [taskId]: [] },
        maximizedChatNodeId: null,
      }));
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  postBoardMessage: async (content, planId = null) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return null;

    set({ postingBoardMessage: true, errorBanner: null });
    try {
      const { message } = await api.postBoardMessage(taskId, { content, planId });
      set((state) => ({
        boardMessagesByTask: {
          ...state.boardMessagesByTask,
          [taskId]: upsertTeamMessage(state.boardMessagesByTask[taskId] ?? [], message),
        },
      }));
      return message;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return null;
    } finally {
      set({ postingBoardMessage: false });
    }
  },

  addCrewMember: async (req) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return null;

    set({ errorBanner: null });
    try {
      const { member } = await api.createCrewMember(taskId, req);
      const detail = await api.fetchTaskDetail(taskId);
      set((state) => ({
        crewByTask: {
          ...state.crewByTask,
          [taskId]: detail.crewMembers ?? upsertCrewMember(state.crewByTask[taskId] ?? [], member),
        },
        nodesByTask: { ...state.nodesByTask, [taskId]: detail.nodes },
      }));
      return member;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return null;
    }
  },

  removeCrewMember: async (memberId) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return false;

    set({ errorBanner: null });
    try {
      await api.deleteCrewMember(taskId, memberId);
      set((state) => ({
        crewByTask: {
          ...state.crewByTask,
          [taskId]: (state.crewByTask[taskId] ?? []).filter((m) => m.id !== memberId),
        },
      }));
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    }
  },

  stopCrewMember: async (memberId) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return false;

    set({ errorBanner: null });
    try {
      await api.stopCrewMember(taskId, memberId);
      const { members } = await api.fetchCrewMembers(taskId);
      set((state) => ({
        crewByTask: { ...state.crewByTask, [taskId]: members },
      }));
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    }
  },

  requestPlanReviewInChat: async (plan, mentionHandles) => {
    const taskId = get().activeTaskId;
    const task = get().tasks.find((t) => t.id === taskId);
    if (taskId === null || task === undefined) return false;

    if (task.orchestrationMode !== 'multi' || task.teamSubMode !== 'group_chat') {
      await get().switchTeamSubMode('group_chat');
    }

    const members = get().crewByTask[taskId] ?? [];
    const defaultTargets =
      mentionHandles && mentionHandles.length > 0
        ? mentionHandles
        : members
            .filter((m) => m.handle.toLowerCase().includes('review') || !m.writable)
            .map((m) => m.handle)
            .slice(0, 2);
    const resolvedTargets =
      defaultTargets.length > 0
        ? defaultTargets
        : members.length > 0
          ? [members[0]!.handle]
          : [];
    const mentionPrefix = resolvedTargets.map((h) => `@${h}`).join(' ');
    const content = [
      mentionPrefix.length > 0 ? `${mentionPrefix} 请评审这份工程设计方案：` : '请大家评审这份工程设计方案：',
      `方案 #${plan.seq}《${plan.title}》（${plan.markdownPath}）`,
      '请检查目标拆解、跨仓库边界与验证命令是否完备，并给出修订建议。',
    ].join('\n');

    const sent = await get().postBoardMessage(content, plan.id);
    if (sent !== null) {
      set({ plansDrawerOpen: false });
      return true;
    }
    return false;
  },

  dispatchPlanToWorkflow: async (taskId, planId, req = {}) => {
    set({ dispatchingPlan: true, errorBanner: null });
    try {
      const { task, plan } = await api.dispatchPlanToWorkflow(taskId, planId, req);
      const { plans } = await api.fetchTaskPlans(taskId);
      set((state) => ({
        tasks: state.tasks.map((item) => (item.id === taskId ? task : item)),
        plansByTask: { ...state.plansByTask, [taskId]: plans },
        plansDrawerOpen: false,
      }));
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    } finally {
      set({ dispatchingPlan: false });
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

  openHandoffModal: (nodeId) => {
    set({ handoffModalNodeId: nodeId, errorBanner: null });
  },

  closeHandoffModal: () => {
    set({ handoffModalNodeId: null });
  },

  handoffNode: async (nodeId, req) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return false;

    set({ handoffBusy: true, errorBanner: null });
    try {
      const res = await api.handoffTaskNode(taskId, nodeId, req);
      set((state) => {
        const existingHandoffs = state.handoffsByTask[taskId] ?? [];
        const existingNodes = state.nodesByTask[taskId] ?? [];
        const nextNodes =
          res.newNode !== undefined ? upsertNode(existingNodes, res.newNode) : existingNodes;
        return {
          tasks: state.tasks.map((item) => (item.id === taskId ? res.task : item)),
          nodesByTask: { ...state.nodesByTask, [taskId]: nextNodes },
          handoffsByTask: { ...state.handoffsByTask, [taskId]: [...existingHandoffs, res.handoff] },
          handoffModalNodeId: req.mode === 'takeover' ? null : state.handoffModalNodeId,
        };
      });
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    } finally {
      set({ handoffBusy: false });
    }
  },

  openReportModal: () => {
    set({ reportModalOpen: true, errorBanner: null });
  },

  closeReportModal: () => {
    set({ reportModalOpen: false });
  },

  openPlansDrawer: () => {
    const taskId = get().activeTaskId;
    set({ plansDrawerOpen: true, errorBanner: null });
    if (taskId !== null) {
      void get().refreshTaskPlans(taskId);
    }
  },

  closePlansDrawer: () => {
    set({ plansDrawerOpen: false });
  },

  refreshTaskPlans: async (taskId) => {
    try {
      const { plans } = await api.fetchTaskPlans(taskId);
      set((state) => ({
        plansByTask: { ...state.plansByTask, [taskId]: plans },
      }));
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
    }
  },

  createTaskPlan: async (taskId, req) => {
    set({ savingPlan: true, errorBanner: null });
    try {
      const { plan } = await api.createTaskPlan(taskId, req);
      const { plans } = await api.fetchTaskPlans(taskId);
      set((state) => ({
        plansByTask: { ...state.plansByTask, [taskId]: plans },
        tasks:
          req.setActive === true
            ? state.tasks.map((t) => (t.id === taskId ? { ...t, activePlanId: plan.id } : t))
            : state.tasks,
      }));
      return plan;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return null;
    } finally {
      set({ savingPlan: false });
    }
  },

  updateTaskPlan: async (taskId, planId, req) => {
    set({ savingPlan: true, errorBanner: null });
    try {
      const { plan } = await api.updateTaskPlan(taskId, planId, req);
      const { plans } = await api.fetchTaskPlans(taskId);
      set((state) => ({
        plansByTask: { ...state.plansByTask, [taskId]: plans },
        tasks:
          req.setActive === true
            ? state.tasks.map((t) => (t.id === taskId ? { ...t, activePlanId: plan.id } : t))
            : state.tasks,
      }));
      return plan;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return null;
    } finally {
      set({ savingPlan: false });
    }
  },

  generateReport: async (enhanceWithAi = true) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return false;

    set({ generatingReport: true, errorBanner: null });
    try {
      const res = await api.generateTaskReport(taskId, { enhanceWithAi, force: true });
      set((state) => ({
        tasks: state.tasks.map((item) =>
          item.id === taskId ? { ...item, reportPath: res.reportPath } : item,
        ),
      }));
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    } finally {
      set({ generatingReport: false });
    }
  },

  landActiveTask: async (req) => {
    const taskId = get().activeTaskId;
    if (taskId === null) return null;

    set({ landingBusy: true, errorBanner: null });
    try {
      const res = await api.landTask(taskId, req);
      set((state) => ({
        tasks: state.tasks.map((item) => (item.id === taskId ? res.task : item)),
        lastLandResult: res,
      }));
      if (req.action === 'discard') {
        await get().refreshDiff();
      }
      return res;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return null;
    } finally {
      set({ landingBusy: false });
    }
  },

  clearLastLandResult: () => {
    set({ lastLandResult: null });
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
        const handoffsByTask = { ...state.handoffsByTask };
        delete handoffsByTask[taskId];
        const plansByTask = { ...state.plansByTask };
        delete plansByTask[taskId];
        const crewByTask = { ...state.crewByTask };
        delete crewByTask[taskId];
        const boardMessagesByTask = { ...state.boardMessagesByTask };
        delete boardMessagesByTask[taskId];
        const openChatNodeIdsByTask = { ...state.openChatNodeIdsByTask };
        delete openChatNodeIdsByTask[taskId];
        const diffUnseenByTask = { ...state.diffUnseenByTask };
        delete diffUnseenByTask[taskId];

        const nextTasks = state.tasks.filter((task) => task.id !== taskId);
        syncHostBadge(nextTasks);
        return {
          tasks: nextTasks,
          nodesByTask,
          eventsByTask,
          diffByTask,
          handoffsByTask,
          plansByTask,
          crewByTask,
          boardMessagesByTask,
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
    set({ newTaskModalOpen: true, newTaskModalProjectId: null, errorBanner: null });
  },

  closeNewTaskModal: () => {
    set({ newTaskModalOpen: false, newTaskModalProjectId: null, errorBanner: null });
  },

  refreshExternalApps: async () => {
    try {
      const res = await api.fetchExternalApps();
      set({ externalApps: res.apps });
    } catch {
      // 探测失败保留现有列表，不打断交互。
    }
  },

  openExternal: async (targetPath, appId) => {
    const state = get();
    const resolvedApp: ExternalAppId =
      appId ??
      state.preferredExternalApp ??
      state.externalApps.find((item) => item.available && item.kind === 'editor')?.id ??
      state.externalApps.find((item) => item.available)?.id ??
      'finder';

    if (appId !== undefined && appId !== state.preferredExternalApp) {
      const nextState = { ...state, preferredExternalApp: appId };
      set({ preferredExternalApp: appId });
      persistFromState(nextState);
    }

    try {
      await api.openExternalPath({ path: targetPath, appId: resolvedApp });
      return true;
    } catch (error) {
      set({ errorBanner: toErrorMessage(error) });
      return false;
    }
  },

  toggleNotifications: async () => {
    const state = get();
    const nextEnabled = !state.notificationsEnabled;
    let nextPermission = state.notificationPermission;
    if (nextEnabled) {
      const bridge = getHostBridge();
      nextPermission = bridge.getNotificationPermission();
      if (nextPermission === 'default') {
        nextPermission = await bridge.requestNotificationPermission();
      }
    }
    const nextState: CrewDataState = {
      ...state,
      notificationsEnabled: nextEnabled,
      notificationPermission: nextPermission,
    };
    set({ notificationsEnabled: nextEnabled, notificationPermission: nextPermission });
    persistFromState(nextState);
  },

  requestNotificationPermission: async () => {
    const perm = await getHostBridge().requestNotificationPermission();
    set({ notificationPermission: perm });
    return perm;
  },

  openCommandPalette: () => {
    set({ commandPaletteOpen: true });
  },

  closeCommandPalette: () => {
    set({ commandPaletteOpen: false });
  },

  toggleCommandPalette: () => {
    set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen }));
  },

  setSidebarQuery: (query) => {
    set({ sidebarQuery: query });
  },

  setSidebarStatusFilter: (filter) => {
    set({ sidebarStatusFilter: filter });
  },

  dispose: () => {
    activeSse?.close();
    activeSse = null;
    globalSse?.close();
    globalSse = null;
    if (detailRefreshTimer !== null) {
      window.clearTimeout(detailRefreshTimer);
      detailRefreshTimer = null;
    }
    if (typeof window !== 'undefined') {
      getHostBridge().setBadgeCount(0);
    }
    set({ sseStatus: 'disconnected' });
  },
}));

export function reduceTaskEventForTest(state: CrewDataState, event: NormalizedEvent): CrewDataState {
  return reduceTaskEvent(state, event);
}
