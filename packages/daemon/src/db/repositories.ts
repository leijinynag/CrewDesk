import {
  EngineModelOptionSchema,
  EngineProfileSchema,
  EngineStatusSchema,
  HandoffBundleSchema,
  NormalizedEventSchema,
  TaskNodeSchema,
  TaskSchema,
  parseOrThrow,
  type EngineProfile,
  type EngineStatus,
  type HandoffBundle,
  type NormalizedEvent,
  type Task,
  type TaskNode,
} from '@crewdesk/shared';

import type { CrewDatabase } from './database.js';

/**
 * node:sqlite 的读写值类型在 `@types/node` 中未作为具名类型导出，
 * 这里仅做结构对齐，避免在业务层引入 `any`。
 */
type SqlOutputValue = null | number | bigint | string | NodeJS.NonSharedUint8Array;
type SqlInputValue = null | number | bigint | string | NodeJS.ArrayBufferView;

type TaskPatch = Partial<Omit<Task, 'id'>>;
type NodePatch = Partial<Omit<TaskNode, 'id'>>;
type NormalizedEventInput = Omit<NormalizedEvent, 'seq' | 'timestamp'> & { timestamp?: number };

/** 读取 NOT NULL 文本列；缺失或为 NULL 说明 Schema 已被破坏，直接抛出而非静默返回空串。 */
function str(value: SqlOutputValue | undefined): string {
  if (value === null || value === undefined) {
    throw new Error('数据库必填文本列缺失或为 NULL');
  }
  return String(value);
}

