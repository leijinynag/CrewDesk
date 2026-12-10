import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { computeDiffSnapshot } from '../diffWatcher.js';
import { RepoConcurrencyGuard, resolveRepoTarget, shouldIsolateWaveWorkers } from '../repoConcurrency.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createGitRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'qa@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'QA'], { cwd: dir });
  writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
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

describe('多仓库配置与 RepoConcurrencyGuard 按需隔离', () => {
  it('跨仓库并发或单仓库单 Worker 不拉子 Worktree；同仓库 >= 2 并发才隔离', () => {
    const crossRepo = shouldIsolateWaveWorkers([
      { key: 'be', repoRoot: '/tmp/backend', isGitRepo: true },
      { key: 'fe', repoRoot: '/tmp/frontend', isGitRepo: true },
    ]);
    expect(crossRepo.get('be')).toBe(false);
    expect(crossRepo.get('fe')).toBe(false);

    const sameRepo = shouldIsolateWaveWorkers([
      { key: 'w1', repoRoot: '/tmp/backend', isGitRepo: true },
      { key: 'w2', repoRoot: '/tmp/backend/', isGitRepo: true },
    ]);
    expect(sameRepo.get('w1')).toBe(true);
    expect(sameRepo.get('w2')).toBe(true);

    const nonGitSameDir = shouldIsolateWaveWorkers([
      { key: 'n1', repoRoot: '/tmp/plain', isGitRepo: false },
      { key: 'n2', repoRoot: '/tmp/plain', isGitRepo: false },
    ]);
    expect(nonGitSameDir.get('n1')).toBe(false);

    const guard = new RepoConcurrencyGuard();
    expect(guard.needsIsolation('/tmp/backend', true, 1)).toBe(false);
    guard.acquire('/tmp/backend');
    expect(guard.activeCount('/tmp/backend')).toBe(1);
    expect(guard.needsIsolation('/tmp/backend', true, 1)).toBe(true);
    guard.release('/tmp/backend');
    expect(guard.activeCount('/tmp/backend')).toBe(0);
  });

  it('resolveRepoTarget 准确路由 primary 与 secondaryRepos 别名', () => {
    const project = {
      id: 'p1',
      name: 'fullstack',
      rootPath: '/tmp/backend',
      isGitRepo: true,
      pinned: false,
      worktreeHooks: null,
      secondaryRepos: [
        { id: 'sec-fe', alias: 'frontend', rootPath: '/tmp/frontend', isGitRepo: true },
      ],
      createdAt: 1,
      updatedAt: 1,
    };

    expect(resolveRepoTarget(project, '/tmp/backend', 'primary').rootPath).toBe(path.resolve('/tmp/backend'));
    expect(resolveRepoTarget(project, '/tmp/backend', 'frontend').rootPath).toBe(
      path.resolve('/tmp/frontend'),
    );
    expect(() => resolveRepoTarget(project, '/tmp/backend', 'missing')).toThrow('missing');
  });

  it('PATCH /api/projects/:id 校验并探测次仓库 Git 属性，direct 模式直改原仓库且 Git Diff 正常', async () => {
    const backendRepo = createGitRepo('crewdesk-be-');
    const frontendRepo = createGitRepo('crewdesk-fe-');
    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(handle);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootPath: backendRepo, name: 'fullstack' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    // 保留别名 'primary' 必须拒绝
    const badAliasRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        secondaryRepos: [{ id: 's1', alias: 'primary', rootPath: frontendRepo, isGitRepo: false }],
      }),
    });
    expect(badAliasRes.status).toBe(400);

    // 正常挂载次仓库并切为 direct 直改模式
    const patchRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        worktreeIsolationMode: 'direct',
        secondaryRepos: [{ id: 's1', alias: 'frontend', rootPath: frontendRepo, isGitRepo: false }],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      project: { worktreeIsolationMode: string; secondaryRepos: Array<{ alias: string; isGitRepo: boolean }> };
    };
    expect(patched.project.worktreeIsolationMode).toBe('direct');
    expect(patched.project.secondaryRepos[0]?.alias).toBe('frontend');
    expect(patched.project.secondaryRepos[0]?.isGitRepo).toBe(true);

    // 在 direct 模式下创建任务：不建子目录 worktree，直接对原仓库计算 Git Diff
    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '直改联调任务',
        projectId: project.id,
        engineId: 'pi',
      }),
    });
    expect(taskRes.status).toBe(201);
    const { task } = (await taskRes.json()) as {
      task: { id: string; isGitRepo: boolean; targetDir: string; worktreePath: string | null };
    };
    expect(task.isGitRepo).toBe(true);
    expect(task.worktreePath).toBeNull();

    writeFileSync(path.join(backendRepo, 'index.ts'), 'export const v = 2;\n', 'utf8');
    const diff = await computeDiffSnapshot(task);
    expect(diff.isGitRepo).toBe(true);
    expect(diff.files.some((f) => f.path === 'index.ts' && f.status === 'modified')).toBe(true);
  });
});
