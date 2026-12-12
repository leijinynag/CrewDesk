import { z } from 'zod';

/**
 * @crewdesk/shared 协议层
 *
 * 本文件是 Daemon 与 Web 前端之间唯一的类型契约来源：
 * - 所有跨进程（HTTP / SSE / CLI JSON）载荷都必须经过这里的 Zod Schema 校验；
 * - Schema 与 TypeScript 类型一一对应，避免手写 interface 与运行时校验漂移；
 * - 新增协议字段时先改本文件，消费方通过 `z.infer` 自动获得新类型。
 */

// ---------------------------------------------------------------------------
// 引擎与状态枚举
// ---------------------------------------------------------------------------

/** 本地 CLI Agent 适配器类型。 */
export const AdapterTypeSchema = z.enum(['codex', 'pi', 'claude', 'agy', 'custom']);
export type AdapterType = z.infer<typeof AdapterTypeSchema>;

/** 引擎在本机的可用性状态。 */
export const EngineStatusSchema = z.enum(['available', 'unavailable', 'rate_limited', 'unknown']);
export type EngineStatus = z.infer<typeof EngineStatusSchema>;

/**
 * 限流 / 异常信号分类。
 *
 * - `rate_limit`：HTTP 429 / 额度 / 频率 / 资源耗尽等限流信号；
 * - `auth_error`：HTTP 401 / 认证失效 / 登录态过期等信号；
 * - `heartbeat_timeout`：心跳看门狗在长时间无输出时触发的现场冻结信号。
 */
export const QuotaReasonCategorySchema = z.enum(['rate_limit', 'auth_error', 'heartbeat_timeout']);
export type QuotaReasonCategory = z.infer<typeof QuotaReasonCategorySchema>;

/** 任务编排模式：单 Agent 直连（默认）或多 Agent 协同。 */
export const OrchestrationModeSchema = z.enum(['single', 'multi']);
export type OrchestrationMode = z.infer<typeof OrchestrationModeSchema>;

/** 团队模式下的子模式：固定工作流（Planner->DAG->Reviewer）或群聊协同室。 */
export const TeamSubModeSchema = z.enum(['workflow', 'group_chat']);
export type TeamSubMode = z.infer<typeof TeamSubModeSchema>;

/** 任务级状态机。 */
export const TaskStatusSchema = z.enum([
  'idle',
  'planning',
  'awaiting_approval',
  'running',
  'merging',
  'reviewing',
  'paused_quota',
  'awaiting_human',
  'completed',
  'failed',
  'stopped',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/** 节点在多 Agent 编排中的角色。 */
export const NodeRoleSchema = z.enum(['single', 'boss', 'worker', 'reviewer']);
export type NodeRole = z.infer<typeof NodeRoleSchema>;

/** 节点级执行状态。 */
export const NodeStatusSchema = z.enum([
  'pending',
  'working',
  'paused_quota',
  'done',
  'failed',
  'stopped',
]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

// ---------------------------------------------------------------------------
// Boss 结构化规划契约
// ---------------------------------------------------------------------------

/**
 * Boss 规划中的单个子任务（Worker 切片）。
 *
 * `dependsOn` 使用子任务 id 表达 DAG 依赖：空数组表示可与同层其他子任务并行启动。
 */
export const BossPlanSubtaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  assignedRole: z.string().min(1),
  repoAlias: z.string().min(1).optional(),
  planSection: z.string().min(1).optional(),
  brief: z.string().min(1),
  expectedFiles: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  verifyCommands: z.array(z.string().min(1)),
});
export type BossPlanSubtask = z.infer<typeof BossPlanSubtaskSchema>;

/**
 * Boss 结构化规划契约。
 *
 * 为什么必须结构化：
 * - 多 Agent 模式下，Boss 输出的 Plan 会被编排器解析后派发 Worker、绘制 DAG 依赖；
 * - 若依赖自然语言或非标准 JSON，编排会卡在“猜意图”上，无法可靠并行派发；
 * - 因此这里用 Zod 强约束字段与枚举；Boss 输出解析失败时由编排器回喂错误重试。
 */
export const BossPlanSchema = z.object({
  /** Boss 路由意图：direct_reply 表示无需代码改动/拆分直接回答；orchestrate 表示进入多 Agent 编排。 */
  intent: z.enum(['direct_reply', 'orchestrate']).default('orchestrate'),
  /** 当 intent === 'direct_reply' 时填写给用户的直接回复正文。 */
  directReply: z.string().optional(),
  /** 极简代码改动且无需独立审阅时可置 true，跳过 Reviewer（forceOrchestrate 时会被强制忽略）。 */
  skipReview: z.boolean().default(false),
  goalSummary: z.string().min(1),
  complexity: z.enum(['simple', 'medium', 'complex']),
  architectureNotes: z.string(),
  subtasks: z.array(BossPlanSubtaskSchema),
  acceptanceCriteria: z.array(z.string().min(1)),
});
export type BossPlan = z.infer<typeof BossPlanSchema>;

// ---------------------------------------------------------------------------
// 引擎配置
// ---------------------------------------------------------------------------

export const EngineModelOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
});
export type EngineModelOption = z.infer<typeof EngineModelOptionSchema>;

