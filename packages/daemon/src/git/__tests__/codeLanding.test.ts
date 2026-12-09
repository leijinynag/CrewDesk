import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LandTaskResponse, Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempRepo(withDeps = false): string {
  const dir = makeTempDir('crewdesk-land-repo-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'app.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
  if (withDeps) {
    mkdirSync(path.join(dir, 'node_modules', 'demo-pkg'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
  }
  execFileSync('git', ['add', 'app.ts'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

async function createServer(patchesDir: string): Promise<DaemonServerHandle> {
  const handle = await startDaemonServer({
    port: 0,
    dbPath: ':memory:',
    patchesDir,
    heartbeatIntervalMs: 60_000,
  });
  handles.push(handle);
  return handle;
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

describe('CodeLanding 安全代码落地接口（绝不自动 commit/push）', () => {
  it('merge_uncommitted 合入已提交分支改动 + 未提交改动 + 未跟踪新文件回主工作区且零自动 commit', async () => {
    const repoDir = createTempRepo();
    const patchesDir = makeTempDir('crewdesk-patches-');
    const handle = await createServer(patchesDir);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const initialHeadCount = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Merge Uncommitted', targetDir: repoDir, engineId: 'pi' }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    // 在 worktree 中模拟一次分支 commit + 一次未提交修改 + 一个全新未跟踪文件。
    writeFileSync(path.join(task.worktreePath!, 'committed.ts'), 'export const c = 3;\n', 'utf8');
    execFileSync('git', ['add', 'committed.ts'], { cwd: task.worktreePath! });
    execFileSync('git', ['-c', 'user.email=w@t.com', '-c', 'user.name=W', 'commit', '-q', '-m', 'worker'], {
      cwd: task.worktreePath!,
    });
    writeFileSync(path.join(task.worktreePath!, 'app.ts'), 'export const a = 10;\nexport const b = 2;\n', 'utf8');
    writeFileSync(path.join(task.worktreePath!, 'brand_new.ts'), 'export const fresh = true;\n', 'utf8');

    const landRes = await fetch(`${baseUrl}/api/tasks/${task.id}/land`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge_uncommitted' }),
    });
    expect(landRes.status).toBe(200);
    const body = (await landRes.json()) as LandTaskResponse;
    expect(body.action).toBe('merge_uncommitted');

    // 主工作区收到全部 3 项改动，且保持未提交状态，HEAD 提交数未增加。
    expect(readFileSync(path.join(repoDir, 'committed.ts'), 'utf8')).toContain('export const c = 3;');
    expect(readFileSync(path.join(repoDir, 'app.ts'), 'utf8')).toContain('export const a = 10;');
    expect(readFileSync(path.join(repoDir, 'brand_new.ts'), 'utf8')).toContain('export const fresh = true;');
    const afterHeadCount = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();
    expect(afterHeadCount).toBe(initialHeadCount);
  });

  it('负向保护：主工作区脏或补丁冲突时返回 409 且对主工作区零污染', async () => {
    const repoDir = createTempRepo();
    const patchesDir = makeTempDir('crewdesk-patches-conflict-');
    const handle = await createServer(patchesDir);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '冲突拦截', targetDir: repoDir, engineId: 'pi' }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    writeFileSync(path.join(task.worktreePath!, 'app.ts'), 'export const a = 999;\nexport const b = 2;\n', 'utf8');
    // 人为制造主工作区未提交的同位置改动。
    writeFileSync(path.join(repoDir, 'app.ts'), 'export const a = 555;\nexport const b = 2;\n', 'utf8');

    // 1. 默认拦截脏工作区 -> 409
    const dirtyRes = await fetch(`${baseUrl}/api/tasks/${task.id}/land`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge_uncommitted' }),
    });
    expect(dirtyRes.status).toBe(409);

    // 2. 即使 allowDirtyTarget=true，git apply --check 发现冲突也必须无副作用拦截 -> 409
    const conflictRes = await fetch(`${baseUrl}/api/tasks/${task.id}/land`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge_uncommitted', allowDirtyTarget: true }),
    });
    expect(conflictRes.status).toBe(409);
    expect(readFileSync(path.join(repoDir, 'app.ts'), 'utf8')).toContain('export const a = 555;');
  });

  it('export_patch、keep_branch 与 discard 全部安全可控，且 discard 不误删主仓库依赖', async () => {
    const repoDir = createTempRepo(true);
    const patchesDir = makeTempDir('crewdesk-patches-export-');
    const handle = await createServer(patchesDir);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '导出与清理', targetDir: repoDir, engineId: 'pi' }),
    });
    const { task } = (await createRes.json()) as { task: Task };
    writeFileSync(path.join(task.worktreePath!, 'extra.ts'), 'export const e = 5;\n', 'utf8');

    // 1. export_patch
    const patchRes = await fetch(`${baseUrl}/api/tasks/${task.id}/land`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'export_patch' }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as LandTaskResponse;
    expect(patchBody.patchPath).toBeTruthy();
    expect(existsSync(patchBody.patchPath!)).toBe(true);
    expect(patchBody.patchContent).toContain('extra.ts');
    // 验证导出的补丁可通过真实 git apply --check
    execFileSync('git', ['apply', '--check', patchBody.patchPath!], { cwd: repoDir });

    // 2. keep_branch（绝不自动提交未保存改动，分支与改动均保留）
    const keepRes = await fetch(`${baseUrl}/api/tasks/${task.id}/land`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'keep_branch' }),
    });
    expect(keepRes.status).toBe(200);
    const keepBody = (await keepRes.json()) as LandTaskResponse;
    expect(keepBody.branchName).toBe(task.branchName);
    const branches = execFileSync('git', ['branch', '--list', task.branchName!], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    expect(branches).toContain(task.branchName!);

    // 3. discard（安全移除 worktree 与分支，但主仓库 node_modules 必须完好）
    const discardRes = await fetch(`${baseUrl}/api/tasks/${task.id}/land`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'discard' }),
    });
    expect(discardRes.status).toBe(200);
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(existsSync(path.join(repoDir, 'node_modules', 'demo-pkg', 'index.js'))).toBe(true);
    const afterBranches = execFileSync('git', ['branch', '--list', task.branchName!], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    expect(afterBranches.trim()).toBe('');
  });
});
