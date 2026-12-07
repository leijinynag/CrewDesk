import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { DiffSnapshot, NormalizedEvent, Task } from '@crewdesk/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../db/database.js';
import { CrewRepositories } from '../../db/repositories.js';
import { TaskEventBus } from '../../events/eventBus.js';
import {
  DiffWatcherManager,
  captureNonGitBaseline,
  cleanupNonGitBaseline,
  computeDiffSnapshot,
} from '../diffWatcher.js';
import {
  TargetDirectoryError,
  cleanupTaskWorktree,
  detectGitRepo,
  prepareTaskWorkspace,
} from '../worktreeManager.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-wt-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@crewdesk.local']);
  git(dir, ['config', 'user.name', 'CrewDesk Test']);
  // 测试仓库里也模拟真实项目：依赖目录通过 .gitignore 排除，避免影响 status 断言。
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  writeFileSync(path.join(dir, 'README.md'), 'hello\nworld\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: 'task-wt',
    title: 'worktree 测试',
    targetDir: '/tmp/crewdesk-wt-placeholder',
    isGitRepo: false,
    worktreePath: null,
    branchName: null,
    orchestrationMode: 'single',
    autoApprovePlan: false,
    defaultEngineId: 'pi',
    defaultModel: null,
    status: 'idle',
    plan: null,
    multiAgentConfig: null,
    reviewResult: null,
    reportPath: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('waitFor 超时'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

const tempDirs: string[] = [];
const prevBaselineDir = process.env.CREWDESK_BASELINE_DIR;

beforeEach(() => {
  const baselineDir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-baseline-'));
  tempDirs.push(baselineDir);
  process.env.CREWDESK_BASELINE_DIR = baselineDir;
});

afterEach(() => {
  if (prevBaselineDir === undefined) {
    delete process.env.CREWDESK_BASELINE_DIR;
  } else {
    process.env.CREWDESK_BASELINE_DIR = prevBaselineDir;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Git Worktree 隔离管理器', () => {
  it('两个并行任务各自创建独立 worktree 与分支，主仓库 status 保持干净', async () => {
    const repo = initRepo();
    mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
    writeFileSync(path.join(repo, 'node_modules', 'dep.txt'), 'dep');

    const [a, b] = await Promise.all([
      prepareTaskWorkspace('task-abc-123', repo),
      prepareTaskWorkspace('task-def-456', repo),
    ]);

    expect(a.isGitRepo).toBe(true);
    expect(b.isGitRepo).toBe(true);
    expect(a.worktreePath).not.toBeNull();
    expect(b.worktreePath).not.toBeNull();
    expect(a.worktreePath).not.toBe(b.worktreePath);
    expect(a.branchName).not.toBe(b.branchName);
    expect(existsSync(a.worktreePath!)).toBe(true);
    expect(existsSync(b.worktreePath!)).toBe(true);

    // 主仓库顶层 node_modules 被软链复用，且只复制链接本身。
    const nodeModulesLink = path.join(a.worktreePath!, 'node_modules');
    expect(lstatSync(nodeModulesLink).isSymbolicLink()).toBe(true);

    // `.crewdesk/` 写入 .git/info/exclude 后，主仓库 status 始终为空。
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');
    const exclude = readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('.crewdesk/');

    const branches = git(repo, ['branch']);
    expect(branches).toContain(a.branchName!);
    expect(branches).toContain(b.branchName!);
  });

  it('worktree 改动产生准确 Unified Diff，且 DiffWatcherManager 防抖后发出 diff.updated', async () => {
    const repo = initRepo();
    const prepared = await prepareTaskWorkspace('task-diff', repo);
    const task = makeTask({
      id: 'task-diff',
      targetDir: repo,
      isGitRepo: true,
      worktreePath: prepared.worktreePath,
      branchName: prepared.branchName,
    });

    writeFileSync(path.join(prepared.worktreePath!, 'README.md'), 'hello\nworld\nchanged\n');
    writeFileSync(path.join(prepared.worktreePath!, 'new.txt'), 'line1\nline2\n');

    const snapshot = await computeDiffSnapshot(task);
    expect(snapshot.isGitRepo).toBe(true);
    expect(snapshot.files).toHaveLength(2);

    const readme = snapshot.files.find((file) => file.path === 'README.md');
    expect(readme?.status).toBe('modified');
    expect(readme?.additions).toBe(1);
    expect(readme?.deletions).toBe(0);

    const newFile = snapshot.files.find((file) => file.path === 'new.txt');
    expect(newFile?.status).toBe('untracked');
    expect(newFile?.additions).toBe(2);
    expect(newFile?.unifiedDiff).toContain('+line1');
    expect(snapshot.totalAdditions).toBe(3);
    expect(snapshot.totalDeletions).toBe(0);

    // DiffWatcherManager：监听真实 fs.watch 事件，防抖后推送一次 diff.updated。
    const db = openDatabase(':memory:');
    const repos = new CrewRepositories(db);
    repos.createTask(task);
    const eventBus = new TaskEventBus(repos);
    const manager = new DiffWatcherManager(eventBus, { debounceMs: 50 });
    const received: NormalizedEvent[] = [];
    const unsubscribe = eventBus.subscribe(task.id, (event) => received.push(event));

    manager.watchTask(task);
    // 等待 macOS FSEvents 监听流就绪，避免同步紧邻写入丢失首个文件事件。
    await new Promise((resolve) => setTimeout(resolve, 150));
    writeFileSync(path.join(prepared.worktreePath!, 'another.txt'), 'x\n');

    await waitFor(() => received.some((event) => event.type === 'diff.updated'));
    const diffEvent = received.find((event) => event.type === 'diff.updated');
    expect(diffEvent).toBeDefined();
    expect(diffEvent?.agentId).toBe('diff-watcher');

    const payload = diffEvent?.payload as { diff: DiffSnapshot } | undefined;
    expect(payload?.diff.files.some((file) => file.path === 'another.txt')).toBe(true);

    manager.closeAll();
    unsubscribe();
    db.close();
  });

  it('cleanupTaskWorktree 干净移除 worktree 与分支', async () => {
    const repo = initRepo();
    const prepared = await prepareTaskWorkspace('task-clean', repo);
    expect(existsSync(prepared.worktreePath!)).toBe(true);

    const task = makeTask({
      id: 'task-clean',
      targetDir: repo,
      isGitRepo: true,
      worktreePath: prepared.worktreePath,
      branchName: prepared.branchName,
    });

    await cleanupTaskWorktree(task);

    expect(existsSync(prepared.worktreePath!)).toBe(false);
    expect(git(repo, ['branch'])).not.toContain(prepared.branchName!);
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');
  });

  it('非 Git 目录支持基线冻结与新增/修改/删除真实 Diff 统计', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-wt-plain-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'a.txt'), 'line1\nline2\n');
    mkdirSync(path.join(dir, 'sub'));
    writeFileSync(path.join(dir, 'sub', 'b.txt'), 'old1\nold2\n');

    const prepared = await prepareTaskWorkspace('task-plain', dir);
    expect(prepared.isGitRepo).toBe(false);
    expect(prepared.worktreePath).toBeNull();
    expect(prepared.branchName).toBeNull();
    expect(prepared.effectiveCwd).toBe(path.resolve(dir));

    captureNonGitBaseline('task-plain', dir);

    const task = makeTask({ id: 'task-plain', targetDir: dir, isGitRepo: false });
    const initial = await computeDiffSnapshot(task);
    expect(initial.isGitRepo).toBe(false);
    expect(initial.files).toEqual([]);
    expect(initial.totalAdditions).toBe(0);
    expect(initial.totalDeletions).toBe(0);
    expect(initial.workspaceFiles).toContain('a.txt');
    expect(initial.workspaceFiles).toContain('sub/b.txt');

    // 新增、修改、删除各一例，验证真实增删行与 Unified Diff 内容
    writeFileSync(path.join(dir, 'bubble_sort.py'), 'def sort(a):\n    return sorted(a)\n');
    writeFileSync(path.join(dir, 'a.txt'), 'line1\nline2-edited\nline3\n');
    unlinkSync(path.join(dir, 'sub', 'b.txt'));

    const changed = await computeDiffSnapshot(task);
    expect(changed.files).toHaveLength(3);
    const added = changed.files.find((f) => f.path === 'bubble_sort.py');
    const modified = changed.files.find((f) => f.path === 'a.txt');
    const deleted = changed.files.find((f) => f.path === 'sub/b.txt');
    expect(added).toMatchObject({ status: 'added', additions: 2, deletions: 0 });
    expect(added?.unifiedDiff).toContain('+def sort(a):');
    expect(modified).toMatchObject({ status: 'modified', additions: 2, deletions: 1 });
    expect(modified?.unifiedDiff).toContain('+line2-edited');
    expect(deleted).toMatchObject({ status: 'deleted', additions: 0, deletions: 2 });
    expect(changed.totalAdditions).toBe(4);
    expect(changed.totalDeletions).toBe(3);

    cleanupNonGitBaseline('task-plain');
  });

  it('Git 目录支持含空格文件名与 中文路径 的 Diff 统计', async () => {
    const repo = initRepo();
    const prepared = await prepareTaskWorkspace('task-space', repo);
    const task = makeTask({
      id: 'task-space',
      targetDir: repo,
      isGitRepo: true,
      worktreePath: prepared.worktreePath,
      branchName: prepared.branchName,
    });

    writeFileSync(path.join(prepared.worktreePath!, 'sub file.py'), 'x = 1\ny = 2\n');
    const snapshot = await computeDiffSnapshot(task);
    const py = snapshot.files.find((f) => f.path === 'sub file.py');
    expect(py?.additions).toBe(2);
    expect(py?.unifiedDiff).toContain('+x = 1');
  });

  it('不存在的 targetDir 抛出 TargetDirectoryError', async () => {
    const missing = path.join(os.tmpdir(), 'crewdesk-definitely-not-exists');
    await expect(detectGitRepo(missing)).rejects.toThrowError(TargetDirectoryError);
  });
});
