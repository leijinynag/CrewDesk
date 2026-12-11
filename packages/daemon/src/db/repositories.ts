import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  CrewMemberSchema,
  EngineModelOptionSchema,
  EngineProfileSchema,
  EngineStatusSchema,
  HandoffBundleSchema,
  NormalizedEventSchema,
  ProjectSchema,
  TaskNodeSchema,
  TaskPlanSchema,
  TaskSchema,
  TeamMessageSchema,
  parseOrThrow,
  type CrewMember,
  type EngineProfile,
  type EngineStatus,
  type HandoffBundle,
  type NormalizedEvent,
  type Project,
  type Task,
  type TaskNode,
  type TaskPlan,
  type TeamMessage,
} from '@crewdesk/shared';

import type { CrewDatabase } from './database.js';

/**
 * node:sqlite 的读写值类型在 `@types/node` 中未作为具名类型导出，
 * 这里仅做结构对齐，避免在业务层引入 `any`。
 */
type SqlOutputValue = null | number | bigint | string | NodeJS.NonSharedUint8Array;
type SqlInputValue = null | number | bigint | string | NodeJS.ArrayBufferView;

type ProjectPatch = Partial<Omit<Project, 'id' | 'rootPath'>>;
type TaskPatch = Partial<Omit<Task, 'id'>>;
type NodePatch = Partial<Omit<TaskNode, 'id'>>;
type TaskPlanPatch = Partial<Omit<TaskPlan, 'id' | 'taskId' | 'seq'>>;
type CrewMemberPatch = Partial<Omit<CrewMember, 'id' | 'taskId' | 'createdAt'>>;
type NormalizedEventInput = Omit<NormalizedEvent, 'seq' | 'timestamp'> & { timestamp?: number };
type TeamMessageInput = Omit<TeamMessage, 'id' | 'seq' | 'createdAt'> & {
  id?: string;
  createdAt?: number;
};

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

function mapProject(row: Record<string, SqlOutputValue>): Project {
  return parseOrThrow(
    ProjectSchema,
    {
      id: str(row.id),
      name: str(row.name),
      rootPath: str(row.root_path),
      isGitRepo: bool(row.is_git_repo),
      pinned: bool(row.pinned),
      worktreeHooks:
        row.worktree_hooks_json === null || row.worktree_hooks_json === undefined
          ? null
          : parseJson(row.worktree_hooks_json),
      secondaryRepos:
        row.secondary_repos_json === null || row.secondary_repos_json === undefined
          ? []
          : parseJson(row.secondary_repos_json),
      worktreeIsolationMode: nullableStr(row.worktree_isolation_mode) ?? 'worktree',
      roleTemplates:
        row.role_templates_json === null || row.role_templates_json === undefined
          ? []
          : parseJson(row.role_templates_json),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    },
    'Project',
  );
}

