import fs from 'node:fs';
import path from 'node:path';

import type {
  Project,
  ProjectGitBranch,
  ProjectGitInfo,
  ProjectGitRemote,
  ProjectGitWorktree,
  Task,
} from '@crewdesk/shared';

import type { CrewRepositories } from '../db/repositories.js';
import type { DiffWatcherManager } from './diffWatcher.js';
import { TaskBusyError } from '../orchestrator/singleRunner.js';
import { resolveEffectiveWorktreeHooks } from './worktreeHooks.js';
import { detectGitRepo, execGit, unlinkReusableDepSymlinks } from './worktreeManager.js';

/** 尝试清理非 CrewDesk 创建的隔离 Worktree（如主工作区或外部目录）-> HTTP 400。 */
export class UnsafeWorktreePruneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeWorktreePruneError';
  }
}

const BUSY_TASK_STATUSES = new Set(['planning', 'running', 'merging', 'reviewing']);

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isInsideDir(candidatePath: string, parentDir: string): boolean {
  const rel = path.relative(safeRealpath(parentDir), safeRealpath(candidatePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 解析 `git worktree list --porcelain` 输出为结构化列表。 */
function parseWorktreeListPorcelain(
  stdout: string,
  repoRoot: string,
  tasks: Task[],
): ProjectGitWorktree[] {
  const blocks = stdout
    .trim()
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);

  const taskByWt = new Map<string, Task>();
  for (const task of tasks) {
    if (task.worktreePath !== null) {
      taskByWt.set(safeRealpath(task.worktreePath), task);
    }
  }

  const realRepoRoot = safeRealpath(repoRoot);
  const crewWorktreesRoot = path.join(realRepoRoot, '.crewdesk', 'worktrees');
  const results: ProjectGitWorktree[] = [];

  for (const block of blocks) {
    let wtPath = '';
    let headSha = '';
    let branch: string | null = null;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        headSha = line.slice('HEAD '.length).trim().slice(0, 7);
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      }
    }
    if (wtPath.length === 0) continue;

    const resolvedWt = safeRealpath(wtPath);
    const isMain = resolvedWt === realRepoRoot;
    const isCrewWorktree = isInsideDir(resolvedWt, crewWorktreesRoot);
    const linked = taskByWt.get(resolvedWt);
    const isBusy = linked !== undefined && BUSY_TASK_STATUSES.has(linked.status);

    results.push({
      path: resolvedWt,
      branch,
      headSha,
      isMain,
      isCrewWorktree,
      linkedTaskId: linked?.id ?? null,
      linkedTaskTitle: linked?.title ?? null,
      canPrune: isCrewWorktree && !isBusy,
    });
  }

  return results;
}

/**
 * 采集项目的 Git 分支、Worktree 列表、脏状态以及 `.crewdesk.yaml` Hooks 信息。
 * 非 Git 目录优雅返回 `isGitRepo: false`，并仍返回本地 Hooks 配置状态。
 */