export const EngineProfileSchema = z.object({
  id: z.string().min(1),
  adapterType: AdapterTypeSchema,
  displayName: z.string().min(1),
  binaryPath: z.string().min(1),
  defaultModel: z.string().min(1),
  extraArgs: z.array(z.string()),
  status: EngineStatusSchema,
  version: z.string().optional(),
  avatarKey: z.string().min(1),
  /** 本机探测到的可用模型列表（默认可选，兼容旧数据与测试夹具）。 */
  models: z.array(EngineModelOptionSchema).optional(),
});
export type EngineProfile = z.infer<typeof EngineProfileSchema>;

// ---------------------------------------------------------------------------
// 多 Agent 编排配置
// ---------------------------------------------------------------------------

/**
 * 多 Agent 编排配置。
 *
 * 为什么 Reviewer 与 Worker 都要求显式 engineId：
 * - 多 Agent 模式下 Boss 派活、Worker 执行、Reviewer 验收必须落到确定引擎，
 *   否则编排器无法路由到具体适配器；
 * - `maxReviewRounds` 限制在 1..5，防止 Review 修改意见来回打转导致无限循环。
 */
export const MultiAgentConfigSchema = z.object({
  bossEngineId: z.string().min(1),
  bossModel: z.string().nullable().default(null),
  workerEngineIds: z.array(z.string().min(1)).min(1),
  reviewerEngineId: z.string().min(1),
  reviewerModel: z.string().nullable().default(null),
  maxReviewRounds: z.number().int().min(1).max(5).default(2),
  /** 群聊模式下 Agent 间自动 @ 协作最大跳数上限（未配置时默认 6 跳，防无限互聊）。 */
  maxAutoHops: z.number().int().min(1).max(20).optional(),
  /** 可选自动备选链：限流时按顺序尝试切换到链中下一个健康引擎。 */
  fallbackChain: z.array(z.string().min(1)).optional(),
});
export type MultiAgentConfig = z.infer<typeof MultiAgentConfigSchema>;

// ---------------------------------------------------------------------------
// Reviewer 验收结果
// ---------------------------------------------------------------------------

/**
 * Reviewer 验收结果。
 *
 * `score` 限定在 0..10，避免上游模型输出越界分数导致前端评分条渲染异常。
 *
 * 为什么该 Schema 必须定义在 `TaskSchema` 之前：
 * - `TaskSchema` 会引用 `ReviewResultSchema.nullable()`，Zod 在模块初始化时解析引用；
 * - 若声明顺序颠倒，运行时初始化顺序会抛 “Cannot access before initialization”。
 */
export const ReviewIssueSchema = z.object({
  path: z.string().min(1),
  severity: z.enum(['info', 'warning', 'error']),
  message: z.string().min(1),
});
export type ReviewIssue = z.infer<typeof ReviewIssueSchema>;

export const ReviewResultSchema = z.object({
  verdict: z.enum(['PASS', 'CHANGES_REQUESTED']),
  score: z.number().min(0).max(10),
  summary: z.string(),
  issues: z.array(ReviewIssueSchema),
});
export type ReviewResult = z.infer<typeof ReviewResultSchema>;

// ---------------------------------------------------------------------------
// 任务与节点
// ---------------------------------------------------------------------------

/**
 * 并行任务主表模型。
 *
 * 关键不变量：
 * - `orchestrationMode` 默认 `'single'`：单 Agent 直连是最小可用模式；
 * - `isGitRepo` 由 Daemon 在创建任务时通过 `git rev-parse --is-inside-work-tree` 自动探测，
 *   前端不允许猜测该值；仅当它为 true 时 `worktreePath` / `branchName` 才可能被填充；
 * - `plan` 仅在多 Agent 模式下由 Boss 产出，单 Agent 模式下保持 null；
 * - 所有时间戳统一使用 Unix epoch 毫秒（非负整数），避免时区与浮点误差。
 */