function mapTask(row: Record<string, SqlOutputValue>): Task {
  return parseOrThrow(
    TaskSchema,
    {
      id: str(row.id),
      ...(row.project_id === null || row.project_id === undefined
        ? {}
        : { projectId: String(row.project_id) }),
      title: str(row.title),
      targetDir: str(row.target_dir),
      isGitRepo: bool(row.is_git_repo),
      worktreePath: nullableStr(row.worktree_path),
      branchName: nullableStr(row.branch_name),
      orchestrationMode: str(row.orchestration_mode),
      teamSubMode: nullableStr(row.team_sub_mode) ?? 'workflow',
      ...(row.active_plan_id === null || row.active_plan_id === undefined
        ? {}
        : { activePlanId: String(row.active_plan_id) }),
      autoApprovePlan: bool(row.auto_approve_plan),
      defaultEngineId: str(row.default_engine_id),
      defaultModel: nullableStr(row.default_model),
      status: str(row.status),
      plan: row.plan_json === null || row.plan_json === undefined ? null : parseJson(row.plan_json),
      multiAgentConfig: row.config_json === null || row.config_json === undefined ? null : parseJson(row.config_json),
      reviewResult: row.review_json === null || row.review_json === undefined ? null : parseJson(row.review_json),
      reportPath: nullableStr(row.report_path),
      ...(row.fallback_chain_json === null || row.fallback_chain_json === undefined
        ? {}
        : { fallbackChain: parseJson(row.fallback_chain_json) }),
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

function mapTaskPlan(row: Record<string, SqlOutputValue>): TaskPlan {
  return parseOrThrow(
    TaskPlanSchema,
    {
      id: str(row.id),
      taskId: str(row.task_id),
      seq: num(row.seq),
      title: str(row.title),
      markdownPath: str(row.markdown_path),
      markdownContent: str(row.markdown_content),
      manifest:
        row.manifest_json === null || row.manifest_json === undefined
          ? null
          : parseJson(row.manifest_json),
      status: str(row.status),
      createdByHandle: str(row.created_by_handle),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    },
    'TaskPlan',
  );
}

function mapCrewMember(row: Record<string, SqlOutputValue>): CrewMember {
  return parseOrThrow(
    CrewMemberSchema,
    {
      id: str(row.id),
      taskId: str(row.task_id),
      handle: str(row.handle),
      displayName: str(row.display_name),
      engineId: str(row.engine_id),
      model: nullableStr(row.model),
      repoAlias: str(row.repo_alias),
      writable: Number(row.writable) === 1,
      systemPrompt: str(row.system_prompt),
      skillPaths: parseJson(row.skill_paths_json),
      sessionId: nullableStr(row.session_id),
      lastReadMsgSeq: num(row.last_read_msg_seq),
      status: str(row.status),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    },
    'CrewMember',
  );
}

function mapTeamMessage(row: Record<string, SqlOutputValue>): TeamMessage {
  return parseOrThrow(
    TeamMessageSchema,
    {
      id: str(row.id),
      taskId: str(row.task_id),
      seq: num(row.seq),
      senderType: str(row.sender_type),
      senderHandle: str(row.sender_handle),
      content: str(row.content),
      mentions: parseJson(row.mentions_json),
      planId: nullableStr(row.plan_id),
      hopCount: num(row.hop_count),
      createdAt: num(row.created_at),
    },
    'TeamMessage',
  );
}

function taskPatchToAssignments(patch: TaskPatch): { assignments: string[]; params: SqlInputValue[] } {
  const assignments: string[] = [];
  const params: SqlInputValue[] = [];

  if (patch.projectId !== undefined) {
    assignments.push('project_id = ?');
    params.push(patch.projectId);
  }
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
  if (patch.teamSubMode !== undefined) {
    assignments.push('team_sub_mode = ?');
    params.push(patch.teamSubMode);
  }
  if (patch.activePlanId !== undefined) {
    assignments.push('active_plan_id = ?');
    params.push(patch.activePlanId);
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
  if (patch.fallbackChain !== undefined) {
    assignments.push('fallback_chain_json = ?');
    params.push(JSON.stringify(patch.fallbackChain));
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
  // Projects
  // ------------------------------------------------------------------

  listProjects(): Project[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM projects ORDER BY pinned DESC, updated_at DESC')
      .all();
    return rows.map((row) => mapProject(row));
  }

  getProject(id: string): Project | undefined {
    const row = this.db.raw.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    return row === undefined ? undefined : mapProject(row);
  }

  getProjectByRootPath(rootPath: string): Project | undefined {
    const normalized = path.resolve(rootPath);
    const row = this.db.raw.prepare('SELECT * FROM projects WHERE root_path = ?').get(normalized);
    return row === undefined ? undefined : mapProject(row);
  }

  createProject(project: Project): Project {
    const validated = parseOrThrow(ProjectSchema, project, 'Project');
    this.db.raw
      .prepare(
        `INSERT INTO projects (
          id, name, root_path, is_git_repo, pinned, worktree_hooks_json,
          secondary_repos_json, worktree_isolation_mode, role_templates_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.name,
        path.resolve(validated.rootPath),
        validated.isGitRepo ? 1 : 0,
        validated.pinned ? 1 : 0,
        validated.worktreeHooks === null ? null : JSON.stringify(validated.worktreeHooks),
        JSON.stringify(validated.secondaryRepos ?? []),
        validated.worktreeIsolationMode ?? 'worktree',
        JSON.stringify(validated.roleTemplates ?? []),
        validated.createdAt,
        validated.updatedAt,
      );
    return validated;
  }

  /** 按归一化路径幂等获取或创建项目，保证同一磁盘目录在侧栏唯一。 */
  ensureProject(input: { rootPath: string; isGitRepo: boolean; name?: string }): Project {
    const normalized = path.resolve(input.rootPath);
    const existing = this.getProjectByRootPath(normalized);
    const now = Date.now();
    if (existing !== undefined) {
      if (existing.isGitRepo !== input.isGitRepo) {
        return this.updateProject(existing.id, { isGitRepo: input.isGitRepo, updatedAt: now }) ?? existing;
      }
      return existing;
    }

    const fallbackName = path.basename(normalized) || normalized;
    return this.createProject({
      id: randomUUID(),
      name: input.name?.trim() || fallbackName,
      rootPath: normalized,
      isGitRepo: input.isGitRepo,
      pinned: false,
      worktreeHooks: null,
      secondaryRepos: [],
      worktreeIsolationMode: 'worktree',
      roleTemplates: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  updateProject(id: string, patch: ProjectPatch): Project | undefined {
    const validated = parseOrThrow(
      ProjectSchema.omit({ id: true, rootPath: true }).partial(),
      patch,
      'ProjectPatch',
    );
    const assignments: string[] = [];
    const params: SqlInputValue[] = [];

    if (validated.name !== undefined) {
      assignments.push('name = ?');
      params.push(validated.name);
    }
    if (validated.isGitRepo !== undefined) {
      assignments.push('is_git_repo = ?');
      params.push(validated.isGitRepo ? 1 : 0);
    }
    if (validated.pinned !== undefined) {
      assignments.push('pinned = ?');
      params.push(validated.pinned ? 1 : 0);
    }
    if (validated.worktreeHooks !== undefined) {
      assignments.push('worktree_hooks_json = ?');
      params.push(validated.worktreeHooks === null ? null : JSON.stringify(validated.worktreeHooks));
    }
    if (validated.secondaryRepos !== undefined) {
      assignments.push('secondary_repos_json = ?');
      params.push(JSON.stringify(validated.secondaryRepos));
    }
    if (validated.worktreeIsolationMode !== undefined) {
      assignments.push('worktree_isolation_mode = ?');
      params.push(validated.worktreeIsolationMode);
    }
    if (validated.roleTemplates !== undefined) {
      assignments.push('role_templates_json = ?');
      params.push(JSON.stringify(validated.roleTemplates));
    }
    if (validated.createdAt !== undefined) {
      assignments.push('created_at = ?');
      params.push(validated.createdAt);
    }
    if (validated.updatedAt !== undefined) {
      assignments.push('updated_at = ?');
      params.push(validated.updatedAt);
    }

    if (assignments.length === 0) return this.getProject(id);
    const result = this.db.raw
      .prepare(`UPDATE projects SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...params, id);
    if (Number(result.changes) === 0) return undefined;
    return this.getProject(id);
  }

  deleteProject(id: string): void {
    this.db.transaction(() => {
      this.db.raw.prepare('DELETE FROM tasks WHERE project_id = ?').run(id);
      this.db.raw.prepare('DELETE FROM projects WHERE id = ?').run(id);
    });
  }

  listTasksByProject(projectId: string): Task[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC')
      .all(projectId);
    return rows.map((row) => mapTask(row));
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
          id, project_id, title, target_dir, is_git_repo, worktree_path, branch_name,
          orchestration_mode, team_sub_mode, active_plan_id, auto_approve_plan,
          default_engine_id, default_model,
          status, plan_json, config_json, fallback_chain_json, review_json, report_path, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.projectId ?? null,
        validated.title,
        validated.targetDir,
        validated.isGitRepo ? 1 : 0,
        validated.worktreePath,
        validated.branchName,
        validated.orchestrationMode,
        validated.teamSubMode ?? 'workflow',
        validated.activePlanId ?? null,
        validated.autoApprovePlan ? 1 : 0,
        validated.defaultEngineId,
        validated.defaultModel,
        validated.status,
        validated.plan === null ? null : JSON.stringify(validated.plan),
        validated.multiAgentConfig === null ? null : JSON.stringify(validated.multiAgentConfig),
        validated.fallbackChain === undefined ? null : JSON.stringify(validated.fallbackChain),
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

  listHandoffsByNode(taskId: string, nodeId: string): HandoffBundle[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM handoffs WHERE task_id = ? AND node_id = ? ORDER BY created_at ASC')
      .all(taskId, nodeId);
    return rows.map((row) => mapHandoff(row));
  }

  // ------------------------------------------------------------------
  // TaskPlans（单会话多份 PLAN.md 版本化记录）
  // ------------------------------------------------------------------

  listTaskPlans(taskId: string): TaskPlan[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM task_plans WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId);
    return rows.map((row) => mapTaskPlan(row));
  }

  getTaskPlan(planId: string): TaskPlan | undefined {
    const row = this.db.raw.prepare('SELECT * FROM task_plans WHERE id = ?').get(planId);
    return row === undefined ? undefined : mapTaskPlan(row);
  }

  nextTaskPlanSeq(taskId: string): number {
    const row = this.db.raw
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_plans WHERE task_id = ?')
      .get(taskId) as { max_seq: unknown } | undefined;
    return Number(row?.max_seq ?? 0) + 1;
  }

  createTaskPlan(plan: TaskPlan): TaskPlan {
    const validated = parseOrThrow(TaskPlanSchema, plan, 'TaskPlan');
    this.db.raw
      .prepare(
        `INSERT INTO task_plans (
          id, task_id, seq, title, markdown_path, markdown_content,
          manifest_json, status, created_by_handle, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.taskId,
        validated.seq,
        validated.title,
        validated.markdownPath,
        validated.markdownContent,
        validated.manifest === null ? null : JSON.stringify(validated.manifest),
        validated.status,
        validated.createdByHandle,
        validated.createdAt,
        validated.updatedAt,
      );
    return validated;
  }

  updateTaskPlan(planId: string, patch: TaskPlanPatch): TaskPlan | undefined {
    const validated = parseOrThrow(
      TaskPlanSchema.omit({ id: true, taskId: true, seq: true }).partial(),
      patch,
      'TaskPlanPatch',
    );
    const assignments: string[] = [];
    const params: SqlInputValue[] = [];

    if (validated.title !== undefined) {
      assignments.push('title = ?');
      params.push(validated.title);
    }
    if (validated.markdownPath !== undefined) {
      assignments.push('markdown_path = ?');
      params.push(validated.markdownPath);
    }
    if (validated.markdownContent !== undefined) {
      assignments.push('markdown_content = ?');
      params.push(validated.markdownContent);
    }
    if (validated.manifest !== undefined) {
      assignments.push('manifest_json = ?');
      params.push(validated.manifest === null ? null : JSON.stringify(validated.manifest));
    }
    if (validated.status !== undefined) {
      assignments.push('status = ?');
      params.push(validated.status);
    }
    if (validated.createdByHandle !== undefined) {
      assignments.push('created_by_handle = ?');
      params.push(validated.createdByHandle);
    }
    if (validated.createdAt !== undefined) {
      assignments.push('created_at = ?');
      params.push(validated.createdAt);
    }
    if (validated.updatedAt !== undefined) {
      assignments.push('updated_at = ?');
      params.push(validated.updatedAt);
    }

    if (assignments.length === 0) return this.getTaskPlan(planId);
    const result = this.db.raw
      .prepare(`UPDATE task_plans SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...params, planId);
    if (Number(result.changes) === 0) return undefined;
    return this.getTaskPlan(planId);
  }

  // ------------------------------------------------------------------
  // CrewMembers & TeamMessages（群聊模式成员与共享消息板）
  // ------------------------------------------------------------------

  listCrewMembers(taskId: string): CrewMember[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM crew_members WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId);
    return rows.map((row) => mapCrewMember(row));
  }

  getCrewMember(memberId: string): CrewMember | undefined {
    const row = this.db.raw.prepare('SELECT * FROM crew_members WHERE id = ?').get(memberId);
    return row === undefined ? undefined : mapCrewMember(row);
  }

  getCrewMemberByHandle(taskId: string, handle: string): CrewMember | undefined {
    const row = this.db.raw
      .prepare('SELECT * FROM crew_members WHERE task_id = ? AND lower(handle) = lower(?)')
      .get(taskId, handle.trim());
    return row === undefined ? undefined : mapCrewMember(row);
  }

  createCrewMember(member: CrewMember): CrewMember {
    const validated = parseOrThrow(CrewMemberSchema, member, 'CrewMember');
    this.db.raw
      .prepare(
        `INSERT INTO crew_members (
          id, task_id, handle, display_name, engine_id, model, repo_alias,
          writable, system_prompt, skill_paths_json, session_id,
          last_read_msg_seq, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.taskId,
        validated.handle,
        validated.displayName,
        validated.engineId,
        validated.model,
        validated.repoAlias,
        validated.writable ? 1 : 0,
        validated.systemPrompt,
        JSON.stringify(validated.skillPaths),
        validated.sessionId,
        validated.lastReadMsgSeq,
        validated.status,
        validated.createdAt,
        validated.updatedAt,
      );
    return validated;
  }

  updateCrewMember(memberId: string, patch: CrewMemberPatch): CrewMember | undefined {
    const validated = parseOrThrow(
      CrewMemberSchema.omit({ id: true, taskId: true, createdAt: true }).partial(),
      patch,
      'CrewMemberPatch',
    );
    const assignments: string[] = [];
    const params: SqlInputValue[] = [];

    if (validated.handle !== undefined) {
      assignments.push('handle = ?');
      params.push(validated.handle);
    }
    if (validated.displayName !== undefined) {
      assignments.push('display_name = ?');
      params.push(validated.displayName);
    }
    if (validated.engineId !== undefined) {
      assignments.push('engine_id = ?');
      params.push(validated.engineId);
    }
    if (validated.model !== undefined) {
      assignments.push('model = ?');
      params.push(validated.model);
    }
    if (validated.repoAlias !== undefined) {
      assignments.push('repo_alias = ?');
      params.push(validated.repoAlias);
    }
    if (validated.writable !== undefined) {
      assignments.push('writable = ?');
      params.push(validated.writable ? 1 : 0);
    }
    if (validated.systemPrompt !== undefined) {
      assignments.push('system_prompt = ?');
      params.push(validated.systemPrompt);
    }
    if (validated.skillPaths !== undefined) {
      assignments.push('skill_paths_json = ?');
      params.push(JSON.stringify(validated.skillPaths));
    }
    if (validated.sessionId !== undefined) {
      assignments.push('session_id = ?');
      params.push(validated.sessionId);
    }
    if (validated.lastReadMsgSeq !== undefined) {
      assignments.push('last_read_msg_seq = ?');
      params.push(validated.lastReadMsgSeq);
    }
    if (validated.status !== undefined) {
      assignments.push('status = ?');
      params.push(validated.status);
    }
    if (validated.updatedAt !== undefined) {
      assignments.push('updated_at = ?');
      params.push(validated.updatedAt);
    }

    if (assignments.length === 0) return this.getCrewMember(memberId);
    const result = this.db.raw
      .prepare(`UPDATE crew_members SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...params, memberId);
    if (Number(result.changes) === 0) return undefined;
    return this.getCrewMember(memberId);
  }

  deleteCrewMember(memberId: string): boolean {
    const result = this.db.raw.prepare('DELETE FROM crew_members WHERE id = ?').run(memberId);
    return Number(result.changes) > 0;
  }

  listTeamMessages(taskId: string, afterSeq = 0, limit?: number): TeamMessage[] {
    const sql =
      limit === undefined
        ? 'SELECT * FROM team_messages WHERE task_id = ? AND seq > ? ORDER BY seq ASC'
        : 'SELECT * FROM team_messages WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?';
    const statement = this.db.raw.prepare(sql);
    const rows =
      limit === undefined ? statement.all(taskId, afterSeq) : statement.all(taskId, afterSeq, limit);
    return rows.map((row) => mapTeamMessage(row));
  }

  createTeamMessage(input: TeamMessageInput): TeamMessage {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    // 用 IMMEDIATE 事务分配严格单调递增值 seq，保证多成员并发回帖绝不撞序号。
    const seq = this.db.transaction(() => {
      const row = this.db.raw
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM team_messages WHERE task_id = ?')
        .get(input.taskId) as { max_seq: unknown } | undefined;
      const nextSeq = Number(row?.max_seq ?? 0) + 1;
      this.db.raw
        .prepare(
          `INSERT INTO team_messages (
            id, task_id, seq, sender_type, sender_handle, content,
            mentions_json, plan_id, hop_count, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.taskId,
          nextSeq,
          input.senderType,
          input.senderHandle,
          input.content,
          JSON.stringify(input.mentions),
          input.planId,
          input.hopCount,
          createdAt,
        );
      return nextSeq;
    });

    return parseOrThrow(
      TeamMessageSchema,
      {
        id,
        taskId: input.taskId,
        seq,
        senderType: input.senderType,
        senderHandle: input.senderHandle,
        content: input.content,
        mentions: input.mentions,
        planId: input.planId,
        hopCount: input.hopCount,
        createdAt,
      },
      'TeamMessage',
    );
  }
}
