import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Task, WorktreeHooksConfig } from '@crewdesk/shared';

import {
  executeWorktreeHooks,
  resolveEffectiveWorktreeHooks,
} from './worktreeHooks.js';

import {
  REUSABLE_DEP_DIRS,
  detectGitRepo,
  execGit,
  shortTaskId,
  symlinkReusableDeps,
  unlinkReusableDepSymlinks,
} from './worktreeManager.js';

/**
 * 并行 Worker 子 Worktree 管理器。
 *
 * 为什么同层并行 Worker 必须各用一个 sub-worktree：
 * - 并行 Worker 若直接写任务主 worktree，会互相覆盖、`git status` 混成一团，无法区分谁的产出；
 * - 每个 Worker 物理隔离后，完工时再按 Worker 维度提取增量，统一三方合并回主 worktree。
 *
 * 为什么全程零 `git commit`：
 * - 本仓库不变量严禁自动提交；sub-worktree 只是工作区隔离容器，分支仅作为 worktree 载体；
 * - 所有产出都以“补丁 / 文件内容”形式人工确认后合入主工作区，绝不产生自动提交。
 */

/** 子 Worktree 句柄：记录工作区位置、分支名与开工时的基线指纹。 */
export interface SubWorktreeHandle {
  subtaskId: string;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baselineHashes: Map<string, string>;
  extraSymlinkDirs?: string[];
}

/** 单个 Worker 相对其 sub-worktree 基线的产出增量。 */
export interface WorkerDelta {
  subtaskId: string;
  trackedPatch: string;
  trackedFiles: string[];
  addedFiles: Array<{ path: string; content: Buffer }>;
  deletedFiles: string[];
}

/** 多 Worker 增量合并结果。 */
export interface MergeWorkersResult {
  ok: boolean;
  mergedFiles: string[];
  conflictedFiles: string[];
}

/** `git status --porcelain=v1 -uall` 单行解析结果。 */
interface PorcelainEntry {
  x: string;
  y: string;
  filePath: string;
}

/** 删除文件在 baselineHashes 中的哨兵值：表示基线时该文件已不存在。 */
const DELETED_HASH = '<deleted>';

/**
 * 保存每个 sub-worktree 开工时的文件内容（仅对已存在文件）。
 *
 * 为什么要在哈希之外再存内容：`captureSubWorktreeDelta` 需要为“基线已修改、本 Worker
 * 又继续修改”的已追踪文件生成“基线 -> 当前”的干净补丁，避免把前置 Wave 的改动再次套回主 worktree。
 */
const baselineContents = new WeakMap<SubWorktreeHandle, Map<string, Buffer>>();

function normalizePath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function isIgnoredWorkerPath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (normalized === '.crewdesk' || normalized.startsWith('.crewdesk/')) {
    return true;
  }

  const topLevel = normalized.split('/')[0] ?? '';
  return (REUSABLE_DEP_DIRS as readonly string[]).includes(topLevel);
}

/** 解析 porcelain 单行；忽略重命名箭头左侧旧路径，统一取右侧新路径。 */
function parsePorcelainLine(line: string): PorcelainEntry | null {
  if (line.length < 4) return null;

  const x = line[0] ?? '';
  const y = line[1] ?? '';
  let filePath = line.slice(3);

  const arrowIndex = filePath.indexOf(' -> ');
  if (arrowIndex >= 0) {
    filePath = filePath.slice(arrowIndex + 4);
  }
  filePath = filePath.trim();
  if (filePath.length === 0) return null;

  return { x, y, filePath: normalizePath(filePath) };
}

/** 列出 worktree 中所有变更（含未跟踪）文件，忽略 `.crewdesk/` 与顶层依赖软链。 */
async function listChangedEntries(worktreePath: string): Promise<PorcelainEntry[]> {
  const status = await execGit(['status', '--porcelain=v1', '-uall'], worktreePath);
  if (status.code !== 0) return [];

  return status.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .map(parsePorcelainLine)
    .filter((entry): entry is PorcelainEntry => entry !== null)
    .filter((entry) => !isIgnoredWorkerPath(entry.filePath));
}

