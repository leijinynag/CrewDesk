import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Project, Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { CrewDatabase } from '../../db/database.js';
import { CrewRepositories } from '../../db/repositories.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempGitRepo(): string {
  const dir = makeTempDir('crewdesk-proj-git-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# Project Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h !== undefined) await h.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Projects API 与存量任务回填', () => {
  it('旧版数据库升级启动时自动按 target_dir 聚合创建 projects 并回填 tasks.project_id', () => {
    const raw = new DatabaseSync(':memory:');
    // 模拟未引入 projects 表的历史库表结构与存量任务记录。
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        target_dir TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL,
        worktree_path TEXT,
        branch_name TEXT,
        orchestration_mode TEXT NOT NULL,
        auto_approve_plan INTEGER NOT NULL,
        default_engine_id TEXT NOT NULL,
        default_model TEXT,
        status TEXT NOT NULL,
        plan_json TEXT,
        report_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO tasks VALUES
        ('legacy-1', '历史任务1', '/tmp/demo-app', 1, null, null, 'single', 0, 'pi', null, 'idle', null, null, 100, 200),
        ('legacy-2', '历史任务2', '/tmp/demo-app', 1, null, null, 'single', 0, 'codex', null, 'idle', null, null, 150, 300);
    `);

    const db = new CrewDatabase(raw, ':memory:');
    db.initialize();
    const repos = new CrewRepositories(db);

    const projects = repos.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]?.name).toBe('demo-app');
    expect(projects[0]?.rootPath).toBe(path.resolve('/tmp/demo-app'));

    const tasks = repos.listTasks();
    expect(tasks.every((t) => t.projectId === projects[0]!.id)).toBe(true);
    db.close();
  });

  it('支持项目创建（幂等）、重命名、置顶排序、从项目新建会话，且删除不删磁盘源码', async () => {
    const gitRepo = createTempGitRepo();
    const plainDir = makeTempDir('crewdesk-proj-plain-');

    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(handle);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // 1. 创建两个项目，并验证同一路径幂等返回 200。
    const p1Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: gitRepo }),
    });
    expect(p1Res.status).toBe(201);
    const { project: p1 } = (await p1Res.json()) as { project: Project };
    expect(p1.isGitRepo).toBe(true);

    const p1Dup = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: gitRepo }),
    });
    expect(p1Dup.status).toBe(200);

    const p2Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: plainDir, name: '笔记目录' }),
    });
    expect(p2Res.status).toBe(201);
    const { project: p2 } = (await p2Res.json()) as { project: Project };
    expect(p2.isGitRepo).toBe(false);
    expect(p2.name).toBe('笔记目录');

    // 2. 通过 projectId 创建会话且可重命名会话。
    const tRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '会话A', projectId: p1.id, engineId: 'pi' }),
    });
    expect(tRes.status).toBe(201);
    const { task } = (await tRes.json()) as { task: Task };
    expect(task.projectId).toBe(p1.id);
    expect(task.targetDir).toBe(p1.rootPath);
    expect(existsSync(task.worktreePath!)).toBe(true);

    const renameTaskRes = await fetch(`${baseUrl}/api/tasks/${task.id}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '会话A-已重命名' }),
    });
    expect(renameTaskRes.status).toBe(200);
    const { task: renamedTask } = (await renameTaskRes.json()) as { task: Task };
    expect(renamedTask.title).toBe('会话A-已重命名');

    // 3. 置顶 + 重命名 p2，确认 p2 排到第一位。
    const patchRes = await fetch(`${baseUrl}/api/projects/${p2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '置顶笔记', pinned: true }),
    });
    expect(patchRes.status).toBe(200);
    const listRes = await fetch(`${baseUrl}/api/projects`);
    const { projects } = (await listRes.json()) as { projects: Project[] };
    expect(projects.map((item) => item.id)).toEqual([p2.id, p1.id]);

    // 4. 删除项目 p1（默认清理 Worktree），验证数据库已清但磁盘源码目录完好无损。
    const delRes = await fetch(`${baseUrl}/api/projects/${p1.id}?cleanupWorktrees=true`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(existsSync(path.join(gitRepo, 'README.md'))).toBe(true);

    // 5. 负向路径：不存在目录创建项目 -> 400；缺失 targetDir 且无 projectId 建任务 -> 400。
    const badProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: '/tmp/crewdesk-nonexistent-path-xyz' }),
    });
    expect(badProjRes.status).toBe(400);

    const badTaskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '缺目录', engineId: 'pi' }),
    });
    expect(badTaskRes.status).toBe(400);
  });
});