export const TaskSchema = z.object({
  id: z.string().min(1),
  /** 所属项目 ID；兼容早期未关联项目的数据与单测夹具。 */
  projectId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  targetDir: z.string().min(1),
  isGitRepo: z.boolean(),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  orchestrationMode: OrchestrationModeSchema,
  autoApprovePlan: z.boolean(),
  defaultEngineId: z.string().min(1),
  defaultModel: z.string().nullable(),
  status: TaskStatusSchema,
  plan: BossPlanSchema.nullable(),
  // 多 Agent 编排配置与 Reviewer 验收结果在单 Agent 模式下保持 null；
  // `.nullable().default(null)` 同时兼容旧协议输入省略字段的场景。
  multiAgentConfig: MultiAgentConfigSchema.nullable().default(null),
  reviewResult: ReviewResultSchema.nullable().default(null),
  reportPath: z.string().nullable(),
  /** 任务级可选自动备选链：多 Agent 模式下优先取 multiAgentConfig.fallbackChain。 */
  fallbackChain: z.array(z.string().min(1)).optional(),
  /** 团队子模式（兼容历史夹具保持可选，持久化默认 'workflow'）。 */
  teamSubMode: TeamSubModeSchema.optional(),
  /** 当前激活的多版本 PLAN.md ID。 */
  activePlanId: z.string().min(1).nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type Task = z.infer<typeof TaskSchema>;

/**
 * 任务节点（Boss / Worker / Reviewer / 单 Agent 执行单元）。
 *
 * `startedAt` / `endedAt` 为 null 表示尚未开始或尚未结束。
 */
export const TaskNodeSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  role: NodeRoleSchema,
  title: z.string().min(1),
  engineId: z.string().min(1),
  model: z.string().nullable(),
  sessionId: z.string().nullable(),
  worktreePath: z.string().nullable(),
  status: NodeStatusSchema,
  dependsOn: z.array(z.string().min(1)),
  brief: z.string(),
  round: z.number().int().nonnegative(),
  bubble: z.string(),
  startedAt: z.number().int().nonnegative().nullable(),
  endedAt: z.number().int().nonnegative().nullable(),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

// ---------------------------------------------------------------------------
// 归一化事件
// ---------------------------------------------------------------------------

export const NormalizedEventTypeSchema = z.enum([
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
  'node.handoff',
  'diff.updated',
  'user.message',
  // 多 Agent 编排事件：规划就绪/审批、合并与验收等跨节点状态流转。
  'task.status_changed',
  'plan.ready',
  'plan.approved',
  'plan.rejected',
  'merge.started',
  'merge.conflict',
  'merge.completed',
  'review.completed',
  'report.ready',
  'task.landed',
  // 群聊模式事件：共享消息板气泡与持久化成员状态变更。
  'board.message',
  'crew.updated',
]);
export type NormalizedEventType = z.infer<typeof NormalizedEventTypeSchema>;

/**
 * 归一化事件模型。
 *
 * 为什么 `seq` 必须是任务级单调递增的整数？
 * - 前端通过 SSE 订阅实时事件，断线后用 `afterSeq=N` 重连补拉；
 * - Daemon 依赖 `seq` 的顺序做“不重推、不丢事件”的幂等游标；
 * - 因此 `seq` 必须为非负整数，且其任务级单调递增由事件写入端保证（这里校验非负整数）。
 */
export const NormalizedEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  taskId: z.string().min(1),
  nodeId: z.string().min(1),
  agentId: z.string().min(1),
  type: NormalizedEventTypeSchema,
  timestamp: z.number().int().nonnegative(),
  summary: z.string(),
  payload: z.record(z.unknown()).optional(),
});
export type NormalizedEvent = z.infer<typeof NormalizedEventSchema>;

// ---------------------------------------------------------------------------
// 限流 Handoff 快照
// ---------------------------------------------------------------------------

export const HandoffBundleSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  nodeId: z.string().min(1),
  fromEngineId: z.string().min(1),
  toEngineId: z.string().nullable(),
  reason: z.string().min(1),
  worktreePath: z.string().min(1),
  snapshotMarkdown: z.string(),
  createdAt: z.number().int().nonnegative(),
});
export type HandoffBundle = z.infer<typeof HandoffBundleSchema>;

/**
 * 节点 Handoff 请求。
 *
 * 不变量：`takeover` 模式必须显式给出 `toEngineId`，否则无法路由到具体适配器；
 * `snapshot_only` 模式只导出快照，不切换引擎。
 */
export const HandoffNodeRequestSchema = z
  .object({
    mode: z.enum(['snapshot_only', 'takeover']).default('takeover'),
    toEngineId: z.string().min(1).optional(),
    toModel: z.string().nullable().optional(),
    reason: z.string().min(1).optional(),
    additionalInstruction: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.mode === 'takeover' && (value.toEngineId === undefined || value.toEngineId.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['toEngineId'],
        message: 'takeover 模式必须指定目标引擎 toEngineId',
      });
    }
  });
export type HandoffNodeRequest = z.infer<typeof HandoffNodeRequestSchema>;

/** 节点 Handoff 响应：snapshot_only 仅含 handoff/task；takeover 额外含接替节点。 */
export const HandoffNodeResponseSchema = z.object({
  handoff: HandoffBundleSchema,
  task: TaskSchema,
  newNode: TaskNodeSchema.optional(),
});
export type HandoffNodeResponse = z.infer<typeof HandoffNodeResponseSchema>;

// ---------------------------------------------------------------------------
// 实时 Diff 快照
// ---------------------------------------------------------------------------

export const DiffFileStatusSchema = z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']);
export type DiffFileStatus = z.infer<typeof DiffFileStatusSchema>;