function nullableStr(value: SqlOutputValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function num(value: SqlOutputValue | undefined): number {
  if (value === null || value === undefined) {
    throw new Error('数据库必填数字列缺失或为 NULL');
  }
  return Number(value);
}

function nullableNum(value: SqlOutputValue | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function bool(value: SqlOutputValue | undefined): boolean {
  if (value === null || value === undefined) {
    throw new Error('数据库必填布尔列缺失或为 NULL');
  }
  return Number(value) === 1;
}

/** 将数据库中的 JSON 文本反序列化为 unknown，后续必须经协议 Schema 校验后才可使用。 */
function parseJson(value: SqlOutputValue | undefined): unknown {
  if (value === null || value === undefined) return null;
  const parsed: unknown = JSON.parse(String(value));
  return parsed;
}

function mapEngine(row: Record<string, SqlOutputValue>): EngineProfile {
  return parseOrThrow(
    EngineProfileSchema,
    {
      id: str(row.id),
      adapterType: str(row.adapter_type),
      displayName: str(row.display_name),
      binaryPath: str(row.binary_path),
      defaultModel: str(row.default_model),
      extraArgs: parseJson(row.extra_args_json),
      status: str(row.status),
      version: nullableStr(row.version) ?? undefined,
      avatarKey: str(row.avatar_key),
      models:
        row.models_json === null || row.models_json === undefined
          ? undefined
          : parseJson(row.models_json),
    },
    'EngineProfile',
  );
}

function mapTask(row: Record<string, SqlOutputValue>): Task {
  return parseOrThrow(
    TaskSchema,
    {
      id: str(row.id),
      title: str(row.title),
      targetDir: str(row.target_dir),
      isGitRepo: bool(row.is_git_repo),
      worktreePath: nullableStr(row.worktree_path),
      branchName: nullableStr(row.branch_name),
      orchestrationMode: str(row.orchestration_mode),
      autoApprovePlan: bool(row.auto_approve_plan),
      defaultEngineId: str(row.default_engine_id),
      defaultModel: nullableStr(row.default_model),
      status: str(row.status),
      plan: row.plan_json === null || row.plan_json === undefined ? null : parseJson(row.plan_json),
      multiAgentConfig: row.config_json === null || row.config_json === undefined ? null : parseJson(row.config_json),
      reviewResult: row.review_json === null || row.review_json === undefined ? null : parseJson(row.review_json),
      reportPath: nullableStr(row.report_path),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    },
    'Task',
  );
}

function mapNode(row: Record<string, SqlOutputValue>): TaskNode {
  return parseOrThrow(
    TaskNodeSchema,
    {
      id: str(row.id),
      taskId: str(row.task_id),
      role: str(row.role),
      title: str(row.title),
      engineId: str(row.engine_id),
      model: nullableStr(row.model),
      sessionId: nullableStr(row.session_id),
      worktreePath: nullableStr(row.worktree_path),
      status: str(row.status),
      dependsOn: parseJson(row.depends_on_json),
      brief: str(row.brief),
      round: num(row.round),
      bubble: str(row.bubble),
      startedAt: nullableNum(row.started_at),
      endedAt: nullableNum(row.ended_at),
    },
    'TaskNode',
  );
}

function mapEvent(row: Record<string, SqlOutputValue>): NormalizedEvent {
  return parseOrThrow(
    NormalizedEventSchema,
    {
      seq: num(row.seq),
      taskId: str(row.task_id),
      nodeId: str(row.node_id),
      agentId: str(row.agent_id),
      type: str(row.type),
      timestamp: num(row.timestamp),
      summary: str(row.summary),
      payload: row.payload_json === null || row.payload_json === undefined ? undefined : parseJson(row.payload_json),
    },
    'NormalizedEvent',
  );
}

function mapHandoff(row: Record<string, SqlOutputValue>): HandoffBundle {
  return parseOrThrow(
    HandoffBundleSchema,
    {
      id: str(row.id),
      taskId: str(row.task_id),
      nodeId: str(row.node_id),
      fromEngineId: str(row.from_engine_id),
      toEngineId: nullableStr(row.to_engine_id),
      reason: str(row.reason),
      worktreePath: str(row.worktree_path),
      snapshotMarkdown: str(row.snapshot_markdown),
      createdAt: num(row.created_at),
    },
    'HandoffBundle',
  );
}

function taskPatchToAssignments(patch: TaskPatch): { assignments: string[]; params: SqlInputValue[] } {
  const assignments: string[] = [];
  const params: SqlInputValue[] = [];

  if (patch.title !== undefined) {
    assignments.push('title = ?');
    params.push(patch.title);
  }
  if (patch.targetDir !== undefined) {
    assignments.push('target_dir = ?');
    params.push(patch.targetDir);
  }
  if (patch.isGitRepo !== undefined) {
    assignments.push('is_git_repo = ?');
    params.push(patch.isGitRepo ? 1 : 0);
  }
  if (patch.worktreePath !== undefined) {
    assignments.push('worktree_path = ?');
    params.push(patch.worktreePath);
  }
  if (patch.branchName !== undefined) {
    assignments.push('branch_name = ?');
    params.push(patch.branchName);
  }
  if (patch.orchestrationMode !== undefined) {
    assignments.push('orchestration_mode = ?');
    params.push(patch.orchestrationMode);
  }
  if (patch.autoApprovePlan !== undefined) {
    assignments.push('auto_approve_plan = ?');
    params.push(patch.autoApprovePlan ? 1 : 0);
  }
  if (patch.defaultEngineId !== undefined) {
    assignments.push('default_engine_id = ?');
    params.push(patch.defaultEngineId);
  }
  if (patch.defaultModel !== undefined) {
    assignments.push('default_model = ?');
    params.push(patch.defaultModel);
  }
  if (patch.status !== undefined) {
    assignments.push('status = ?');
    params.push(patch.status);
  }
  if (patch.plan !== undefined) {
    assignments.push('plan_json = ?');
    params.push(patch.plan === null ? null : JSON.stringify(patch.plan));
  }
  if (patch.multiAgentConfig !== undefined) {
    assignments.push('config_json = ?');
    params.push(patch.multiAgentConfig === null ? null : JSON.stringify(patch.multiAgentConfig));
  }
  if (patch.reviewResult !== undefined) {
    assignments.push('review_json = ?');
    params.push(patch.reviewResult === null ? null : JSON.stringify(patch.reviewResult));
  }
  if (patch.reportPath !== undefined) {
    assignments.push('report_path = ?');
    params.push(patch.reportPath);
  }
  if (patch.createdAt !== undefined) {
    assignments.push('created_at = ?');
    params.push(patch.createdAt);
  }
  if (patch.updatedAt !== undefined) {
    assignments.push('updated_at = ?');
    params.push(patch.updatedAt);
  }

  return { assignments, params };
}

function nodePatchToAssignments(patch: NodePatch): { assignments: string[]; params: SqlInputValue[] } {
  const assignments: string[] = [];
  const params: SqlInputValue[] = [];

  if (patch.taskId !== undefined) {
    assignments.push('task_id = ?');
    params.push(patch.taskId);
  }
  if (patch.role !== undefined) {
    assignments.push('role = ?');
    params.push(patch.role);
  }
  if (patch.title !== undefined) {
    assignments.push('title = ?');
    params.push(patch.title);
  }
  if (patch.engineId !== undefined) {
    assignments.push('engine_id = ?');
    params.push(patch.engineId);
  }
  if (patch.model !== undefined) {
    assignments.push('model = ?');
    params.push(patch.model);
  }
  if (patch.sessionId !== undefined) {
    assignments.push('session_id = ?');
    params.push(patch.sessionId);
  }
  if (patch.worktreePath !== undefined) {
    assignments.push('worktree_path = ?');
    params.push(patch.worktreePath);
  }
  if (patch.status !== undefined) {
    assignments.push('status = ?');
    params.push(patch.status);
  }
  if (patch.dependsOn !== undefined) {
    assignments.push('depends_on_json = ?');
    params.push(JSON.stringify(patch.dependsOn));
  }
  if (patch.brief !== undefined) {
    assignments.push('brief = ?');
    params.push(patch.brief);
  }
  if (patch.round !== undefined) {
    assignments.push('round = ?');
    params.push(patch.round);
  }
  if (patch.bubble !== undefined) {
    assignments.push('bubble = ?');
    params.push(patch.bubble);
  }
  if (patch.startedAt !== undefined) {
    assignments.push('started_at = ?');
    params.push(patch.startedAt);
  }
  if (patch.endedAt !== undefined) {
    assignments.push('ended_at = ?');
    params.push(patch.endedAt);
  }

  return { assignments, params };
}

/**
 * 基于 `CrewDatabase` 的类型安全仓储层。
 *
 * 不变量：
 * - 所有写操作入口都先经 `@crewdesk/shared` 的 Schema 校验；
 * - 所有 JSON 文本列反序列化后，必须经 `parseOrThrow` 收窄类型，禁止盲转；
 * - 所有时间戳、布尔值在 SQLite 中以 INTEGER 存储，映射时统一转换。
 */
export class CrewRepositories {
  constructor(private readonly db: CrewDatabase) {}

  // ------------------------------------------------------------------
  // Engines
  // ------------------------------------------------------------------

  listEngines(): EngineProfile[] {
    const rows = this.db.raw.prepare('SELECT * FROM engine_profiles ORDER BY id ASC').all();
    return rows.map((row) => mapEngine(row));
  }

  getEngine(id: string): EngineProfile | undefined {
    const row = this.db.raw.prepare('SELECT * FROM engine_profiles WHERE id = ?').get(id);
    return row === undefined ? undefined : mapEngine(row);
  }

  upsertEngine(profile: EngineProfile): EngineProfile {
    const validated = parseOrThrow(EngineProfileSchema, profile, 'EngineProfile');
    this.db.raw
      .prepare(
        `INSERT INTO engine_profiles (
          id, adapter_type, display_name, binary_path, default_model,
          extra_args_json, status, version, avatar_key, models_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          adapter_type = excluded.adapter_type,
          display_name = excluded.display_name,
          binary_path = excluded.binary_path,
          default_model = excluded.default_model,
          extra_args_json = excluded.extra_args_json,
          status = excluded.status,
          version = excluded.version,
          avatar_key = excluded.avatar_key,
          models_json = COALESCE(excluded.models_json, engine_profiles.models_json)`,
      )
      .run(
        validated.id,
        validated.adapterType,
        validated.displayName,
        validated.binaryPath,
        validated.defaultModel,
        JSON.stringify(validated.extraArgs),
        validated.status,
        validated.version ?? null,
        validated.avatarKey,
        validated.models === undefined ? null : JSON.stringify(validated.models),
      );
    return validated;
  }

  updateEngineProbe(
    id: string,
    status: EngineStatus,
    version?: string,
    models?: EngineProfile['models'],
  ): void {
    const validatedStatus = parseOrThrow(EngineStatusSchema, status, 'EngineStatus');
    const validatedModels =
      models === undefined
        ? null
        : JSON.stringify(parseOrThrow(EngineModelOptionSchema.array(), models, 'EngineModels'));
    // version / models 未传入时保留旧值，避免探测失败时把已有信息清空。
    this.db.raw
      .prepare(
        'UPDATE engine_profiles SET status = ?, version = COALESCE(?, version), models_json = COALESCE(?, models_json) WHERE id = ?',
      )
      .run(validatedStatus, version ?? null, validatedModels, id);
  }

  // ------------------------------------------------------------------
  // Tasks
  // ------------------------------------------------------------------

  listTasks(): Task[] {
    const rows = this.db.raw.prepare('SELECT * FROM tasks ORDER BY updated_at DESC').all();
    return rows.map((row) => mapTask(row));
  }

  getTask(id: string): Task | undefined {
    const row = this.db.raw.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return row === undefined ? undefined : mapTask(row);
  }

  createTask(task: Task): Task {
    const validated = parseOrThrow(TaskSchema, task, 'Task');
    this.db.raw
      .prepare(
        `INSERT INTO tasks (
          id, title, target_dir, is_git_repo, worktree_path, branch_name,
          orchestration_mode, auto_approve_plan, default_engine_id, default_model,
          status, plan_json, config_json, review_json, report_path, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.title,
        validated.targetDir,
        validated.isGitRepo ? 1 : 0,
        validated.worktreePath,
        validated.branchName,
        validated.orchestrationMode,
        validated.autoApprovePlan ? 1 : 0,
        validated.defaultEngineId,
        validated.defaultModel,
        validated.status,
        validated.plan === null ? null : JSON.stringify(validated.plan),
        validated.multiAgentConfig === null ? null : JSON.stringify(validated.multiAgentConfig),
        validated.reviewResult === null ? null : JSON.stringify(validated.reviewResult),
        validated.reportPath,
        validated.createdAt,
        validated.updatedAt,
      );
    return validated;
  }

  updateTask(id: string, patch: TaskPatch): Task | undefined {
    const validated = parseOrThrow(TaskSchema.omit({ id: true }).partial(), patch, 'TaskPatch');
    const { assignments, params } = taskPatchToAssignments(validated);
    if (assignments.length === 0) {
      return this.getTask(id);
    }

    const result = this.db.raw
      .prepare(`UPDATE tasks SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...params, id);

    if (Number(result.changes) === 0) return undefined;
    return this.getTask(id);
  }

  deleteTask(id: string): void {
    this.db.raw.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------------
  // Nodes
  // ------------------------------------------------------------------

  listNodes(taskId: string): TaskNode[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM task_nodes WHERE task_id = ? ORDER BY round ASC, id ASC')
      .all(taskId);
    return rows.map((row) => mapNode(row));
  }

  getNode(nodeId: string): TaskNode | undefined {
    const row = this.db.raw.prepare('SELECT * FROM task_nodes WHERE id = ?').get(nodeId);
    return row === undefined ? undefined : mapNode(row);
  }

  createNode(node: TaskNode): TaskNode {
    const validated = parseOrThrow(TaskNodeSchema, node, 'TaskNode');
    this.db.raw
      .prepare(
        `INSERT INTO task_nodes (
          id, task_id, role, title, engine_id, model, session_id, worktree_path,
          status, depends_on_json, brief, round, bubble, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.taskId,
        validated.role,
        validated.title,
        validated.engineId,
        validated.model,
        validated.sessionId,
        validated.worktreePath,
        validated.status,
        JSON.stringify(validated.dependsOn),
        validated.brief,
        validated.round,
        validated.bubble,
        validated.startedAt,
        validated.endedAt,
      );
    return validated;
  }

  updateNode(nodeId: string, patch: NodePatch): TaskNode | undefined {
    const validated = parseOrThrow(TaskNodeSchema.omit({ id: true }).partial(), patch, 'NodePatch');
    const { assignments, params } = nodePatchToAssignments(validated);
    if (assignments.length === 0) {
      return this.getNode(nodeId);
    }

    const result = this.db.raw
      .prepare(`UPDATE task_nodes SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...params, nodeId);

    if (Number(result.changes) === 0) return undefined;
    return this.getNode(nodeId);
  }

  // ------------------------------------------------------------------
  // Events
  // ------------------------------------------------------------------

  /**
   * 原子追加一条归一化事件并返回带权威 `seq` 的事件。
   *
   * 为什么必须在事务内 `SELECT MAX(seq) + 1` 后立即 INSERT：
   * - `seq` 是任务级单调递增游标，SSE 断线重连靠它“不丢、不重推”；
   * - 若“读 MAX”与“写事件”不在同一事务里，两个并发写入者可能读到同一个 MAX，
   *   最终产生重复 seq 并触发 UNIQUE 约束，或者造成顺序错乱；
   * - `CrewDatabase.transaction` 使用 `BEGIN IMMEDIATE` 在事务开始即拿写锁，
   *   保证同一数据库连接上（node:sqlite 为同步执行）不存在并发穿插。
   */
  appendEvent(input: NormalizedEventInput): NormalizedEvent {
    const timestamp = input.timestamp ?? Date.now();

    const seq = this.db.transaction(() => {
      const row = this.db.raw
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE task_id = ?')
        .get(input.taskId);
      const nextSeq = Number(row?.max_seq ?? 0) + 1;

      this.db.raw
        .prepare(
          `INSERT INTO events (
            task_id, seq, node_id, agent_id, type, summary, payload_json, timestamp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.taskId,
          nextSeq,
          input.nodeId,
          input.agentId,
          input.type,
          input.summary,
          input.payload === undefined ? null : JSON.stringify(input.payload),
          timestamp,
        );
      return nextSeq;
    });

    return parseOrThrow(
      NormalizedEventSchema,
      {
        seq,
        taskId: input.taskId,
        nodeId: input.nodeId,
        agentId: input.agentId,
        type: input.type,
        timestamp,
        summary: input.summary,
        payload: input.payload,
      },
      'NormalizedEvent',
    );
  }

  listEventsAfter(taskId: string, afterSeq: number, limit?: number): NormalizedEvent[] {
    const sql =
      limit === undefined
        ? 'SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq ASC'
        : 'SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?';
    const statement = this.db.raw.prepare(sql);
    const rows = limit === undefined ? statement.all(taskId, afterSeq) : statement.all(taskId, afterSeq, limit);
    return rows.map((row) => mapEvent(row));
  }

  // ------------------------------------------------------------------
  // Handoffs
  // ------------------------------------------------------------------

  createHandoff(bundle: HandoffBundle): HandoffBundle {
    const validated = parseOrThrow(HandoffBundleSchema, bundle, 'HandoffBundle');
    this.db.raw
      .prepare(
        `INSERT INTO handoffs (
          id, task_id, node_id, from_engine_id, to_engine_id,
          reason, worktree_path, snapshot_markdown, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.taskId,
        validated.nodeId,
        validated.fromEngineId,
        validated.toEngineId,
        validated.reason,
        validated.worktreePath,
        validated.snapshotMarkdown,
        validated.createdAt,
      );
    return validated;
  }

  listHandoffs(taskId: string): HandoffBundle[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId);
    return rows.map((row) => mapHandoff(row));
  }
}
