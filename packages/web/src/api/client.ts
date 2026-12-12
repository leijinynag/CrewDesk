import {
  ApprovePlanRequestSchema,
  CreateCrewMemberRequestSchema,
  CreateProjectRequestSchema,
  CreateTaskPlanRequestSchema,
  CreateTaskRequestSchema,
  CrewMemberResponseSchema,
  CrewMemberSchema,
  CrewMembersResponseSchema,
  DiffSnapshotSchema,
  DispatchPlanToWorkflowRequestSchema,
  DispatchPlanToWorkflowResponseSchema,
  EngineProfileSchema,
  ExternalAppInfoSchema,
  GenerateReportRequestSchema,
  GenerateReportResponseSchema,
  HandoffBundleSchema,
  HandoffNodeRequestSchema,
  HandoffNodeResponseSchema,
  LandTaskRequestSchema,
  LandTaskResponseSchema,
  NormalizedEventSchema,
  OpenExternalRequestSchema,
  OpenExternalResponseSchema,
  OrchestrationModeSchema,
  PauseAllBoardResponseSchema,
  PickDirectoryResponseSchema,
  PostBoardMessageRequestSchema,
  ProjectGitInfoSchema,
  ProjectSchema,
  PruneWorktreeRequestSchema,
  SendMessageRequestSchema,
  TaskNodeSchema,
  TaskPlanResponseSchema,
  TaskPlanSchema,
  TaskPlansResponseSchema,
  TaskSchema,
  TeamMessageResponseSchema,
  TeamMessageSchema,
  TeamMessagesResponseSchema,
  TeamSubModeSchema,
  UpdateCrewMemberRequestSchema,
  UpdateModeRequestSchema,
  UpdateProjectRequestSchema,
  UpdateTaskConfigRequestSchema,
  UpdateTaskPlanRequestSchema,
  parseOrThrow,
  type ApprovePlanRequest,
  type CreateCrewMemberRequest,
  type CreateProjectRequest,
  type CreateTaskPlanRequest,
  type CreateTaskRequest,
  type CrewMember,
  type DiffSnapshot,
  type DispatchPlanToWorkflowRequest,
  type DispatchPlanToWorkflowResponse,
  type EngineProfile,
  type ExternalAppInfo,
  type GenerateReportRequest,
  type GenerateReportResponse,
  type HandoffBundle,
  type HandoffNodeRequest,
  type HandoffNodeResponse,
  type LandTaskRequest,
  type LandTaskResponse,
  type NormalizedEvent,
  type OpenExternalRequest,
  type OpenExternalResponse,
  type OrchestrationMode,
  type PauseAllBoardResponse,
  type PickDirectoryResponse,
  type PostBoardMessageRequest,
  type Project,
  type ProjectGitInfo,
  type PruneWorktreeRequest,
  type SendMessageRequest,
  type Task,
  type TaskNode,
  type TaskPlan,
  type TeamMessage,
  type TeamSubMode,
  type UpdateCrewMemberRequest,
  type UpdateProjectRequest,
  type UpdateTaskConfigRequest,
  type UpdateTaskPlanRequest,
} from '@crewdesk/shared';
import { z } from 'zod';

/**
 * REST 客户端统一入口。
 *
 * 为什么所有响应都要过 Zod 而不是直接 `as`：
 * - Daemon 与 Web 之间存在 HTTP 边界，运行时数据必须被独立校验；
 * - 若直接 `as` 会让协议漂移在编译期被掩盖，最终在前端渲染时才炸。
 */