export const DiffFileSchema = z.object({
  path: z.string().min(1),
  status: DiffFileStatusSchema,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  unifiedDiff: z.string(),
});
export type DiffFile = z.infer<typeof DiffFileSchema>;

export const DiffSnapshotSchema = z.object({
  taskId: z.string().min(1),
  isGitRepo: z.boolean(),
  generatedAt: z.number().int().nonnegative(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  files: z.array(DiffFileSchema),
  workspaceFiles: z.array(z.string().min(1)).optional(),
});
export type DiffSnapshot = z.infer<typeof DiffSnapshotSchema>;

// ---------------------------------------------------------------------------
// 项目文件夹与 Worktree 初始化钩子
// ---------------------------------------------------------------------------

/**
 * 项目级 Worktree 初始化钩子配置（可来自 `.crewdesk.yaml` 或本机 UI 配置）。
 *
 * - `copyFiles`: 从主仓库拷贝相对路径文件到新 Worktree（如 `.env.local`）；
 * - `symlinkDirs`: 额外需要软链复用的顶层目录（如 `.next/cache`）；
 * - `setupCommands`: 在新建 Worktree 中按序执行的初始化命令；
 * - `env`: 注入初始化命令与 Agent 进程的环境变量键值。
 */
export const WorktreeHooksConfigSchema = z.object({
  copyFiles: z.array(z.string().min(1)).default([]),
  symlinkDirs: z.array(z.string().min(1)).default([]),
  setupCommands: z.array(z.string().min(1)).default([]),
  env: z.record(z.string().min(1), z.string()).default({}),
});
export type WorktreeHooksConfig = z.infer<typeof WorktreeHooksConfigSchema>;

/** 项目关联的可选次仓库定义（用于跨前后端等多仓库协同）。 */
export const SecondaryRepoSchema = z.object({
  id: z.string().min(1),
  alias: z.string().min(1),
  rootPath: z.string().min(1),
  isGitRepo: z.boolean(),
});
export type SecondaryRepo = z.infer<typeof SecondaryRepoSchema>;

/** 单仓库单 Worker 时的工作区策略：direct（直改原仓库联调）或 worktree（每会话独立 Worktree）。 */
export const WorktreeIsolationModeSchema = z.enum(['direct', 'worktree']);
export type WorktreeIsolationMode = z.infer<typeof WorktreeIsolationModeSchema>;

/** 项目级可复用团队角色模板（阶段 2 群聊名册与工作流路由共同消费）。 */
export const CrewRoleTemplateSchema = z.object({
  id: z.string().min(1),
  handle: z.string().regex(/^[a-zA-Z0-9_-]{2,24}$/),
  displayName: z.string().min(1),
  engineId: z.string().min(1),
  model: z.string().nullable().default(null),
  repoAlias: z.string().min(1).default('primary'),
  writable: z.boolean().default(true),
  systemPrompt: z.string().default(''),
  skillPaths: z.array(z.string().min(1)).default([]),
});
export type CrewRoleTemplate = z.infer<typeof CrewRoleTemplateSchema>;

/** 左侧边栏一级项目文件夹模型（一对多聚合同一仓库/目录的多个会话任务）。 */
export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  isGitRepo: z.boolean(),
  pinned: z.boolean().default(false),
  worktreeHooks: WorktreeHooksConfigSchema.nullable().default(null),
  /** 可选多仓库次目录列表（主仓库由 rootPath 表达）。 */
  secondaryRepos: z.array(SecondaryRepoSchema).optional(),
  /** 会话默认工作区隔离模式（仅单仓库并发 >= 2 时永远强制拉子 Worktree）。 */
  worktreeIsolationMode: WorktreeIsolationModeSchema.optional(),
  /** 项目级预设团队角色模板列表。 */
  roleTemplates: z.array(CrewRoleTemplateSchema).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const CreateProjectRequestSchema = z.object({
  rootPath: z.string().min(1),
  name: z.string().min(1).optional(),
  secondaryRepos: z.array(SecondaryRepoSchema).optional(),
  worktreeIsolationMode: WorktreeIsolationModeSchema.optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const UpdateProjectRequestSchema = z.object({
  name: z.string().min(1).optional(),
  pinned: z.boolean().optional(),
  worktreeHooks: WorktreeHooksConfigSchema.nullable().optional(),
  secondaryRepos: z.array(SecondaryRepoSchema).optional(),
  worktreeIsolationMode: WorktreeIsolationModeSchema.optional(),
  roleTemplates: z.array(CrewRoleTemplateSchema).optional(),
});
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;

// ---------------------------------------------------------------------------
// 会话级多版本工程 PLAN.md 与调度清单
// ---------------------------------------------------------------------------

export const TaskPlanStatusSchema = z.enum([
  'draft',
  'approved',
  'executing',
  'completed',
  'superseded',
]);
export type TaskPlanStatus = z.infer<typeof TaskPlanStatusSchema>;

export const PlanDispatchSubtaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  ownerHandle: z.string().min(1),
  repoAlias: z.string().min(1).default('primary'),
  planSection: z.string().min(1),
  brief: z.string().min(1),
  expectedFiles: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  verifyCommands: z.array(z.string().min(1)),
});
export type PlanDispatchSubtask = z.infer<typeof PlanDispatchSubtaskSchema>;

export const TaskPlanManifestSchema = z.object({
  complexity: z.enum(['simple', 'medium', 'complex']),
  skipReview: z.boolean().default(false),
  subtasks: z.array(PlanDispatchSubtaskSchema),
  acceptanceCriteria: z.array(z.string().min(1)),
});
export type TaskPlanManifest = z.infer<typeof TaskPlanManifestSchema>;

/** 持久化在 SQLite + `.crewdesk/plans/<taskId>/plan-NN.md` 的工程级方案。 */
export const TaskPlanSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  seq: z.number().int().positive(),
  title: z.string().min(1),
  markdownPath: z.string().min(1),
  markdownContent: z.string(),
  manifest: TaskPlanManifestSchema.nullable().default(null),
  status: TaskPlanStatusSchema,
  createdByHandle: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type TaskPlan = z.infer<typeof TaskPlanSchema>;

export const CreateTaskPlanRequestSchema = z.object({
  title: z.string().min(1),
  markdownContent: z.string().min(1),
  manifest: TaskPlanManifestSchema.nullable().optional(),
  createdByHandle: z.string().min(1).optional(),
  setActive: z.boolean().optional(),
});
export type CreateTaskPlanRequest = z.infer<typeof CreateTaskPlanRequestSchema>;

export const UpdateTaskPlanRequestSchema = z.object({
  title: z.string().min(1).optional(),
  markdownContent: z.string().min(1).optional(),
  manifest: TaskPlanManifestSchema.nullable().optional(),
  status: TaskPlanStatusSchema.optional(),
  setActive: z.boolean().optional(),
});
export type UpdateTaskPlanRequest = z.infer<typeof UpdateTaskPlanRequestSchema>;

export const TaskPlanResponseSchema = z.object({
  plan: TaskPlanSchema,
});
export type TaskPlanResponse = z.infer<typeof TaskPlanResponseSchema>;

export const TaskPlansResponseSchema = z.object({
  plans: z.array(TaskPlanSchema),
});
export type TaskPlansResponse = z.infer<typeof TaskPlansResponseSchema>;

// ---------------------------------------------------------------------------
// 群聊模式：持久化成员名册与共享消息板（Crew Room）
// ---------------------------------------------------------------------------

export const CrewMemberStatusSchema = z.enum(['waiting', 'working', 'paused_quota', 'stopped']);
export type CrewMemberStatus = z.infer<typeof CrewMemberStatusSchema>;

export const CrewMemberSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  handle: z.string().regex(/^[a-zA-Z0-9_-]{2,24}$/),
  displayName: z.string().min(1),
  engineId: z.string().min(1),
  model: z.string().nullable().default(null),
  repoAlias: z.string().min(1).default('primary'),
  writable: z.boolean().default(true),
  systemPrompt: z.string().default(''),
  skillPaths: z.array(z.string().min(1)).default([]),
  sessionId: z.string().nullable().default(null),
  lastReadMsgSeq: z.number().int().nonnegative().default(0),
  status: CrewMemberStatusSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type CrewMember = z.infer<typeof CrewMemberSchema>;

export const CreateCrewMemberRequestSchema = z.object({
  handle: z.string().regex(/^[a-zA-Z0-9_-]{2,24}$/),
  displayName: z.string().min(1),
  engineId: z.string().min(1),
  model: z.string().nullable().optional(),
  repoAlias: z.string().min(1).optional(),
  writable: z.boolean().optional(),
  systemPrompt: z.string().optional(),
  skillPaths: z.array(z.string().min(1)).optional(),
});
export type CreateCrewMemberRequest = z.infer<typeof CreateCrewMemberRequestSchema>;

export const UpdateCrewMemberRequestSchema = z.object({
  handle: z.string().regex(/^[a-zA-Z0-9_-]{2,24}$/).optional(),
  displayName: z.string().min(1).optional(),
  engineId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  repoAlias: z.string().min(1).optional(),
  writable: z.boolean().optional(),
  systemPrompt: z.string().optional(),
  skillPaths: z.array(z.string().min(1)).optional(),
});
export type UpdateCrewMemberRequest = z.infer<typeof UpdateCrewMemberRequestSchema>;

export const CrewMembersResponseSchema = z.object({
  members: z.array(CrewMemberSchema),
});
export type CrewMembersResponse = z.infer<typeof CrewMembersResponseSchema>;

export const CrewMemberResponseSchema = z.object({
  member: CrewMemberSchema,
});
export type CrewMemberResponse = z.infer<typeof CrewMemberResponseSchema>;

export const TeamMessageSenderTypeSchema = z.enum(['human', 'member', 'system']);
export type TeamMessageSenderType = z.infer<typeof TeamMessageSenderTypeSchema>;

export const TeamMessageSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  seq: z.number().int().positive(),
  senderType: TeamMessageSenderTypeSchema,
  senderHandle: z.string().min(1),
  content: z.string().min(1),
  mentions: z.array(z.string().min(1)).default([]),
  planId: z.string().min(1).nullable().default(null),
  hopCount: z.number().int().nonnegative().default(0),
  createdAt: z.number().int().nonnegative(),
});
export type TeamMessage = z.infer<typeof TeamMessageSchema>;

