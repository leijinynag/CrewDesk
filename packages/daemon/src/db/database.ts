import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_ENGINE_PROFILES, SCHEMA_SQL } from './schema.js';

/**
 * Daemon 持久化连接封装。
 *
 * 为什么不直接暴露 `DatabaseSync`：
 * - 需要统一默认路径、目录创建、建表与种子写入等启动流程；
 * - `transaction` 把 `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` 收拢在单一入口，
 *   避免调用方遗漏回滚导致连接长期停留在事务中；
 * - 后续切片只需拿到 `CrewDatabase`，不必关心底层 node:sqlite 细节。
 */
export class CrewDatabase {
  readonly path: string;
  readonly raw: DatabaseSync;

  constructor(raw: DatabaseSync, dbPath: string) {
    this.raw = raw;
    this.path = dbPath;
  }

  /** 初始化 Schema 与预置引擎种子；启动时调用一次即可，重复调用保持幂等。 */
  initialize(): void {
    // WAL 提升并发读写体验；`:memory:` 下 SQLite 会返回 memory 而不会报错。
    this.raw.exec('PRAGMA journal_mode = WAL;');
    // 外键约束必须在每次连接建立时显式开启，node:sqlite 默认开启但这里作为不变量再兜底一次。
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec(SCHEMA_SQL);
    this.seedDefaultEngines();
  }

  /**
   * 同步事务封装。
   *
   * 为什么用 `BEGIN IMMEDIATE`：
   * - SQLite 默认 `BEGIN` 是 deferred，写操作发生时才真正拿写锁；
   * - 对于 `appendEvent` 这类“先读 MAX(seq) 再插入”的临界区，deferred 可能让两个事务读到同一 MAX，
   *   只有 `IMMEDIATE` 会在事务开始就获取写锁，从而串行化同一库上的写入者。
   */
  transaction<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.raw.exec('COMMIT;');
      return result;
    } catch (error) {
      this.raw.exec('ROLLBACK;');
      throw error;
    }
  }

  close(): void {
    this.raw.close();
  }

  private seedDefaultEngines(): void {
    const insert = this.raw.prepare(
      `INSERT OR IGNORE INTO engine_profiles (
        id, adapter_type, display_name, binary_path, default_model,
        extra_args_json, status, version, avatar_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const profile of DEFAULT_ENGINE_PROFILES) {
      insert.run(
        profile.id,
        profile.adapterType,
        profile.displayName,
        profile.binaryPath,
        profile.defaultModel,
        JSON.stringify(profile.extraArgs),
        profile.status,
        profile.version ?? null,
        profile.avatarKey,
      );
    }
  }
}

/**
 * 打开（或创建）Daemon 数据库。
 *
 * 路径决策顺序：
 * 1. 显式传入 `dbPath`（测试通常传 `':memory:'`）；
 * 2. `CREWDESK_DB_PATH` 环境变量；
 * 3. 默认 `~/.crewdesk/state.db`。
 */
export function openDatabase(dbPath?: string): CrewDatabase {
  const resolved = dbPath ?? process.env.CREWDESK_DB_PATH ?? path.join(os.homedir(), '.crewdesk', 'state.db');

  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }

  const raw = new DatabaseSync(resolved);
  const database = new CrewDatabase(raw, resolved);
  database.initialize();
  return database;
}