/** 携带服务端可读 message 的请求错误。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const HealthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.string(),
  version: z.string(),
  uptimeMs: z.number().int().nonnegative(),
  timestamp: z.number().int().nonnegative(),
});

const EnginesResponseSchema = z.object({ engines: z.array(EngineProfileSchema) });
const ProjectsResponseSchema = z.object({ projects: z.array(ProjectSchema) });
const ProjectResponseSchema = z.object({ project: ProjectSchema });
const ProjectGitResponseSchema = z.object({ git: ProjectGitInfoSchema });
const PruneWorktreeResponseSchema = z.object({
  ok: z.literal(true),
  prunedPath: z.string(),
  deletedBranch: z.string().nullable(),
});
const DeleteProjectResponseSchema = z.object({
  ok: z.literal(true),
  deletedTaskCount: z.number().int().nonnegative(),
});
const TasksResponseSchema = z.object({ tasks: z.array(TaskSchema) });
const TaskResponseSchema = z.object({ task: TaskSchema, project: ProjectSchema.optional() });
const TaskDetailResponseSchema = z.object({
  task: TaskSchema,
  nodes: z.array(TaskNodeSchema),
  events: z.array(NormalizedEventSchema),
  diff: DiffSnapshotSchema,
  handoffs: z.array(HandoffBundleSchema).optional(),
  plans: z.array(TaskPlanSchema).optional(),
  crewMembers: z.array(CrewMemberSchema).optional(),
  boardMessages: z.array(TeamMessageSchema).optional(),
});
const SendMessageResponseSchema = z.object({ task: TaskSchema, node: TaskNodeSchema });
const StopResponseSchema = z.object({ ok: z.literal(true), stopped: z.boolean() });
const DiffResponseSchema = z.object({ diff: DiffSnapshotSchema });
const HandoffsResponseSchema = z.object({ handoffs: z.array(HandoffBundleSchema) });
const DeleteResponseSchema = z.object({ ok: z.literal(true) });

export interface HealthResponse {
  ok: true;
  service: string;
  version: string;
  uptimeMs: number;
  timestamp: number;
}

export interface TaskDetailResponse {
  task: Task;
  nodes: TaskNode[];
  events: NormalizedEvent[];
  diff: DiffSnapshot;
  handoffs?: HandoffBundle[];
  plans?: TaskPlan[];
  crewMembers?: CrewMember[];
  boardMessages?: TeamMessage[];
}

export interface SendMessageResponse {
  task: Task;
  node: TaskNode;
}

/** 从非 2xx 响应体中提取服务端 message，绝不把 JSON 解析异常抛给 UI。 */
function extractMessage(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    const record = body as Record<string, unknown>;
    if (typeof record.message === 'string') return record.message;
  }
  return fallback;
}

/** 从非 2xx 响应体中提取错误码，供前端按需区分处理。 */
function extractCode(body: unknown): string {
  if (typeof body === 'object' && body !== null) {
    const record = body as Record<string, unknown>;
    if (typeof record.error === 'string') return record.error;
  }
  return 'unknown_error';
}

async function requestJson<Output, Def extends z.ZodTypeDef, Input>(
  url: string,
  init: RequestInit,
  schema: z.ZodType<Output, Def, Input>,
  context: string,
): Promise<Output> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });

  const text = await response.text();
  let body: unknown;
  if (text.length > 0) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      // 响应体不是 JSON 时保持 undefined，后续仍以 HTTP 状态码给出可读错误。
      body = undefined;
    }
  }

  if (!response.ok) {
    throw new ApiError(response.status, extractCode(body), extractMessage(body, `请求失败 (HTTP ${response.status})`));
  }

  return parseOrThrow(schema, body, context);
}

export function fetchHealth(): Promise<HealthResponse> {
  return requestJson('/api/health', { method: 'GET' }, HealthResponseSchema, 'HealthResponse');
}

export function fetchEngines(): Promise<{ engines: EngineProfile[] }> {
  return requestJson('/api/engines', { method: 'GET' }, EnginesResponseSchema, 'EnginesResponse');
}

export function probeEngines(): Promise<{ engines: EngineProfile[] }> {
  return requestJson('/api/engines/probe', { method: 'POST' }, EnginesResponseSchema, 'EnginesResponse');
}

export function fetchTasks(): Promise<{ tasks: Task[] }> {
  return requestJson('/api/tasks', { method: 'GET' }, TasksResponseSchema, 'TasksResponse');
}

export async function createTask(req: CreateTaskRequest): Promise<{ task: Task; project?: Project }> {
  const parsed = CreateTaskRequestSchema.parse(req);
  return requestJson('/api/tasks', { method: 'POST', body: JSON.stringify(parsed) }, TaskResponseSchema, 'CreateTaskResponse');
}

export function fetchProjects(): Promise<{ projects: Project[] }> {
  return requestJson('/api/projects', { method: 'GET' }, ProjectsResponseSchema, 'ProjectsResponse');
}