export const PostBoardMessageRequestSchema = z.object({
  content: z.string().min(1),
  planId: z.string().min(1).nullable().optional(),
  senderHandle: z.string().min(1).optional(),
});
export type PostBoardMessageRequest = z.infer<typeof PostBoardMessageRequestSchema>;

export const TeamMessagesResponseSchema = z.object({
  messages: z.array(TeamMessageSchema),
});
export type TeamMessagesResponse = z.infer<typeof TeamMessagesResponseSchema>;

export const TeamMessageResponseSchema = z.object({
  message: TeamMessageSchema,
});
export type TeamMessageResponse = z.infer<typeof TeamMessageResponseSchema>;

export const DispatchPlanToWorkflowRequestSchema = z.object({
  autoApprove: z.boolean().optional(),
});
export type DispatchPlanToWorkflowRequest = z.infer<typeof DispatchPlanToWorkflowRequestSchema>;

export const DispatchPlanToWorkflowResponseSchema = z.object({
  task: TaskSchema,
  plan: TaskPlanSchema,
});
export type DispatchPlanToWorkflowResponse = z.infer<typeof DispatchPlanToWorkflowResponseSchema>;

// ---------------------------------------------------------------------------
// 阶段 3：执行期 crewdesk-say 本地网关与防死锁护栏
// ---------------------------------------------------------------------------

