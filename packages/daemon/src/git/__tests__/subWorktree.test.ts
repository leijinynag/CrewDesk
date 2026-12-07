import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { prepareTaskWorkspace } from '../worktreeManager.js';
import {
  captureSubWorktreeDelta,
  cleanupSubWorktree,
  createWorkerSubWorktree,
  findFilesWithConflictMarkers,
  mergeWorkerDeltasIntoTask,
} from '../subWorktreeManager.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-subwt-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@crewdesk.local']);
  git(dir, ['config', 'user.name', 'CrewDesk Test']);
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: 'task-subwt',
    title: 'sub-worktree 测试',
    targetDir: '/tmp/crewdesk-subwt-placeholder',
    isGitRepo: false,
    worktreePath: null,
    branchName: null,
    orchestrationMode: 'multi',
    autoApprovePlan: false,
    defaultEngineId: 'pi',
    defaultModel: null,
    status: 'running',
    plan: null,
    multiAgentConfig: null,
    reviewResult: null,
    reportPath: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function prepareMainWorktree(repo: string, taskId: string): Promise<Task> {
  const prepared = await prepareTaskWorkspace(taskId, repo);
  return makeTask({
    id: taskId,
    targetDir: repo,
    isGitRepo: prepared.isGitRepo,
    worktreePath: prepared.worktreePath,
    branchName: prepared.branchName,
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('并行 Worker 子 Worktree 管理器', () => {
  it('两个并行 sub-worktree 修改不同文件并合入主 worktree，全程零 commit 且依赖软链安全', async () => {
    const repo = initRepo({
      'README.md': 'hello\n',
      'trackedA.ts': 'a1\n',
      'trackedB.ts': 'b1\n',
    });
    mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
    writeFileSync(path.join(repo, 'node_modules', 'dep.txt'), 'dep');

    const task = await prepareMainWorktree(repo, 'task-subwt-parallel');

    const handleA = await createWorkerSubWorktree(task, 'w1');
    const handleB = await createWorkerSubWorktree(task, 'w2');
    expect(lstatSync(path.join(handleA.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(lstatSync(path.join(handleB.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true);

    writeFileSync(path.join(handleA.worktreePath, 'trackedA.ts'), 'a1\na2\n');
    writeFileSync(path.join(handleA.worktreePath, 'new1.ts'), 'new1\n');
    writeFileSync(path.join(handleB.worktreePath, 'trackedB.ts'), 'b1\nb2\n');
    writeFileSync(path.join(handleB.worktreePath, 'new2.ts'), 'new2\n');

    const deltaA = await captureSubWorktreeDelta(handleA);
    const deltaB = await captureSubWorktreeDelta(handleB);

    const result = await mergeWorkerDeltasIntoTask(task, [deltaA, deltaB]);
    expect(result.ok).toBe(true);
    expect(result.conflictedFiles).toEqual([]);
    expect(result.mergedFiles).toEqual(expect.arrayContaining(['trackedA.ts', 'trackedB.ts', 'new1.ts', 'new2.ts']));

    expect(readFileSync(path.join(task.worktreePath!, 'trackedA.ts'), 'utf8')).toBe('a1\na2\n');
    expect(readFileSync(path.join(task.worktreePath!, 'trackedB.ts'), 'utf8')).toBe('b1\nb2\n');
    expect(readFileSync(path.join(task.worktreePath!, 'new1.ts'), 'utf8')).toBe('new1\n');
    expect(readFileSync(path.join(task.worktreePath!, 'new2.ts'), 'utf8')).toBe('new2\n');

    // 生产路径绝无自动 commit：主仓库 HEAD 仍只有初始化那一次提交。
    expect(git(repo, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');

    await cleanupSubWorktree(handleA);
    await cleanupSubWorktree(handleB);

    expect(existsSync(handleA.worktreePath)).toBe(false);
    expect(existsSync(handleB.worktreePath)).toBe(false);
    expect(existsSync(path.join(repo, 'node_modules', 'dep.txt'))).toBe(true);
  });

  it('Wave 2 的 sub-worktree 能继承 Wave 1 在主 worktree 的未提交新文件', async () => {
    const repo = initRepo({ 'README.md': 'hello\n' });
    const task = await prepareMainWorktree(repo, 'task-subwt-wave');

    // Wave 1 直接在主 worktree 产出未提交新文件 a.ts。
    writeFileSync(path.join(task.worktreePath!, 'a.ts'), 'a-content\n');

    const handle = await createWorkerSubWorktree(task, 'w2');
    expect(readFileSync(path.join(handle.worktreePath, 'a.ts'), 'utf8')).toBe('a-content\n');

    writeFileSync(path.join(handle.worktreePath, 'b.ts'), 'b-content\n');

    const delta = await captureSubWorktreeDelta(handle);
    const result = await mergeWorkerDeltasIntoTask(task, [delta]);

    expect(result.ok).toBe(true);
    expect(result.conflictedFiles).toEqual([]);
    expect(readFileSync(path.join(task.worktreePath!, 'a.ts'), 'utf8')).toBe('a-content\n');
    expect(readFileSync(path.join(task.worktreePath!, 'b.ts'), 'utf8')).toBe('b-content\n');
    expect(git(repo, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');

    await cleanupSubWorktree(handle);
  });

  it('两个并行 sub-worktree 同文件同行冲突与同名新文件冲突被准确检出', async () => {
    const repo = initRepo({
      'README.md': 'hello\n',
      'conflict.ts': 'line1\nline2\nline3\n',
    });
    const task = await prepareMainWorktree(repo, 'task-subwt-conflict');

    const handleA = await createWorkerSubWorktree(task, 'w1');
    const handleB = await createWorkerSubWorktree(task, 'w2');

    writeFileSync(path.join(handleA.worktreePath, 'conflict.ts'), 'line1\nA\nline3\n');
    writeFileSync(path.join(handleA.worktreePath, 'new.txt'), 'alpha\n');
    writeFileSync(path.join(handleB.worktreePath, 'conflict.ts'), 'line1\nB\nline3\n');
    writeFileSync(path.join(handleB.worktreePath, 'new.txt'), 'beta\n');

    const deltaA = await captureSubWorktreeDelta(handleA);
    const deltaB = await captureSubWorktreeDelta(handleB);

    const result = await mergeWorkerDeltasIntoTask(task, [deltaA, deltaB]);
    expect(result.ok).toBe(false);
    expect([...result.conflictedFiles].sort()).toEqual(['conflict.ts', 'new.txt']);

    const markers = await findFilesWithConflictMarkers(task.worktreePath!, result.conflictedFiles);
    expect([...markers].sort()).toEqual(['conflict.ts', 'new.txt']);
    expect(readFileSync(path.join(task.worktreePath!, 'conflict.ts'), 'utf8')).toContain('<<<<<<<');
    expect(readFileSync(path.join(task.worktreePath!, 'new.txt'), 'utf8')).toContain('<<<<<<<');

    await cleanupSubWorktree(handleA);
    await cleanupSubWorktree(handleB);
  });
});
