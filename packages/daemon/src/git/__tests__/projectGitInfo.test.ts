import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Project, ProjectGitInfo, Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createRepoWithHooks(): string {
  const dir = makeTempDir('crewdesk-pgit-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  writeFileSync(path.join(dir, '.crewdesk.yaml'), 'copyFiles: [".env"]\n', 'utf8');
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

describe('ProjectGitInfo 与安全 Worktree 清理', () => {
  it('返回分支列表、Worktree 列表与关联任务，并支持安全清理 CrewDesk Worktree', async () => {
    const repoDir = createRepoWithHooks();
    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(handle);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const createTaskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Git 检视会话', targetDir: repoDir, engineId: 'pi' }),
    });
    const { task, project } = (await createTaskRes.json()) as { task: Task; project: Project };

    const gitRes = await fetch(`${baseUrl}/api/projects/${project.id}/git`);
    expect(gitRes.status).toBe(200);
    const { git } = (await gitRes.json()) as { git: ProjectGitInfo };

    expect(git.isGitRepo).toBe(true);
    expect(git.currentBranch).toBeTruthy();
    expect(git.yamlHooksDetected).toBe(true);
    expect(git.effectiveHooks.copyFiles).toEqual(['.env']);
    expect(git.branches.some((b) => b.name === task.branchName && b.linkedTaskId === task.id)).toBe(true);
    expect(
      git.worktrees.some((w) => w.isCrewWorktree && w.linkedTaskId === task.id && w.canPrune),
    ).toBe(true);

    // 负向：拒绝清理主工作区 -> 400
    const badPrune = await fetch(`${baseUrl}/api/projects/${project.id}/worktrees/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath: repoDir }),
    });
    expect(badPrune.status).toBe(400);

    // 负向：运行中任务绑定的 Worktree 不可清理 -> 409
    handle.repos.updateTask(task.id, { status: 'running' });
    const busyPrune = await fetch(`${baseUrl}/api/projects/${project.id}/worktrees/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath: task.worktreePath! }),
    });
    expect(busyPrune.status).toBe(409);

    // 恢复 idle 后成功清理隔离 Worktree，主工作区仍完整。
    handle.repos.updateTask(task.id, { status: 'idle' });
    const okPrune = await fetch(`${baseUrl}/api/projects/${project.id}/worktrees/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath: realpathSync(task.worktreePath!) }),
    });
    expect(okPrune.status).toBe(200);
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(handle.repos.getTask(task.id)?.worktreePath).toBeNull();
    expect(existsSync(path.join(repoDir, 'README.md'))).toBe(true);
  });

  it('非 Git 项目优雅返回 isGitRepo=false 而非报错', async () => {
    const plainDir = makeTempDir('crewdesk-pgit-plain-');
    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(handle);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: plainDir }),
    });
    const { project } = (await projRes.json()) as { project: Project };

    const gitRes = await fetch(`${baseUrl}/api/projects/${project.id}/git`);
    expect(gitRes.status).toBe(200);
    const { git } = (await gitRes.json()) as { git: ProjectGitInfo };
    expect(git.isGitRepo).toBe(false);
    expect(git.branches).toEqual([]);
    expect(git.worktrees).toEqual([]);
  });
});
