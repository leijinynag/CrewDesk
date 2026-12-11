import type { EngineProfile } from '@crewdesk/shared';

/**
 * SQLite 持久层 Schema。
 *
 * 为什么这里全部使用 `CREATE TABLE IF NOT EXISTS`：
 * - Daemon 每次启动都会执行建表，必须幂等；否则升级或二次启动时会在旧库上重复建表报错；
 * - 表结构变更应通过“追加新迁移 / 幂等 DDL”完成，而不是每次删除重建用户数据。
 *
 * 所有表结构字段与 `@crewdesk/shared` 协议字段一一对应；
 * JSON 字段统一以 `_json` 后缀存储文本，读取时再经协议 Schema 校验。
 */

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS engine_profiles (
  id TEXT PRIMARY KEY,
  adapter_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  binary_path TEXT NOT NULL,
  default_model TEXT NOT NULL,
  extra_args_json TEXT NOT NULL,
  status TEXT NOT NULL,
  version TEXT,
  avatar_key TEXT NOT NULL,
  models_json TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  is_git_repo INTEGER NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  worktree_hooks_json TEXT,
  secondary_repos_json TEXT NOT NULL DEFAULT '[]',
  worktree_isolation_mode TEXT NOT NULL DEFAULT 'worktree',
  role_templates_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  target_dir TEXT NOT NULL,
  is_git_repo INTEGER NOT NULL,
  worktree_path TEXT,
  branch_name TEXT,
  orchestration_mode TEXT NOT NULL,
  team_sub_mode TEXT NOT NULL DEFAULT 'workflow',
  active_plan_id TEXT,
  auto_approve_plan INTEGER NOT NULL,
  default_engine_id TEXT NOT NULL,
  default_model TEXT,
  status TEXT NOT NULL,
  plan_json TEXT,
  config_json TEXT,
  fallback_chain_json TEXT,
  review_json TEXT,
  report_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_plans (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  markdown_path TEXT NOT NULL,
  markdown_content TEXT NOT NULL,
  manifest_json TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by_handle TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(task_id, seq)
);

CREATE TABLE IF NOT EXISTS task_nodes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  title TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  model TEXT,
  session_id TEXT,
  worktree_path TEXT,
  status TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  brief TEXT NOT NULL,
  round INTEGER NOT NULL,
  bubble TEXT NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT,
  timestamp INTEGER NOT NULL,
  UNIQUE(task_id, seq)
);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  from_engine_id TEXT NOT NULL,
  to_engine_id TEXT,
  reason TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  snapshot_markdown TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS crew_members (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  display_name TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  model TEXT,
  repo_alias TEXT NOT NULL DEFAULT 'primary',
  writable INTEGER NOT NULL DEFAULT 1,
  system_prompt TEXT NOT NULL DEFAULT '',
  skill_paths_json TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  last_read_msg_seq INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'waiting',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(task_id, handle)
);

CREATE TABLE IF NOT EXISTS team_messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  sender_type TEXT NOT NULL,
  sender_handle TEXT NOT NULL,
  content TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  plan_id TEXT,
  hop_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(task_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_task_nodes_task_id ON task_nodes(task_id);
CREATE INDEX IF NOT EXISTS idx_task_plans_task_seq ON task_plans(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_handoffs_task_id ON handoffs(task_id);
CREATE INDEX IF NOT EXISTS idx_crew_members_task_id ON crew_members(task_id);
CREATE INDEX IF NOT EXISTS idx_team_messages_task_seq ON team_messages(task_id, seq);
`;

/** 预置引擎种子：首启动时幂等写入，状态先标记为 unknown，待后续探测切片更新。 */
export const DEFAULT_ENGINE_PROFILES: EngineProfile[] = [
  {
    id: 'codex',
    adapterType: 'codex',
    displayName: 'Codex CLI',
    binaryPath: 'codex',
    defaultModel: 'default',
    extraArgs: [],
    status: 'unknown',
    avatarKey: 'codex',
  },
  {
    id: 'pi',
    adapterType: 'pi',
    displayName: 'Pi Coding Agent',
    binaryPath: 'pi',
    defaultModel: 'default',
    extraArgs: [],
    status: 'unknown',
    avatarKey: 'pi',
  },
  {
    id: 'claude',
    adapterType: 'claude',
    displayName: 'Claude Code',
    binaryPath: 'claude',
    defaultModel: 'default',
    extraArgs: [],
    status: 'unknown',
    avatarKey: 'claude',
  },
  {
    id: 'agy',
    adapterType: 'agy',
    displayName: 'Agy',
    binaryPath: 'agy',
    defaultModel: 'default',
    extraArgs: [],
    status: 'unknown',
    avatarKey: 'agy',
  },
];