export const AgentSayRequestSchema = z.object({
  senderHandle: z.string().min(1),
  content: z.string().min(1),
  targetHandles: z.array(z.string().min(1)).optional(),
  expectReply: z.boolean().default(false),
  planId: z.string().min(1).nullable().optional(),
});
export type AgentSayRequest = z.infer<typeof AgentSayRequestSchema>;

export const AgentSayResponseSchema = z.object({
  message: TeamMessageSchema,
  wokenHandles: z.array(z.string().min(1)),
  hopLimitReached: z.boolean(),
});
export type AgentSayResponse = z.infer<typeof AgentSayResponseSchema>;

export const WaitBoardReplyResponseSchema = z.object({
  replied: z.boolean(),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  messages: z.array(TeamMessageSchema),
});
export type WaitBoardReplyResponse = z.infer<typeof WaitBoardReplyResponseSchema>;

export const PauseAllBoardResponseSchema = z.object({
  ok: z.literal(true),
  stoppedCount: z.number().int().nonnegative(),
  releasedWaiters: z.number().int().nonnegative(),
});
export type PauseAllBoardResponse = z.infer<typeof PauseAllBoardResponseSchema>;

export const ProjectGitRemoteSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
});
export type ProjectGitRemote = z.infer<typeof ProjectGitRemoteSchema>;

export const ProjectGitBranchSchema = z.object({
  name: z.string().min(1),
  current: z.boolean(),
  isCrewBranch: z.boolean(),
  linkedTaskId: z.string().nullable(),
  linkedTaskTitle: z.string().nullable(),
});
export type ProjectGitBranch = z.infer<typeof ProjectGitBranchSchema>;

export const ProjectGitWorktreeSchema = z.object({
  path: z.string().min(1),
  branch: z.string().nullable(),
  headSha: z.string(),
  isMain: z.boolean(),
  isCrewWorktree: z.boolean(),
  linkedTaskId: z.string().nullable(),
  linkedTaskTitle: z.string().nullable(),
  canPrune: z.boolean(),
});
export type ProjectGitWorktree = z.infer<typeof ProjectGitWorktreeSchema>;

export const ProjectGitInfoSchema = z.object({
  projectId: z.string().min(1),
  isGitRepo: z.boolean(),
  currentBranch: z.string().nullable(),
  dirtyCount: z.number().int().nonnegative(),
  remotes: z.array(ProjectGitRemoteSchema),
  branches: z.array(ProjectGitBranchSchema),
  worktrees: z.array(ProjectGitWorktreeSchema),
  yamlHooksDetected: z.boolean(),
  yamlHooksPath: z.string().nullable(),
  effectiveHooks: WorktreeHooksConfigSchema,
  hookWarnings: z.array(z.string()),
});
export type ProjectGitInfo = z.infer<typeof ProjectGitInfoSchema>;

export const PruneWorktreeRequestSchema = z.object({
  worktreePath: z.string().min(1),
  deleteBranch: z.boolean().default(true),
});
export type PruneWorktreeRequest = z.infer<typeof PruneWorktreeRequestSchema>;