export function createProject(req: CreateProjectRequest): Promise<{ project: Project }> {
  const parsed = CreateProjectRequestSchema.parse(req);
  return requestJson('/api/projects', { method: 'POST', body: JSON.stringify(parsed) }, ProjectResponseSchema, 'CreateProjectResponse');
}

export function updateProject(projectId: string, req: UpdateProjectRequest): Promise<{ project: Project }> {
  const parsed = UpdateProjectRequestSchema.parse(req);
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}`,
    { method: 'PATCH', body: JSON.stringify(parsed) },
    ProjectResponseSchema,
    'UpdateProjectResponse',
  );
}

export function deleteProject(
  projectId: string,
  cleanupWorktrees = true,
): Promise<{ ok: true; deletedTaskCount: number }> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}?cleanupWorktrees=${cleanupWorktrees ? 'true' : 'false'}`,
    { method: 'DELETE' },
    DeleteProjectResponseSchema,
    'DeleteProjectResponse',
  );
}

export function fetchProjectGitInfo(projectId: string): Promise<{ git: ProjectGitInfo }> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/git`,
    { method: 'GET' },
    ProjectGitResponseSchema,
    'ProjectGitResponse',
  );
}

export function pruneProjectWorktree(
  projectId: string,
  req: PruneWorktreeRequest,
): Promise<{ ok: true; prunedPath: string; deletedBranch: string | null }> {
  const parsed = PruneWorktreeRequestSchema.parse(req);
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/worktrees/prune`,
    { method: 'POST', body: JSON.stringify(parsed) },
    PruneWorktreeResponseSchema,
    'PruneWorktreeResponse',
  );
}

export function fetchTaskDetail(taskId: string): Promise<TaskDetailResponse> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    { method: 'GET' },
    TaskDetailResponseSchema,
    'TaskDetailResponse',
  );
}

export function updateTaskMode(
  taskId: string,
  mode: OrchestrationMode,
  teamSubMode?: TeamSubMode,
): Promise<{ task: Task }> {
  const parsed = UpdateModeRequestSchema.parse({
    orchestrationMode: OrchestrationModeSchema.parse(mode),
    ...(teamSubMode === undefined ? {} : { teamSubMode: TeamSubModeSchema.parse(teamSubMode) }),
  });
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/mode`,
    { method: 'PATCH', body: JSON.stringify(parsed) },
    TaskResponseSchema,
    'UpdateModeResponse',
  );
}

/** 更新任务级多 Agent 编队配置 / 审批策略（PATCH /api/tasks/:id/config）。 */
export function updateTaskConfig(taskId: string, req: UpdateTaskConfigRequest): Promise<{ task: Task }> {
  const parsed = UpdateTaskConfigRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/config`,
    { method: 'PATCH', body: JSON.stringify(parsed) },
    TaskResponseSchema,
    'UpdateTaskConfigResponse',
  );
}

/** 审批 / 打回 Boss 执行方案（POST /api/tasks/:id/plan/approve）。 */
export function approveTaskPlan(
  taskId: string,
  req: ApprovePlanRequest,
): Promise<{ task: Task; node?: TaskNode }> {
  const parsed = ApprovePlanRequestSchema.parse(req);
  // 审批成功可能返回 202 与（改派触发的新）节点；用局部 Schema 校验 node 可选字段。
  const responseSchema = z.object({
    task: TaskSchema,
    node: TaskNodeSchema.optional(),
  });
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/plan/approve`,
    { method: 'POST', body: JSON.stringify(parsed) },
    responseSchema,
    'ApprovePlanResponse',
  );
}

export async function sendTaskMessage(taskId: string, req: SendMessageRequest): Promise<SendMessageResponse> {
  const parsed = SendMessageRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/messages`,
    { method: 'POST', body: JSON.stringify(parsed) },
    SendMessageResponseSchema,
    'SendMessageResponse',
  );
}

export function stopTask(taskId: string): Promise<{ ok: true; stopped: boolean }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/stop`,
    { method: 'POST' },
    StopResponseSchema,
    'StopTaskResponse',
  );
}

export function fetchTaskDiff(taskId: string): Promise<{ diff: DiffSnapshot }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/diff`,
    { method: 'GET' },
    DiffResponseSchema,
    'DiffResponse',
  );
}

