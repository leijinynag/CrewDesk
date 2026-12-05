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

/** 任务编排模式：单 Agent 直连（默认）或多 Agent 协同。 */
export const OrchestrationModeSchema = z.enum(['single', 'multi']);
export type OrchestrationMode = z.infer<typeof OrchestrationModeSchema>;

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
});
export type EngineProfile = z.infer<typeof EngineProfileSchema>;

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
  reportPath: z.string().nullable(),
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
  'diff.updated',
  'user.message',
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
// Reviewer 验收结果
// ---------------------------------------------------------------------------

export const ReviewIssueSchema = z.object({
  path: z.string().min(1),
  severity: z.enum(['info', 'warning', 'error']),
  message: z.string().min(1),
});
export type ReviewIssue = z.infer<typeof ReviewIssueSchema>;

/**
 * Reviewer 验收结果。
 *
 * `score` 限定在 0..10，避免上游模型输出越界分数导致前端评分条渲染异常。
 */
export const ReviewResultSchema = z.object({
  verdict: z.enum(['PASS', 'CHANGES_REQUESTED']),
  score: z.number().min(0).max(10),
  summary: z.string(),
  issues: z.array(ReviewIssueSchema),
});
export type ReviewResult = z.infer<typeof ReviewResultSchema>;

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
// REST API 请求契约
// ---------------------------------------------------------------------------

export const CreateTaskRequestSchema = z.object({
  title: z.string().min(1),
  targetDir: z.string().min(1),
  engineId: z.string().min(1),
  model: z.string().optional(),
  orchestrationMode: OrchestrationModeSchema.default('single'),
  autoApprovePlan: z.boolean().default(false),
});
export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

export const SendMessageRequestSchema = z.object({
  content: z.string().min(1),
  engineId: z.string().optional(),
  model: z.string().optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const UpdateModeRequestSchema = z.object({
  orchestrationMode: OrchestrationModeSchema,
});
export type UpdateModeRequest = z.infer<typeof UpdateModeRequestSchema>;

/** 调用系统原生文件夹选择器后的响应载荷。 */
export const PickDirectoryResponseSchema = z.object({
  canceled: z.boolean(),
  path: z.string().min(1).nullable(),
});
export type PickDirectoryResponse = z.infer<typeof PickDirectoryResponseSchema>;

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
