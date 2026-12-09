import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LandTaskRequest, LandTaskResponse, Task } from '@crewdesk/shared';

import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import type { MultiAgentOrchestrator } from '../orchestrator/multiOrchestrator.js';
import { TaskBusyError, TaskNotFoundError, type SingleAgentRunner } from '../orchestrator/singleRunner.js';
import { cleanupNonGitBaseline, computeDiffSnapshot, type DiffWatcherManager } from './diffWatcher.js';
import { cleanupTaskWorktree, execGit, shortTaskId, unlinkReusableDepSymlinks } from './worktreeManager.js';

/** 不满足代码落地前提（如非 Git 目录触发合回分支）-> HTTP 400。 */
export class LandingUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LandingUnsupportedError';
  }
}

/** 主仓库存在未提交改动导致保护性拦截 -> HTTP 409。 */
export class DirtyTargetWorkspaceError extends Error {
  constructor(message = '主工作区存在未提交改动，为避免覆盖请先暂存/提交或导出 .patch 补丁') {
    super(message);
    this.name = 'DirtyTargetWorkspaceError';
  }
}

/** `git apply --check` 发现补丁与主工作区冲突 -> HTTP 409。 */
export class LandingConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LandingConflictError';
  }
}

export interface CodeLandingDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  diffWatcher: DiffWatcherManager;
  singleRunner: SingleAgentRunner;
  multiOrchestrator: MultiAgentOrchestrator;
  patchesDir?: string;
}

const IGNORED_UNTRACKED_PREFIXES = ['.crewdesk/', 'node_modules/', '.venv/', '.pnpm-store/'];

export function resolvePatchesDir(explicitDir?: string): string {
  return (
    explicitDir ??
    process.env.CREWDESK_PATCHES_DIR ??
    path.join(os.homedir(), '.crewdesk', 'patches')
  );
}

function isIgnoredWorktreePath(relPath: string): boolean {
  const normalized = relPath.split(path.sep).join('/');
  return IGNORED_UNTRACKED_PREFIXES.some(
    (prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix),
  );
}

/** 把单个未跟踪新建文件拼装为严格符合 `git apply` 规范的 Unified Diff。 */
function formatUntrackedFilePatch(relPath: string, fileAbsPath: string): string {
  const buf = fs.readFileSync(fileAbsPath);
  // 若疑似二进制文件（含 NUL 字节），跳过直接作为空新文件处理或提示。
  if (buf.includes(0)) {
    return [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relPath}`,
      '',
    ].join('\n');
  }

  const content = buf.toString('utf8');
  if (content.length === 0) {
    return [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      'index 0000000..e69de29',
      '',
    ].join('\n');
  }

  const endsWithNewline = content.endsWith('\n');
  const rawLines = content.split('\n');
  if (endsWithNewline) rawLines.pop();

  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${rawLines.length} @@`,
  ];
  const body = rawLines.map((line) => `+${line}`);
  if (!endsWithNewline) {
    body.push('\\ No newline at end of file');
  }
  return [...header, ...body, ''].join('\n');
}

/**
 * 构建任务的完整补丁（已提交到任务分支的改动 + Worktree 未提交改动 + 未跟踪新文件）。
 *
 * 不变量：整个采集过程绝对只读，不创建临时 commit、不修改任何 Git 引用。
 */