// ---------------------------------------------------------------------------
// REST API 请求契约
// ---------------------------------------------------------------------------

export const CreateTaskRequestSchema = z
  .object({
    title: z.string().min(1),
    projectId: z.string().min(1).optional(),
    targetDir: z.string().min(1).optional(),
    engineId: z.string().min(1),
    model: z.string().optional(),
    orchestrationMode: OrchestrationModeSchema.default('single'),
    autoApprovePlan: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.projectId === undefined && data.targetDir === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetDir'],
        message: 'projectId 与 targetDir 必须至少提供一项',
      });
    }
  });
export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

export const SendMessageRequestSchema = z.object({
  content: z.string().min(1),
  engineId: z.string().optional(),
  model: z.string().optional(),
  /** 团队模式下置 true 时，强制 Boss 走完整 Plan -> Worker -> Reviewer 编排流程。 */
  forceOrchestrate: z.boolean().default(false),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const UpdateModeRequestSchema = z.object({
  orchestrationMode: OrchestrationModeSchema,
  teamSubMode: TeamSubModeSchema.optional(),
});
export type UpdateModeRequest = z.infer<typeof UpdateModeRequestSchema>;

/** 更新任务级标题 / 默认引擎 / 多 Agent 配置 / 审批策略。字段可只传其一，便于前端局部更新。 */
export const UpdateTaskConfigRequestSchema = z.object({
  title: z.string().min(1).optional(),
  defaultEngineId: z.string().min(1).optional(),
  defaultModel: z.string().nullable().optional(),
  multiAgentConfig: MultiAgentConfigSchema.optional(),
  autoApprovePlan: z.boolean().optional(),
  fallbackChain: z.array(z.string().min(1)).optional(),
});
export type UpdateTaskConfigRequest = z.infer<typeof UpdateTaskConfigRequestSchema>;

/** Boss 规划审批时可覆盖的子任务引擎 / 模型指派。 */
export const SubtaskAssignmentSchema = z.object({
  engineId: z.string().min(1),
  model: z.string().nullable().optional(),
});
export type SubtaskAssignment = z.infer<typeof SubtaskAssignmentSchema>;

/**
 * Boss 规划审批请求。
 *
 * `subtaskAssignments` 的 key 对应 `BossPlanSubtask.id`，用于审批时按子任务指定 Worker 引擎。
 */
export const ApprovePlanRequestSchema = z.object({
  action: z.enum(['approve', 'revise']),
  feedback: z.string().optional(),
  subtaskAssignments: z.record(z.string().min(1), SubtaskAssignmentSchema).optional(),
  autoApprovePlan: z.boolean().optional(),
});
export type ApprovePlanRequest = z.infer<typeof ApprovePlanRequestSchema>;

/** 调用系统原生文件夹选择器后的响应载荷。 */
export const PickDirectoryResponseSchema = z.object({
  canceled: z.boolean(),
  path: z.string().min(1).nullable(),
});
export type PickDirectoryResponse = z.infer<typeof PickDirectoryResponseSchema>;

// ---------------------------------------------------------------------------
// 外部应用直达 & 全局高信号事件过滤
// ---------------------------------------------------------------------------

/** 受允许的本机外部应用白名单枚举（绝不接受自由 shell 命令或路径注入）。 */
export const ExternalAppIdSchema = z.enum([
  'cursor',
  'devin',
  'vscode',
  'windsurf',
  'zed',
  'antigravity',
  'iterm',
  'terminal',
  'finder',
]);
export type ExternalAppId = z.infer<typeof ExternalAppIdSchema>;

export const ExternalAppKindSchema = z.enum(['editor', 'terminal', 'file_manager']);
export type ExternalAppKind = z.infer<typeof ExternalAppKindSchema>;

export const ExternalAppInfoSchema = z.object({
  id: ExternalAppIdSchema,
  label: z.string().min(1),
  kind: ExternalAppKindSchema,
  available: z.boolean(),
});
export type ExternalAppInfo = z.infer<typeof ExternalAppInfoSchema>;

export const ExternalAppsResponseSchema = z.object({
  apps: z.array(ExternalAppInfoSchema),
});
export type ExternalAppsResponse = z.infer<typeof ExternalAppsResponseSchema>;

export const OpenExternalRequestSchema = z.object({
  path: z.string().min(1),
  appId: ExternalAppIdSchema,
});
export type OpenExternalRequest = z.infer<typeof OpenExternalRequestSchema>;

export const OpenExternalResponseSchema = z.object({
  ok: z.literal(true),
  appId: ExternalAppIdSchema,
  path: z.string().min(1),
});
export type OpenExternalResponse = z.infer<typeof OpenExternalResponseSchema>;

/**
 * 全局 `/api/events` 高信号事件白名单。
 *
 * 为什么过滤掉 `node.text_delta` / `node.thinking` 等高频事件：
 * - 单任务流式打字事件留给 `/api/tasks/:id/events` 按需消费；
 * - 全局流同时服务于前端跨任务状态同步与未来桌面托盘/系统通知，仅传输状态跃迁与关键里程碑，保持低带宽高信噪比。
 */
export const HIGH_SIGNAL_EVENT_TYPES: readonly NormalizedEventType[] = [
  'task.status_changed',
  'plan.ready',
  'node.quota_exceeded',
  'node.completed',
  'node.failed',
  'review.completed',
  'report.ready',
  'task.landed',
  'board.message',
] as const;

// ---------------------------------------------------------------------------
// 离线 HTML 验收报告
// ---------------------------------------------------------------------------

/** 单文件报告中 AI 语义增强产出的结构化模块解读。 */
export const ReportModuleExplanationSchema = z.object({
  module: z.string().min(1),
  summary: z.string().min(1),
  riskLevel: z.enum(['low', 'medium', 'high']).default('low'),
});
export type ReportModuleExplanation = z.infer<typeof ReportModuleExplanationSchema>;

/** 单文件报告中 AI 提炼的模块调用 / 协作边。 */
export const ReportFlowEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  label: z.string().optional(),
});
export type ReportFlowEdge = z.infer<typeof ReportFlowEdgeSchema>;