export function deleteTask(taskId: string): Promise<{ ok: true }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    { method: 'DELETE' },
    DeleteResponseSchema,
    'DeleteTaskResponse',
  );
}

/** 唤起本机原生文件选择器并返回所选目录绝对路径。 */
export function pickDirectory(): Promise<PickDirectoryResponse> {
  return requestJson(
    '/api/system/pick-directory',
    { method: 'POST' },
    PickDirectoryResponseSchema,
    'PickDirectoryResponse',
  );
}

/** 查询任务历次跨引擎 Handoff 审计记录。 */
export function fetchTaskHandoffs(taskId: string): Promise<{ handoffs: HandoffBundle[] }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/handoffs`,
    { method: 'GET' },
    HandoffsResponseSchema,
    'HandoffsResponse',
  );
}

/** 导出 Handoff 快照或在同 Worktree 切换新引擎接管。 */
export function handoffTaskNode(
  taskId: string,
  nodeId: string,
  req: HandoffNodeRequest,
): Promise<HandoffNodeResponse> {
  const parsed = HandoffNodeRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/nodes/${encodeURIComponent(nodeId)}/handoff`,
    { method: 'POST', body: JSON.stringify(parsed) },
    HandoffNodeResponseSchema,
    'HandoffNodeResponse',
  );
}

/** 触发生成离线单文件 HTML 验收报告。 */
export function generateTaskReport(
  taskId: string,
  req: Partial<GenerateReportRequest> = {},
): Promise<GenerateReportResponse> {
  const parsed = GenerateReportRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/report`,
    { method: 'POST', body: JSON.stringify(parsed) },
    GenerateReportResponseSchema,
    'GenerateReportResponse',
  );
}

/** 拼装离线 HTML 验收报告直连 URL（供 iframe 预览或浏览器下载）。 */
export function getTaskReportUrl(
  taskId: string,
  options: { download?: boolean; refresh?: boolean; nonce?: number } = {},
): string {
  const params = new URLSearchParams();
  if (options.download === true) params.set('download', '1');
  if (options.refresh === true) params.set('refresh', '1');
  if (options.nonce !== undefined) params.set('v', String(options.nonce));
  const query = params.toString();
  return `/api/tasks/${encodeURIComponent(taskId)}/report${query.length > 0 ? `?${query}` : ''}`;
}

/** 执行人工确认的代码落地动作（绝不自动 commit / push）。 */
export function landTask(taskId: string, req: LandTaskRequest): Promise<LandTaskResponse> {
  const parsed = LandTaskRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/land`,
    { method: 'POST', body: JSON.stringify(parsed) },
    LandTaskResponseSchema,
    'LandTaskResponse',
  );
}

const ExternalAppsEnvelopeSchema = z.object({
  apps: z.array(ExternalAppInfoSchema),
});

/** 探测宿主机已安装的可直达编辑器 / 终端 / 文件管理器。 */
export function fetchExternalApps(): Promise<{ apps: ExternalAppInfo[] }> {
  return requestJson(
    '/api/system/external-apps',
    { method: 'GET' },
    ExternalAppsEnvelopeSchema,
    'ExternalAppsResponse',
  );
}

/** 在本机外部应用中安全打开指定目录。 */
export function openExternalPath(req: OpenExternalRequest): Promise<OpenExternalResponse> {
  const parsed = OpenExternalRequestSchema.parse(req);
  return requestJson(
    '/api/system/open-external',
    { method: 'POST', body: JSON.stringify(parsed) },
    OpenExternalResponseSchema,
    'OpenExternalResponse',
  );
}

/** 列出当前会话下全部版本化 PLAN.md 文档。 */
export function fetchTaskPlans(taskId: string): Promise<{ plans: TaskPlan[] }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/plans`,
    { method: 'GET' },
    TaskPlansResponseSchema,
    'TaskPlansResponse',
  );
}

/** 在当前会话下新建一版 PLAN.md 文档。 */
export function createTaskPlan(
  taskId: string,
  req: CreateTaskPlanRequest,
): Promise<{ plan: TaskPlan }> {
  const parsed = CreateTaskPlanRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/plans`,
    { method: 'POST', body: JSON.stringify(parsed) },
    TaskPlanResponseSchema,
    'TaskPlanResponse',
  );
}