export async function buildTaskUnifiedPatch(task: Task): Promise<string> {
  if (!task.isGitRepo || task.worktreePath === null) {
    const snapshot = await computeDiffSnapshot(task);
    return snapshot.files
      .map((file) => file.unifiedDiff.trimEnd())
      .filter((chunk) => chunk.length > 0)
      .join('\n')
      .concat(snapshot.files.length > 0 ? '\n' : '');
  }

  const worktreePath = task.worktreePath;
  if (!fs.existsSync(worktreePath)) {
    throw new LandingUnsupportedError(`任务 Worktree 不存在或已被清理: ${worktreePath}`);
  }

  // 解析主仓库当前 HEAD 与任务分支的公共祖先作为 diff 基准，兼顾单人未提交与多人分支已提交场景。
  const mainHead = await execGit(['rev-parse', 'HEAD'], task.targetDir);
  let baseRef = 'HEAD';
  if (mainHead.code === 0) {
    const mergeBase = await execGit(['merge-base', 'HEAD', mainHead.stdout.trim()], worktreePath);
    if (mergeBase.code === 0 && mergeBase.stdout.trim().length > 0) {
      baseRef = mergeBase.stdout.trim();
    }
  }

  const trackedDiff = await execGit(['diff', '--binary', '--full-index', baseRef], worktreePath);
  const chunks: string[] = [];
  if (trackedDiff.code === 0 && trackedDiff.stdout.trim().length > 0) {
    chunks.push(trackedDiff.stdout.trimEnd());
  }

  const untracked = await execGit(['ls-files', '--others', '--exclude-standard', '-z'], worktreePath);
  if (untracked.code === 0 && untracked.stdout.length > 0) {
    for (const relPath of untracked.stdout.split('\0')) {
      if (relPath.length === 0 || isIgnoredWorktreePath(relPath)) continue;
      const absPath = path.join(worktreePath, relPath);
      if (!fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) continue;
      const patch = formatUntrackedFilePatch(relPath.split(path.sep).join('/'), absPath).trimEnd();
      if (patch.length > 0) chunks.push(patch);
    }
  }

  return chunks.length === 0 ? '' : `${chunks.join('\n')}\n`;
}

/**
 * 安全代码落地执行器。
 *
 * 核心安全边界：
 * - 绝不自动执行 `git commit` 或 `git push`；
 * - 所有动作均为人工显式触发，`merge_uncommitted` 先做脏工作区拦截与 `git apply --check` 预检，
 *   确保冲突时对用户主仓库零副作用。
 */
