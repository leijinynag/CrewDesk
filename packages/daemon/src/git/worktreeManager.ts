import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { Task, WorktreeHooksConfig } from '@crewdesk/shared';

import {
  executeWorktreeHooks,
  resolveEffectiveWorktreeHooks,
  resolveSafeRelativePath,
  type WorktreeHooksExecutionResult,
} from './worktreeHooks.js';

/**
 * Git Worktree 隔离管理器。
 *
 * 为什么必须为每个任务创建独立 worktree 而不是直接在用户工作区改文件：
 * - 并行任务会在同一目录内交叉写文件，相互覆盖、`git status` 混成一团；
 * - 每个任务一个 worktree 后，Agent 的“改文件”被物理隔离，互不干扰；
 * - 用户主工作区始终干净，最终是否合并回主工作区由人工确认动作完成。
 */

/** 顶层依赖目录白名单：源目录存在时软链复用到 worktree，避免重复安装依赖。 */
export const REUSABLE_DEP_DIRS = ['node_modules', '.venv', '.pnpm-store'] as const;

export interface WorkspacePrepareResult {
  isGitRepo: boolean;
  worktreePath: string | null;
  branchName: string | null;
  effectiveCwd: string;
  hooksResult?: WorktreeHooksExecutionResult;
}

export interface GitRepoDetection {
  isGitRepo: boolean;
  repoRoot?: string;
  gitCommonDir?: string;
}

/** 目标目录不存在或不是目录时抛出，便于 HTTP 层映射为 400。 */
export class TargetDirectoryError extends Error {
  constructor(targetDir: string) {
    super(`目标目录不存在或不是目录: ${targetDir}`);
    this.name = 'TargetDirectoryError';
  }
}

export interface GitExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * 以 Promise 形式执行 git；返回退出码而非在非零退出时抛错，便于探测非 Git 仓库。
 *
 * 可选的 `input` 会写入子进程 stdin，供 `git apply` 等需要从管道读取补丁的场景复用。
 */
export function execGit(args: string[], cwd: string, input?: string): Promise<GitExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }

        const rawCode = (error as NodeJS.ErrnoException & { code?: number | string }).code;
        const code = typeof rawCode === 'number' ? rawCode : 1;
        resolve({
          code,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      },
    );

    if (input !== undefined) {
      child.stdin?.end(input);
    }
  });
}

/** 从 `--git-common-dir` 反推主仓库根目录（`.git` 的上一级）。 */
function repoRootFromCommonDir(gitCommonDir: string): string {
  // 普通仓库（含 worktree）的 common dir 就是主仓库 `.git` 目录，取其上一级即主仓库根。
  return path.dirname(path.resolve(gitCommonDir));
}

/**
 * 探测目录是否为 Git 仓库。
 *
 * 非 Git 仓库绝不抛错，统一折叠为 `{ isGitRepo: false }`，由调用方走普通工作区降级。
 */
export async function detectGitRepo(targetDir: string): Promise<GitRepoDetection> {
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new TargetDirectoryError(targetDir);
  }

  const [toplevel, commonDir] = await Promise.all([
    execGit(['rev-parse', '--show-toplevel'], targetDir),
    execGit(['rev-parse', '--git-common-dir'], targetDir),
  ]);

  if (toplevel.code !== 0 || commonDir.code !== 0) {
    return { isGitRepo: false };
  }

  const repoRoot = toplevel.stdout.trim();
  const gitCommonDir = path.resolve(targetDir, commonDir.stdout.trim());
  return { isGitRepo: true, repoRoot, gitCommonDir };
}

/** 把 taskId 压缩成安全的短标识，用于 worktree 目录与分支命名。 */
export function shortTaskId(taskId: string): string {
  return taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12);
}

/**
 * 幂等把 `.crewdesk/` 追加进主仓库的 `.git/info/exclude`。
 *
 * 为什么写 `.git/info/exclude` 而不是 `.gitignore`：
 * - `.gitignore` 是随仓库提交的可见文件，写它会污染用户提交内容并可能触发合并冲突；
 * - `.git/info/exclude` 只作用于当前本地仓库且不参与版本控制，能让 worktree 目录
 *   对 `git status` 完全隐身，同时绝不触碰用户主仓库的任何提交物。
 */
function appendCrewdeskToExclude(gitCommonDir: string): void {
  const infoDir = path.join(gitCommonDir, 'info');
  fs.mkdirSync(infoDir, { recursive: true });

  const excludePath = path.join(infoDir, 'exclude');
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  if (lines.includes('.crewdesk/')) return;

  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(excludePath, `${prefix}.crewdesk/\n`);
}

/**
 * 为任务准备隔离工作区。
 *
 * - Git 仓库：创建独立 worktree + 分支，并把顶层依赖目录软链复用进去；
 * - 非 Git 目录：优雅降级为普通工作区，`effectiveCwd` 指向原目录。
 */