/** 更新或设为激活某一版 PLAN.md 文档。 */
export function updateTaskPlan(
  taskId: string,
  planId: string,
  req: UpdateTaskPlanRequest,
): Promise<{ plan: TaskPlan }> {
  const parsed = UpdateTaskPlanRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/plans/${encodeURIComponent(planId)}`,
    { method: 'PATCH', body: JSON.stringify(parsed) },
    TaskPlanResponseSchema,
    'TaskPlanResponse',
  );
}

/** 将群聊共创的 PLAN.md 一键转入工作流模式审批与 DAG 执行。 */
export function dispatchPlanToWorkflow(
  taskId: string,
  planId: string,
  req: DispatchPlanToWorkflowRequest = {},
): Promise<DispatchPlanToWorkflowResponse> {
  const parsed = DispatchPlanToWorkflowRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/plans/${encodeURIComponent(planId)}/dispatch-workflow`,
    { method: 'POST', body: JSON.stringify(parsed) },
    DispatchPlanToWorkflowResponseSchema,
    'DispatchPlanToWorkflowResponse',
  );
}

/** 获取群聊持久化成员名册。 */
export function fetchCrewMembers(taskId: string): Promise<{ members: CrewMember[] }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/crew`,
    { method: 'GET' },
    CrewMembersResponseSchema,
    'CrewMembersResponse',
  );
}

/** 新增群聊成员。 */
export function createCrewMember(
  taskId: string,
  req: CreateCrewMemberRequest,
): Promise<{ member: CrewMember }> {
  const parsed = CreateCrewMemberRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/crew`,
    { method: 'POST', body: JSON.stringify(parsed) },
    CrewMemberResponseSchema,
    'CrewMemberResponse',
  );
}

/** 更新群聊成员配置。 */
export function updateCrewMember(
  taskId: string,
  memberId: string,
  req: UpdateCrewMemberRequest,
): Promise<{ member: CrewMember }> {
  const parsed = UpdateCrewMemberRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/crew/${encodeURIComponent(memberId)}`,
    { method: 'PATCH', body: JSON.stringify(parsed) },
    CrewMemberResponseSchema,
    'CrewMemberResponse',
  );
}

/** 移除群聊成员。 */
export function deleteCrewMember(taskId: string, memberId: string): Promise<{ ok: true }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/crew/${encodeURIComponent(memberId)}`,
    { method: 'DELETE' },
    DeleteResponseSchema,
    'DeleteCrewMemberResponse',
  );
}

/** 停止正在工作的群聊成员。 */
export function stopCrewMember(
  taskId: string,
  memberId: string,
): Promise<{ ok: true; stopped: boolean }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/crew/${encodeURIComponent(memberId)}/stop`,
    { method: 'POST' },
    StopResponseSchema,
    'StopCrewMemberResponse',
  );
}

/** 获取群聊共享消息板消息。 */
export function fetchBoardMessages(
  taskId: string,
  afterSeq = 0,
): Promise<{ messages: TeamMessage[] }> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/board/messages?afterSeq=${afterSeq}`,
    { method: 'GET' },
    TeamMessagesResponseSchema,
    'TeamMessagesResponse',
  );
}

/** 人类在群聊共享消息板发言并解析 `@mention`。 */
export function postBoardMessage(
  taskId: string,
  req: PostBoardMessageRequest,
): Promise<{ message: TeamMessage }> {
  const parsed = PostBoardMessageRequestSchema.parse(req);
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/board/messages`,
    { method: 'POST', body: JSON.stringify(parsed) },
    TeamMessageResponseSchema,
    'TeamMessageResponse',
  );
}

/** 急停群聊全员并释放阻塞中的 wait-reply 等待。 */
export function pauseAllBoard(taskId: string): Promise<PauseAllBoardResponse> {
  return requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/board/pause-all`,
    { method: 'POST' },
    PauseAllBoardResponseSchema,
    'PauseAllBoardResponse',
  );
}