export async function landTaskChanges(
  deps: CodeLandingDeps,
  taskId: string,
  req: LandTaskRequest,
): Promise<LandTaskResponse> {
  const { repos, eventBus, diffWatcher, singleRunner, multiOrchestrator } = deps;
  const task = repos.getTask(taskId);
  if (task === undefined) {
    throw new TaskNotFoundError(taskId);
  }

  const busyStatuses = new Set(['planning', 'running', 'merging', 'reviewing']);
  if (busyStatuses.has(task.status) && req.action !== 'discard') {
    throw new TaskBusyError(taskId);
  }

  if (req.action === 'discard') {
    await singleRunner.stopTask(taskId);
    await multiOrchestrator.stopTask(taskId);
    diffWatcher.unwatchTask(taskId);

    const oldBranch = task.branchName;
    if (task.isGitRepo) {
      await cleanupTaskWorktree(task);
    } else {
      cleanupNonGitBaseline(task.id);
    }

    const updated =
      repos.updateTask(task.id, {
        worktreePath: null,
        branchName: null,
        status: 'stopped',
        updatedAt: Date.now(),
      }) ?? task;

    eventBus.publish({
      taskId: task.id,
      nodeId: 'system',
      agentId: 'code-landing',
      type: 'task.landed',
      summary: oldBranch ? `已安全丢弃 Worktree 与分支 ${oldBranch}` : '已安全清理任务工作区',
      payload: { action: 'discard', branchName: oldBranch },
    });

    return {
      task: updated,
      action: 'discard',
      summary: oldBranch ? `已安全丢弃 Worktree 与分支 ${oldBranch}` : '已清理任务隔离快照',
      patchPath: null,
      patchContent: null,
      branchName: null,
    };
  }

  if (req.action === 'export_patch') {
    const patchContent = await buildTaskUnifiedPatch(task);
    const patchesDir = resolvePatchesDir(deps.patchesDir);
    fs.mkdirSync(patchesDir, { recursive: true });
    const patchPath = path.join(patchesDir, `task-${shortTaskId(task.id)}.patch`);
    fs.writeFileSync(patchPath, patchContent, 'utf8');

    eventBus.publish({
      taskId: task.id,
      nodeId: 'system',
      agentId: 'code-landing',
      type: 'task.landed',
      summary: `已导出补丁文件 ${path.basename(patchPath)}`,
      payload: { action: 'export_patch', patchPath, bytes: Buffer.byteLength(patchContent, 'utf8') },
    });

    return {
      task,
      action: 'export_patch',
      summary:
        patchContent.length === 0
          ? `当前无有效改动，已写出空补丁文件 ${patchPath}`
          : `已导出完整补丁文件至 ${patchPath}`,
      patchPath,
      patchContent,
      branchName: task.branchName,
    };
  }

  if (!task.isGitRepo || task.worktreePath === null) {
    throw new LandingUnsupportedError('当前任务所在目录不是 Git 仓库（Agent 改动已直接写在原目录中）');
  }

  if (req.action === 'keep_branch') {
    diffWatcher.unwatchTask(task.id);

    // 若 worktree 中存在未提交改动，绝不移除目录以免丢改动；仅在干净时移除 worktree 并保留分支。
    let removedCleanWorktree = false;
    if (fs.existsSync(task.worktreePath)) {
      const wtStatus = await execGit(['status', '--porcelain'], task.worktreePath);
      const repoRoot = task.targetDir;
      if (wtStatus.code === 0 && wtStatus.stdout.trim().length === 0) {
        unlinkReusableDepSymlinks(task.worktreePath);
        const rmRes = await execGit(['worktree', 'remove', '--force', task.worktreePath], repoRoot);
        removedCleanWorktree = rmRes.code === 0;
      }
    }

    const updated =
      repos.updateTask(task.id, {
        ...(removedCleanWorktree ? { worktreePath: null } : {}),
        status: task.status === 'idle' || task.status === 'completed' ? 'completed' : task.status,
        updatedAt: Date.now(),
      }) ?? task;

    const summary = removedCleanWorktree
      ? `已保留分支 ${task.branchName ?? ''} 并清理干净的 Worktree，可自行 git checkout / 提交`
      : `已保留分支 ${task.branchName ?? ''} 与 Worktree（含未提交改动，未执行自动提交）`;

    eventBus.publish({
      taskId: task.id,
      nodeId: 'system',
      agentId: 'code-landing',
      type: 'task.landed',
      summary,
      payload: { action: 'keep_branch', branchName: task.branchName, worktreeKept: !removedCleanWorktree },
    });

    return {
      task: updated,
      action: 'keep_branch',
      summary,
      patchPath: null,
      patchContent: null,
      branchName: task.branchName,
    };
  }

  // merge_uncommitted：将改动以“未提交状态”应用回主仓库工作区，方便用户在 IDE 亲自审阅再提交。
  const repoRoot = task.targetDir;
  if (!req.allowDirtyTarget) {
    const targetStatus = await execGit(['status', '--porcelain'], repoRoot);
    if (targetStatus.code === 0 && targetStatus.stdout.trim().length > 0) {
      throw new DirtyTargetWorkspaceError();
    }
  }

  const patchContent = await buildTaskUnifiedPatch(task);
  if (patchContent.trim().length === 0) {
    return {
      task,
      action: 'merge_uncommitted',
      summary: '任务分支与当前工作区均无新改动，主工作区无需变更',
      patchPath: null,
      patchContent: '',
      branchName: task.branchName,
    };
  }

  // 先做 --check 预检：一旦与主工作区存在冲突立即无副作用中止，避免留下一半 apply 脏文件。
  const checkRes = await execGit(['apply', '--check', '-'], repoRoot, patchContent);
  if (checkRes.code !== 0) {
    throw new LandingConflictError(
      `补丁与主工作区存在冲突，未修改任何文件：${checkRes.stderr.trim() || '请导出 .patch 手动合并'}`,
    );
  }

  const applyRes = await execGit(['apply', '-'], repoRoot, patchContent);
  if (applyRes.code !== 0) {
    throw new LandingConflictError(`应用补丁失败：${applyRes.stderr.trim() || applyRes.stdout.trim()}`);
  }

  diffWatcher.unwatchTask(task.id);
  const updated =
    repos.updateTask(task.id, {
      status: 'completed',
      updatedAt: Date.now(),
    }) ?? task;

  const summary = `已将改动合入主工作区 ${repoRoot}（保留为未提交状态，未自动 commit / push）`;
  eventBus.publish({
    taskId: task.id,
    nodeId: 'system',
    agentId: 'code-landing',
    type: 'task.landed',
    summary,
    payload: { action: 'merge_uncommitted', targetDir: repoRoot },
  });

  return {
    task: updated,
    action: 'merge_uncommitted',
    summary,
    patchPath: null,
    patchContent: null,
    branchName: task.branchName,
  };
}