export async function prepareTaskWorkspace(
  taskId: string,
  targetDir: string,
  options?: { dbHooks?: WorktreeHooksConfig | null; isolationMode?: 'direct' | 'worktree' },
): Promise<WorkspacePrepareResult> {
  const detection = await detectGitRepo(targetDir);

  if (!detection.isGitRepo) {
    return {
      isGitRepo: false,
      worktreePath: null,
      branchName: null,
      effectiveCwd: path.resolve(targetDir),
    };
  }

  const repoRoot = detection.repoRoot!;
  if (options?.isolationMode === 'direct') {
    return {
      isGitRepo: true,
      worktreePath: null,
      branchName: null,
      effectiveCwd: repoRoot,
    };
  }
  const gitCommonDir = detection.gitCommonDir!;
  const shortId = shortTaskId(taskId);
  const worktreePath = path.join(repoRoot, '.crewdesk', 'worktrees', `task-${shortId}`);
  const branchName = `cd/task-${shortId}`;

  appendCrewdeskToExclude(gitCommonDir);

  // 空仓库没有 HEAD，`git worktree add ... HEAD` 会失败；这里提前给出可读错误。
  const headCheck = await execGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
  if (headCheck.code !== 0) {
    throw new Error('Git 仓库尚无初始提交，无法创建 worktree');
  }

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  const addResult = await execGit(
    ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'],
    repoRoot,
  );
  if (addResult.code !== 0) {
    throw new Error(`创建 worktree 失败: ${addResult.stderr.trim() || addResult.stdout.trim()}`);
  }

  symlinkReusableDeps(repoRoot, worktreePath);

  const hookResolution = resolveEffectiveWorktreeHooks(repoRoot, options?.dbHooks);
  const hasHooks =
    hookResolution.effectiveHooks.copyFiles.length > 0 ||
    hookResolution.effectiveHooks.symlinkDirs.length > 0 ||
    hookResolution.effectiveHooks.setupCommands.length > 0;
  let hooksResult: WorktreeHooksExecutionResult | undefined;

  if (hasHooks || hookResolution.warnings.length > 0) {
    const execResult = await executeWorktreeHooks({
      repoRoot,
      worktreePath,
      branchName,
      hooks: hookResolution.effectiveHooks,
    });
    hooksResult = {
      ...execResult,
      warnings: [...hookResolution.warnings, ...execResult.warnings],
      executed: execResult.executed || hookResolution.warnings.length > 0,
    };
  }

  return {
    isGitRepo: true,
    worktreePath,
    branchName,
    effectiveCwd: worktreePath,
    ...(hooksResult === undefined ? {} : { hooksResult }),
  };
}

/** 将主仓库顶层的依赖目录软链复用到 worktree；失败仅警告，不阻塞主流程。 */
export function symlinkReusableDeps(repoRoot: string, worktreePath: string): void {
  for (const dep of REUSABLE_DEP_DIRS) {
    const src = path.join(repoRoot, dep);
    const dest = path.join(worktreePath, dep);

    if (!fs.existsSync(src)) continue;
    if (fs.existsSync(dest)) continue;

    try {
      fs.symlinkSync(src, dest, 'dir');
    } catch (error) {
      console.warn(`[worktreeManager] 软链复用 ${dep} 失败，跳过:`, error);
    }
  }
}

/**
 * 摘除 worktree 顶层由我们创建的依赖软链。
 *
 * 为什么只删符号链接本身、绝不递归删除目标：
 * - 这些链接指向主仓库真实的 `node_modules` / `.venv` / `.pnpm-store`；
 * - `git worktree remove` 会递归清理 worktree 目录，若让 git 顺着链接删除会把主仓库依赖一并删掉；
 * - 因此必须先在这里 `unlink` 掉链接，再让 git 安全移除剩余内容。
 */
export function unlinkReusableDepSymlinks(
  worktreePath: string,
  extraDirs: readonly string[] = [],
): void {
  const candidates: string[] = [];
  for (const dep of REUSABLE_DEP_DIRS) {
    candidates.push(path.join(worktreePath, dep));
  }
  for (const rel of extraDirs) {
    const safe = resolveSafeRelativePath(worktreePath, rel);
    if (safe !== null) candidates.push(safe);
  }

  for (const dest of candidates) {
    try {
      const stat = fs.lstatSync(dest);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(dest);
      }
    } catch {
      // 链接不存在或已移除，忽略。
    }
  }
}

/**
 * 清理任务 worktree 与分支。
 *
 * 为什么清理前必须先摘除我们创建的顶层软链：
 * - `git worktree remove` 会递归清理 worktree 目录；
 * - `node_modules` 等软链指向主仓库真实目录，若让 git 递归删除可能顺着链接误删主仓库依赖；
 * - 因此先显式摘除这些符号链接（只删链接本身，绝不删目标），再让 git 安全移除剩余内容。
 */
export async function cleanupTaskWorktree(
  task: Pick<Task, 'isGitRepo' | 'targetDir' | 'worktreePath' | 'branchName'>,
  options?: { extraSymlinkDirs?: string[] },
): Promise<void> {
  if (!task.isGitRepo || !task.worktreePath) return;

  // 反推主仓库根目录；worktree 可能已被删除，此时直接返回。
  const commonDir = await execGit(['rev-parse', '--git-common-dir'], task.worktreePath);
  if (commonDir.code !== 0) return;
  const repoRoot = repoRootFromCommonDir(commonDir.stdout.trim());

  const repoHooks = resolveEffectiveWorktreeHooks(repoRoot, null);
  const extraSymlinks = [
    ...repoHooks.effectiveHooks.symlinkDirs,
    ...(options?.extraSymlinkDirs ?? []),
  ];
  unlinkReusableDepSymlinks(task.worktreePath, extraSymlinks);

  await execGit(['worktree', 'remove', '--force', task.worktreePath], repoRoot);

  if (task.branchName) {
    // 分支可能已被其他流程删除，这里容错处理，绝不触碰主工作区。
    try {
      await execGit(['branch', '-D', task.branchName], repoRoot);
    } catch (error) {
      console.warn(`[worktreeManager] 删除分支 ${task.branchName} 失败（可能已删除）:`, error);
    }
  }
}