function hashPath(worktreePath: string, filePath: string): string {
  const absolute = path.join(worktreePath, filePath);
  if (!fs.existsSync(absolute) || fs.statSync(absolute).isDirectory()) {
    return DELETED_HASH;
  }

  const content = fs.readFileSync(absolute);
  return crypto.createHash('sha256').update(content).digest('hex');
}

function readPathContent(worktreePath: string, filePath: string): Buffer | null {
  const absolute = path.join(worktreePath, filePath);
  if (!fs.existsSync(absolute) || fs.statSync(absolute).isDirectory()) {
    return null;
  }
  return fs.readFileSync(absolute);
}

/** 计算 sub-worktree 开工时的基线指纹（已变更 / 未跟踪文件）。 */
async function computeBaselineHashes(worktreePath: string): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const entry of await listChangedEntries(worktreePath)) {
    hashes.set(entry.filePath, hashPath(worktreePath, entry.filePath));
  }
  return hashes;
}

/** 记录基线文件内容，供干净补丁生成使用。 */
async function computeBaselineContents(worktreePath: string): Promise<Map<string, Buffer>> {
  const contents = new Map<string, Buffer>();
  for (const entry of await listChangedEntries(worktreePath)) {
    const content = readPathContent(worktreePath, entry.filePath);
    if (content !== null) {
      contents.set(entry.filePath, content);
    }
  }
  return contents;
}

/** 为 sub-worktree / 分支名生成安全 slug。 */
function slugify(input: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 24) : 'sub';
}

/**
 * 把任务主 worktree 中尚未提交的 Wave 状态继承到 sub-worktree。
 *
 * 为什么必须继承：
 * - Wave 1 合并回主 worktree 后没有任何 commit，HEAD 仍指向最初提交；
 * - Wave 2 的 sub-worktree 若从 `task.branchName`（即 HEAD）创建，会丢失 Wave 1 产出；
 * - 因此需要把主 worktree 的 tracked diff 通过 `git apply` 重放，并把未跟踪文件复制过去。
 */