export async function inspectProjectGit(
  project: Project,
  tasks: Task[],
): Promise<ProjectGitInfo> {
  const dirExists = fs.existsSync(project.rootPath) && fs.statSync(project.rootPath).isDirectory();
  if (!dirExists) {
    return {
      projectId: project.id,
      isGitRepo: false,
      currentBranch: null,
      dirtyCount: 0,
      remotes: [],
      branches: [],
      worktrees: [],
      yamlHooksDetected: false,
      yamlHooksPath: null,
      effectiveHooks: project.worktreeHooks ?? {
        copyFiles: [],
        symlinkDirs: [],
        setupCommands: [],
        env: {},
      },
      hookWarnings: [`项目目录不存在: ${project.rootPath}`],
    };
  }

  const hooksInfo = resolveEffectiveWorktreeHooks(project.rootPath, project.worktreeHooks);
  const detection = await detectGitRepo(project.rootPath);
  if (!detection.isGitRepo) {
    return {
      projectId: project.id,
      isGitRepo: false,
      currentBranch: null,
      dirtyCount: 0,
      remotes: [],
      branches: [],
      worktrees: [],
      yamlHooksDetected: hooksInfo.yamlDetected,
      yamlHooksPath: hooksInfo.yamlPath,
      effectiveHooks: hooksInfo.effectiveHooks,
      hookWarnings: hooksInfo.warnings,
    };
  }

  const repoRoot = detection.repoRoot ?? project.rootPath;
  const [headRes, statusRes, remoteRes, branchRes, worktreeRes] = await Promise.all([
    execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
    execGit(['status', '--porcelain'], repoRoot),
    execGit(['remote', '-v'], repoRoot),
    execGit(['for-each-ref', '--format=%(refname:short)\t%(HEAD)', 'refs/heads/'], repoRoot),
    execGit(['worktree', 'list', '--porcelain'], repoRoot),
  ]);

  const currentBranch =
    headRes.code === 0 && headRes.stdout.trim().length > 0 ? headRes.stdout.trim() : null;
  const dirtyCount =
    statusRes.code === 0
      ? statusRes.stdout
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0).length
      : 0;

  const remoteMap = new Map<string, string>();
  if (remoteRes.code === 0) {
    for (const line of remoteRes.stdout.split(/\r?\n/)) {
      const match = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line.trim());
      if (match?.[1] && match[2] && !remoteMap.has(match[1])) {
        remoteMap.set(match[1], match[2]);
      }
    }
  }
  const remotes: ProjectGitRemote[] = [...remoteMap.entries()].map(([name, url]) => ({ name, url }));

  const taskByBranch = new Map<string, Task>();
  for (const task of tasks) {
    if (task.branchName !== null) taskByBranch.set(task.branchName, task);
  }

  const branches: ProjectGitBranch[] = [];
  if (branchRes.code === 0) {
    for (const line of branchRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trimEnd();
      if (trimmed.length === 0) continue;
      const [name, headFlag] = trimmed.split('\t');
      if (!name) continue;
      const linked = taskByBranch.get(name);
      branches.push({
        name,
        current: headFlag === '*' || name === currentBranch,
        isCrewBranch: name.startsWith('cd/task-'),
        linkedTaskId: linked?.id ?? null,
        linkedTaskTitle: linked?.title ?? null,
      });
    }
  }

  const worktrees =
    worktreeRes.code === 0 ? parseWorktreeListPorcelain(worktreeRes.stdout, repoRoot, tasks) : [];

  return {
    projectId: project.id,
    isGitRepo: true,
    currentBranch,
    dirtyCount,
    remotes,
    branches,
    worktrees,
    yamlHooksDetected: hooksInfo.yamlDetected,
    yamlHooksPath: hooksInfo.yamlPath,
    effectiveHooks: hooksInfo.effectiveHooks,
    hookWarnings: hooksInfo.warnings,
  };
}

/**
 * 安全清理位于 `<repoRoot>/.crewdesk/worktrees/` 下的孤立或已完成 CrewDesk Worktree。
 */
export async function pruneProjectCrewWorktree(
  deps: { repos: CrewRepositories; diffWatcher: DiffWatcherManager },
  project: Project,
  worktreePath: string,
  deleteBranch = true,
): Promise<{ prunedPath: string; deletedBranch: string | null }> {
  const detection = await detectGitRepo(project.rootPath);
  if (!detection.isGitRepo) {
    throw new UnsafeWorktreePruneError('该项目不是 Git 仓库');
  }

  const repoRoot = detection.repoRoot ?? project.rootPath;
  const crewRoot = path.join(repoRoot, '.crewdesk', 'worktrees');
  const resolvedTarget = safeRealpath(worktreePath);

  if (!isInsideDir(resolvedTarget, crewRoot)) {
    throw new UnsafeWorktreePruneError('仅允许清理位于 .crewdesk/worktrees/ 下的隔离 Worktree');
  }

  const tasks = deps.repos.listTasksByProject(project.id);
  const linked = tasks.find(
    (t) => t.worktreePath !== null && safeRealpath(t.worktreePath) === resolvedTarget,
  );
  if (linked !== undefined && BUSY_TASK_STATUSES.has(linked.status)) {
    throw new TaskBusyError(linked.id);
  }

  // 解析关联分支名以便随后清理 `cd/task-*` 分支。
  const wtList = await execGit(['worktree', 'list', '--porcelain'], repoRoot);
  const parsedList = wtList.code === 0 ? parseWorktreeListPorcelain(wtList.stdout, repoRoot, tasks) : [];
  const entry = parsedList.find((w) => w.path === resolvedTarget);

  if (linked !== undefined) {
    deps.diffWatcher.unwatchTask(linked.id);
  }

  const hooksInfo = resolveEffectiveWorktreeHooks(repoRoot, project.worktreeHooks);
  unlinkReusableDepSymlinks(resolvedTarget, hooksInfo.effectiveHooks.symlinkDirs);

  await execGit(['worktree', 'remove', '--force', resolvedTarget], repoRoot);
  await execGit(['worktree', 'prune'], repoRoot);

  let deletedBranch: string | null = null;
  const branchToRemove = entry?.branch ?? linked?.branchName ?? null;
  if (deleteBranch && branchToRemove !== null && branchToRemove.startsWith('cd/task-')) {
    const brRes = await execGit(['branch', '-D', branchToRemove], repoRoot);
    if (brRes.code === 0) {
      deletedBranch = branchToRemove;
    }
  }

  if (linked !== undefined) {
    deps.repos.updateTask(linked.id, {
      worktreePath: null,
      ...(deletedBranch !== null ? { branchName: null } : {}),
      updatedAt: Date.now(),
    });
  }

  return { prunedPath: resolvedTarget, deletedBranch };
}