/** 报告 AI 语义增强结构，未通过校验时自动降级为纯确定性报告。 */
export const ReportAiEnrichmentSchema = z.object({
  executiveSummary: z.string().min(1),
  designDecisions: z.array(z.string().min(1)).default([]),
  moduleExplanations: z.array(ReportModuleExplanationSchema).default([]),
  flowEdges: z.array(ReportFlowEdgeSchema).default([]),
  riskNotes: z.array(z.string().min(1)).default([]),
});
export type ReportAiEnrichment = z.infer<typeof ReportAiEnrichmentSchema>;

/** 手动触发生成报告请求。 */
export const GenerateReportRequestSchema = z.object({
  enhanceWithAi: z.boolean().default(true),
  force: z.boolean().default(true),
});
export type GenerateReportRequest = z.infer<typeof GenerateReportRequestSchema>;

/** 生成报告后的元信息响应。 */
export const GenerateReportResponseSchema = z.object({
  reportPath: z.string().min(1),
  generatedAt: z.number().int().nonnegative(),
  enhancedByAi: z.boolean(),
});
export type GenerateReportResponse = z.infer<typeof GenerateReportResponseSchema>;

// ---------------------------------------------------------------------------
// 安全代码落地（绝不自动 commit / push）
// ---------------------------------------------------------------------------

/** 人工显式确认的代码落地动作枚举。 */
export const LandActionSchema = z.enum(['merge_uncommitted', 'export_patch', 'keep_branch', 'discard']);
export type LandAction = z.infer<typeof LandActionSchema>;

export const LandTaskRequestSchema = z.object({
  action: LandActionSchema,
  /** 若主仓库工作区本身已有未提交改动，默认拒绝应用以防误覆盖；勾选后才允许强制尝试。 */
  allowDirtyTarget: z.boolean().default(false),
});
export type LandTaskRequest = z.infer<typeof LandTaskRequestSchema>;

export const LandTaskResponseSchema = z.object({
  task: TaskSchema,
  action: LandActionSchema,
  summary: z.string().min(1),
  patchPath: z.string().min(1).nullable().default(null),
  patchContent: z.string().nullable().default(null),
  branchName: z.string().min(1).nullable().default(null),
});
export type LandTaskResponse = z.infer<typeof LandTaskResponseSchema>;

// ---------------------------------------------------------------------------
// 安全解析入口
// ---------------------------------------------------------------------------

/** 携带结构化上下文的协议校验错误，用于跨进程边界时给出可读、可检索的失败信息。 */
export class ProtocolValidationError extends Error {
  readonly context: string;
  readonly issues: z.ZodIssue[];

  constructor(context: string, issues: z.ZodIssue[]) {
    const details = issues
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
        return `  - ${path}: ${issue.message}`;
      })
      .join('\n');
    super(`[${context}] 协议校验失败:\n${details}`);
    this.name = 'ProtocolValidationError';
    this.context = context;
    this.issues = issues;
  }
}

/**
 * 安全解析并抛出结构化错误的统一入口。
 *
 * 为什么不用 `schema.parse()` 直接抛原始 ZodError：
 * - 跨进程边界（HTTP / CLI）出错时，需要携带“是哪个协议字段、哪个上下文”失败，
 *   便于日志检索与给前端 / Agent 回喂可读错误；
 * - `context` 由调用方传入（例如 `'CreateTaskRequest'`），错误信息会包含完整字段路径与原因。
 */
export function parseOrThrow<Output, Def extends z.ZodTypeDef, Input>(
  schema: z.ZodType<Output, Def, Input>,
  input: unknown,
  context: string,
): Output {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ProtocolValidationError(context, result.error.issues);
  }
  return result.data;
}