async function inheritUncommittedState(baseWorkspaceDir: string, destWorktreePath: string): Promise<void> {
  const entries = await listChangedEntries(baseWorkspaceDir);
  if (entries.length === 0) return;

  const trackedDiff = await execGit(['diff', 'HEAD', '--binary'], baseWorkspaceDir);
  if (trackedDiff.code !== 0) {
    throw new Error(`读取基础工作区未提交 diff 失败: ${trackedDiff.stderr.trim() || trackedDiff.stdout.trim()}`);
  }

  if (trackedDiff.stdout.trim().length > 0) {
    const applyResult = await execGit(['apply', '--whitespace=nowarn'], destWorktreePath, trackedDiff.stdout);
    if (applyResult.code !== 0) {
      throw new Error(`继承前置 Wave 已追踪改动失败: ${applyResult.stderr.trim() || applyResult.stdout.trim()}`);
    }
  }

  for (const entry of entries) {
    if (entry.x !== '?' || entry.y !== '?') continue;

    const source = path.join(baseWorkspaceDir, entry.filePath);
    const target = path.join(destWorktreePath, entry.filePath);
    if (!fs.existsSync(source) || fs.statSync(source).isDirectory()) continue;

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}

/**
 * 生成“基线 -> 当前”的干净补丁。
 *
 * 为什么需要干净补丁：`git diff HEAD` 会把前置 Wave 的未提交改动也包含进去；主 worktree
 * 已经拥有那些改动，若再套用会因 preimage 不匹配而失败。因此这里用 `git diff --no-index`
 * 以基线内容与当前内容直接生成仅包含本 Worker 增量的补丁。
 */
async function buildCleanPatch(worktreePath: string, filePath: string, baseline: Buffer): Promise<string | null> {
  const current = readPathContent(worktreePath, filePath);
  if (current === null || current.equals(baseline)) return null;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crewdesk-clean-patch-'));
  try {
    const baseGitPath = `a/${filePath}`;
    const currentGitPath = `b/${filePath}`;
    const baseAbs = path.join(tmpRoot, 'a', ...filePath.split('/'));
    const currentAbs = path.join(tmpRoot, 'b', ...filePath.split('/'));

    fs.mkdirSync(path.dirname(baseAbs), { recursive: true });
    fs.mkdirSync(path.dirname(currentAbs), { recursive: true });
    fs.writeFileSync(baseAbs, baseline);
    fs.writeFileSync(currentAbs, current);

    const diff = await execGit(['diff', '--no-index', '--no-prefix', '--', baseGitPath, currentGitPath], tmpRoot);
    // `git diff --no-index` 在存在差异时返回 1，这是预期结果而非错误。
    if (diff.code !== 0 && diff.code !== 1) return null;
    return diff.stdout.length > 0 ? diff.stdout : null;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * 为并行 Worker 创建隔离 sub-worktree。
 *
 * 不变量：
 * - 仅 Git 仓库任务可创建，且 `task.worktreePath` / `task.branchName` 必须已就绪；
 * - sub-worktree 创建后立即软链复用顶层依赖，并继承主 worktree 的前置 Wave 未提交状态；
 * - 返回的 `baselineHashes` 用于完工时精确剥离前置 Wave 改动，只提取本 Worker 自己的增量。
 */
export async function createWorkerSubWorktree(
  task: Task,
  subtaskId: string,
  options?: { dbHooks?: WorktreeHooksConfig | null; targetRepoDir?: string },
): Promise<SubWorktreeHandle> {
  const probeDir = options?.targetRepoDir ?? task.targetDir;
  const detection = await detectGitRepo(probeDir);
  if (!detection.isGitRepo) {
    throw new Error(`目标目录不是 Git 仓库，无法创建子 Worktree: ${probeDir}`);
  }

  const repoRoot = detection.repoRoot!;
  const baseWorkspaceDir =
    options?.targetRepoDir !== undefined
      ? repoRoot
      : (task.worktreePath ?? repoRoot);
  const baseBranchRef =
    options?.targetRepoDir !== undefined
      ? 'HEAD'
      : (task.branchName ?? 'HEAD');

  const shortId = shortTaskId(task.id);
  const subSlug = slugify(subtaskId);
  const rand4 = crypto.randomBytes(2).toString('hex');
  const worktreePath = path.join(
    repoRoot,
    '.crewdesk',
    'worktrees',
    `task-${shortId}-${subSlug}-${rand4}`,
  );
  const branchName = `cd/task-${shortId}-${subSlug}-${rand4}`;

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  const addResult = await execGit(
    ['worktree', 'add', '-b', branchName, worktreePath, baseBranchRef],
    repoRoot,
  );
  if (addResult.code !== 0) {
    throw new Error(`创建子 Worktree 失败: ${addResult.stderr.trim() || addResult.stdout.trim()}`);
  }

  symlinkReusableDeps(repoRoot, worktreePath);

  const hookResolution = resolveEffectiveWorktreeHooks(repoRoot, options?.dbHooks);
  if (
    hookResolution.effectiveHooks.copyFiles.length > 0 ||
    hookResolution.effectiveHooks.symlinkDirs.length > 0 ||
    hookResolution.effectiveHooks.setupCommands.length > 0
  ) {
    await executeWorktreeHooks({
      repoRoot,
      worktreePath,
      branchName,
      hooks: hookResolution.effectiveHooks,
    });
  }

  await inheritUncommittedState(baseWorkspaceDir, worktreePath);

  const baselineHashes = await computeBaselineHashes(worktreePath);
  const handle: SubWorktreeHandle = {
    subtaskId,
    repoRoot,
    worktreePath,
    branchName,
    baselineHashes,
    extraSymlinkDirs: hookResolution.effectiveHooks.symlinkDirs,
  };
  baselineContents.set(handle, await computeBaselineContents(worktreePath));
  return handle;
}

/** 列出当前处于未合并（unmerged）状态的文件。 */
async function listUnmergedFiles(worktreePath: string): Promise<string[]> {
  const result = await execGit(['diff', '--name-only', '--diff-filter=U'], worktreePath);
  if (result.code !== 0) return [];

  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map(normalizePath)
    .filter((filePath) => !isIgnoredWorkerPath(filePath));
}

/**
 * 提取单个 Worker 在 sub-worktree 中相对基线的增量。
 *
 * 为什么必须对比 baselineHashes：
 * - sub-worktree 继承了前置 Wave 的未提交状态，若不加过滤会把前人的产出再次合入主 worktree；
 * - 只有“当前哈希 != 基线哈希”的文件才是本 Worker 真正新增 / 修改 / 删除的内容。
 */
export async function captureSubWorktreeDelta(handle: SubWorktreeHandle): Promise<WorkerDelta> {
  const entries = await listChangedEntries(handle.worktreePath);
  const currentEntries = new Map(entries.map((entry) => [entry.filePath, entry]));
  const baseline = handle.baselineHashes;
  const contents = baselineContents.get(handle);

  const trackedFiles: string[] = [];
  const addedFiles: WorkerDelta['addedFiles'] = [];
  const deletedFiles: string[] = [];
  const cleanPatches: string[] = [];
  const headDiffFiles: string[] = [];

  const candidatePaths = new Set([...baseline.keys(), ...currentEntries.keys()]);
  for (const filePath of candidatePaths) {
    const baselineHash = baseline.get(filePath);
    const currentHash = hashPath(handle.worktreePath, filePath);

    if (baselineHash !== undefined && baselineHash === currentHash) {
      continue;
    }

    const exists = currentHash !== DELETED_HASH;
    if (!exists) {
      deletedFiles.push(filePath);
      continue;
    }

    const entry = currentEntries.get(filePath);
    const isUntracked = entry !== undefined && entry.x === '?' && entry.y === '?';
    if (isUntracked) {
      const content = readPathContent(handle.worktreePath, filePath);
      if (content !== null) {
        addedFiles.push({ path: filePath, content });
      }
      continue;
    }

    trackedFiles.push(filePath);
    const baselineContent = baselineHash !== undefined ? contents?.get(filePath) : undefined;
    if (baselineContent !== undefined) {
      const cleanPatch = await buildCleanPatch(handle.worktreePath, filePath, baselineContent);
      if (cleanPatch !== null) {
        cleanPatches.push(cleanPatch);
        continue;
      }
    }
    headDiffFiles.push(filePath);
  }

  let trackedPatch = '';
  if (cleanPatches.length > 0) {
    trackedPatch += cleanPatches.join('\n') + '\n';
  }

  if (headDiffFiles.length > 0) {
    const diff = await execGit(['diff', 'HEAD', '--', ...headDiffFiles], handle.worktreePath);
    if (diff.code !== 0) {
      throw new Error(`生成 Worker 已追踪文件补丁失败: ${diff.stderr.trim() || diff.stdout.trim()}`);
    }
    trackedPatch += diff.stdout;
  }

  return {
    subtaskId: handle.subtaskId,
    trackedPatch,
    trackedFiles,
    addedFiles,
    deletedFiles,
  };
}

function ensureTrailingNewline(buffer: Buffer): Buffer {
  if (buffer.length === 0 || buffer[buffer.length - 1] === 0x0a) {
    return buffer;
  }
  return Buffer.concat([buffer, Buffer.from('\n')]);
}

/** 生成标准三方冲突标记内容，供 Boss 后续消解。 */
function buildConflictContent(existing: Buffer, incoming: Buffer, subtaskId: string): Buffer {
  return Buffer.concat([
    Buffer.from('<<<<<<< existing\n'),
    ensureTrailingNewline(existing),
    Buffer.from('=======\n'),
    ensureTrailingNewline(incoming),
    Buffer.from(`>>>>>>> worker-${subtaskId}\n`),
  ]);
}

/**
 * 将多个 Worker 增量合入任务主 worktree。
 *
 * 为什么 `trackedPatch` 必须走 `git apply --3way`：
 * - `--3way` 会在补丁无法干净套用时回退到三方合并，产出标准 `<<<<<<<` 冲突标记，
 *   而不是直接失败；这能保留所有 Worker 的产出供 Boss 消解。
 * 为什么全程零 commit：只改工作区文件，绝不调用 `git commit`。
 */
export async function mergeWorkerDeltasIntoTask(
  task: Task,
  deltas: WorkerDelta[],
  targetDirOverride?: string,
): Promise<MergeWorkersResult> {
  const cwd = targetDirOverride ?? task.worktreePath;
  if (cwd === null) {
    throw new Error('任务缺少目标合并目录，无法合并 Worker 增量');
  }
  const mergedFiles: string[] = [];
  const conflictedFiles = new Set<string>();

  for (const delta of deltas) {
    for (const filePath of delta.deletedFiles) {
      const absolute = path.join(cwd, filePath);
      if (fs.existsSync(absolute)) {
        fs.rmSync(absolute, { recursive: true, force: true });
        mergedFiles.push(filePath);
      }
    }

    if (delta.trackedPatch.trim().length > 0) {
      const applyResult = await execGit(['apply', '--3way', '--whitespace=nowarn'], cwd, delta.trackedPatch);
      if (applyResult.code === 0) {
        for (const filePath of delta.trackedFiles) {
          if (!mergedFiles.includes(filePath)) {
            mergedFiles.push(filePath);
          }
        }
      } else {
        // 合并失败时保留标准冲突标记，并精确记录未合并 / 仍带标记的文件供 Boss 消解。
        const unmerged = await listUnmergedFiles(cwd);
        const candidates = Array.from(new Set([...delta.trackedFiles, ...unmerged]));
        const markers = await findFilesWithConflictMarkers(cwd, candidates);

        for (const filePath of unmerged) {
          conflictedFiles.add(filePath);
        }
        for (const filePath of markers) {
          conflictedFiles.add(filePath);
        }
      }
    }

    for (const added of delta.addedFiles) {
      const absolute = path.join(cwd, added.path);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });

      if (!fs.existsSync(absolute)) {
        fs.writeFileSync(absolute, added.content);
        mergedFiles.push(added.path);
        continue;
      }

      const existing = fs.readFileSync(absolute);
      if (existing.equals(added.content)) {
        mergedFiles.push(added.path);
        continue;
      }

      // 同名新文件内容不同 -> 写出标准三方冲突标记，交由 Boss 消解。
      fs.writeFileSync(absolute, buildConflictContent(existing, added.content, delta.subtaskId));
      conflictedFiles.add(added.path);
    }
  }

  const conflicted = [...conflictedFiles];
  return { ok: conflicted.length === 0, mergedFiles, conflictedFiles: conflicted };
}

/**
 * 清理 sub-worktree 与分支。
 *
 * 为什么清理前必须先摘除顶层依赖软链：
 * - `git worktree remove --force` 会递归删除 worktree 目录；
 * - 若保留 `node_modules` 等软链，git 可能顺着链接删掉主仓库真实依赖目录；
 * - 因此先 `unlink` 链接本身，再让 git 安全移除剩余内容。
 */
export async function cleanupSubWorktree(handle: SubWorktreeHandle): Promise<void> {
  unlinkReusableDepSymlinks(handle.worktreePath, handle.extraSymlinkDirs ?? []);

  const removeResult = await execGit(['worktree', 'remove', '--force', handle.worktreePath], handle.repoRoot);
  if (removeResult.code !== 0) {
    console.warn(`[subWorktreeManager] 移除子 Worktree 失败（可能已删除）: ${handle.worktreePath}`);
  }

  const branchResult = await execGit(['branch', '-D', handle.branchName], handle.repoRoot);
  if (branchResult.code !== 0) {
    console.warn(`[subWorktreeManager] 删除子分支失败（可能已删除）: ${handle.branchName}`);
  }

  baselineContents.delete(handle);
}

function hasConflictMarkers(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trimStart();
    return trimmed.startsWith('<<<<<<<') || trimmed.startsWith('=======') || trimmed.startsWith('>>>>>>>');
  });
}

/**
 * 检测文件是否仍含标准三方冲突标记。
 *
 * 为什么合并后要独立扫描：`git apply --3way` 的非零退出只说明“发生过冲突”，
 * 但冲突标记是否已由 Boss 清干净必须逐文件核对，不能只信任进程退出码。
 */
export async function findFilesWithConflictMarkers(
  dir: string,
  candidateFiles?: string[],
): Promise<string[]> {
  let candidates = candidateFiles;
  if (candidates === undefined) {
    const entries = await listChangedEntries(dir);
    candidates = entries.map((entry) => entry.filePath);
  }

  const result: string[] = [];
  for (const filePath of candidates) {
    const absolute = path.join(dir, filePath);
    if (!fs.existsSync(absolute) || fs.statSync(absolute).isDirectory()) continue;

    const text = fs.readFileSync(absolute, 'utf8');
    if (hasConflictMarkers(text)) {
      result.push(normalizePath(filePath));
    }
  }
  return result;
}
