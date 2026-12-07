import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DiffSnapshotSchema,
  parseOrThrow,
  type DiffFile,
  type DiffFileStatus,
  type DiffSnapshot,
  type Task,
} from '@crewdesk/shared';
import { z } from 'zod';

import type { TaskEventBus } from '../events/eventBus.js';

/**
 * 实时 Diff 计算与监听器。
 *
 * 目标：
 * - Git 模式：基于 `git status` + `git diff HEAD` 生成准确 Unified Diff（兼容带空格/中文路径与空提交仓库）；
 * - 非 Git 模式：对比任务创建时冻结的目录基线快照，同样算出真实的增删行数与 Unified Diff，
 *   不污染用户目录（基线保存在 `~/.crewdesk/baselines/`）。
 */

const IGNORED_GIT_PATHS = ['.crewdesk/', 'node_modules/', '.venv/', '.pnpm-store/'];
const REUSABLE_DEP_DIRS = new Set(['node_modules', '.venv', '.pnpm-store']);
const NON_GIT_IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.crewdesk']);
const MAX_DIFF_FILE_BYTES = 200 * 1024;

const NonGitBaselineEntrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), content: z.string() }),
  z.object({ kind: z.literal('binary'), size: z.number().int().nonnegative() }),
]);

const NonGitBaselineSchema = z.object({
  capturedAt: z.number().int().nonnegative(),
  files: z.record(z.string(), NonGitBaselineEntrySchema),
});

type NonGitBaseline = z.infer<typeof NonGitBaselineSchema>;
type NonGitBaselineEntry = z.infer<typeof NonGitBaselineEntrySchema>;

interface GitExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function execGit(args: string[], cwd: string): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const rawCode = (error as NodeJS.ErrnoException & { code?: number | string }).code;
        resolve({
          code: typeof rawCode === 'number' ? rawCode : 1,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      },
    );
  });
}

function isIgnoredGitPath(filePath: string): boolean {
  const normalized = filePath.split(path.sep).join('/');
  return IGNORED_GIT_PATHS.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix));
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** 解析 `git status --porcelain=v1 -uall` 的单行，返回状态与去引号后的文件路径。 */
function parsePorcelainLine(line: string): { status: DiffFileStatus | 'untracked' | null; filePath: string } | null {
  if (line.length < 4) return null;

  const x = line[0] ?? '';
  const y = line[1] ?? '';
  const rest = line.slice(3);

  if (x === '?' && y === '?') {
    const filePath = unquoteGitPath(rest);
    if (filePath.length === 0) return null;
    return { status: 'untracked', filePath };
  }

  // 重命名格式：`R  old -> new`，统一取箭头右侧的新路径并去掉可能的引号。
  let targetRaw = rest;
  const arrowIndex = rest.indexOf(' -> ');
  if (arrowIndex >= 0) {
    targetRaw = rest.slice(arrowIndex + 4);
  }
  const filePath = unquoteGitPath(targetRaw);
  if (filePath.length === 0) return null;

  if (x === 'R' || y === 'R') return { status: 'renamed', filePath };
  if (x === 'A' || y === 'A') return { status: 'added', filePath };
  if (x === 'D' || y === 'D') return { status: 'deleted', filePath };
  if (x === 'M' || y === 'M' || x === 'C' || y === 'C' || x === 'T' || y === 'T') {
    return { status: 'modified', filePath };
  }
  return { status: null, filePath };
}

/** 统计 unified diff 中的增删行数；`+++` / `---` 属于 diff 头，必须排除。 */
function countUnifiedDiffStats(unifiedDiff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;

  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      additions += 1;
    } else if (line.startsWith('-')) {
      deletions += 1;
    }
  }

  return { additions, deletions };
}

function splitLinesPreserveCount(content: string): string[] {
  const rawLines = content.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  return rawLines;
}

/** 读取新增 / 未跟踪文件内容并拼装标准 unified diff；二进制 / 超大文件生成占位说明而非爆内存。 */
function buildAddedFileDiff(cwd: string, filePath: string): { unifiedDiff: string; additions: number } {
  const absolute = path.join(cwd, filePath);
  try {
    const stat = fs.statSync(absolute);
    const isLikelyBinary = stat.size > MAX_DIFF_FILE_BYTES;

    const buffer = fs.readFileSync(absolute);
    const containsNul = buffer.includes(0);

    if (isLikelyBinary || containsNul) {
      return {
        unifiedDiff: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,1 @@\n+[二进制或超大文件，diff 省略]\n`,
        additions: 1,
      };
    }

    const rawLines = splitLinesPreserveCount(buffer.toString('utf8'));
    const additions = rawLines.length;
    const body = rawLines.map((line) => `+${line}`).join('\n');
    const unifiedDiff = `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${additions} @@\n${body}${body.length > 0 ? '\n' : ''}`;

    return { unifiedDiff, additions };
  } catch (error) {
    console.warn(`[diffWatcher] 读取新增文件 ${filePath} 失败:`, error);
    return { unifiedDiff: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +0,0 @@\n`, additions: 0 };
  }
}

function buildDeletedFileDiff(filePath: string, entry: NonGitBaselineEntry): { unifiedDiff: string; deletions: number } {
  if (entry.kind === 'binary') {
    return {
      unifiedDiff: `--- a/${filePath}\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-[二进制或超大文件已删除]\n`,
      deletions: 1,
    };
  }
  const lines = splitLinesPreserveCount(entry.content);
  const deletions = lines.length;
  const body = lines.map((line) => `-${line}`).join('\n');
  const unifiedDiff = `--- a/${filePath}\n+++ /dev/null\n@@ -1,${deletions} +0,0 @@\n${body}${body.length > 0 ? '\n' : ''}`;
  return { unifiedDiff, deletions };
}

function readEntryForFile(absPath: string): NonGitBaselineEntry | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_DIFF_FILE_BYTES) {
      return { kind: 'binary', size: stat.size };
    }
    const buffer = fs.readFileSync(absPath);
    if (buffer.includes(0)) {
      return { kind: 'binary', size: stat.size };
    }
    return { kind: 'text', content: buffer.toString('utf8') };
  } catch {
    return null;
  }
}

function rewriteNoIndexHeaders(rawDiff: string, relPath: string): string {
  const lines = rawDiff.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      out.push(`diff --git a/${relPath} b/${relPath}`);
      continue;
    }
    if (line.startsWith('--- ')) {
      out.push(`--- a/${relPath}`);
      continue;
    }
    if (line.startsWith('+++ ')) {
      out.push(`+++ b/${relPath}`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

async function buildModifiedNonGitDiff(
  cwd: string,
  relPath: string,
  baselineEntry: NonGitBaselineEntry,
  currentEntry: NonGitBaselineEntry,
): Promise<{ unifiedDiff: string; additions: number; deletions: number } | null> {
  if (baselineEntry.kind === 'text' && currentEntry.kind === 'text') {
    if (baselineEntry.content === currentEntry.content) return null;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crewdesk-nogit-diff-'));
    const oldTmp = path.join(tmpDir, 'old');
    const newTmp = path.join(tmpDir, 'new');
    try {
      fs.writeFileSync(oldTmp, baselineEntry.content, 'utf8');
      fs.writeFileSync(newTmp, currentEntry.content, 'utf8');
      const diffResult = await execGit(
        ['diff', '--no-index', '--no-color', '--unified=3', '--', oldTmp, newTmp],
        cwd,
      );
      if (diffResult.code === 0) return null;
      const unifiedDiff = rewriteNoIndexHeaders(diffResult.stdout, relPath);
      const { additions, deletions } = countUnifiedDiffStats(unifiedDiff);
      return { unifiedDiff, additions, deletions };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (baselineEntry.kind === 'binary' && currentEntry.kind === 'binary' && baselineEntry.size === currentEntry.size) {
    return null;
  }

  return {
    unifiedDiff: `--- a/${relPath}\n+++ b/${relPath}\n@@ -1,1 +1,1 @@\n-[二进制或超大文件已替换]\n+[二进制或超大文件已替换]\n`,
    additions: 1,
    deletions: 1,
  };
}

/** 非 Git 基线持久化目录（可通过 `CREWDESK_BASELINE_DIR` 覆盖便于测试隔离）。 */
export function getNonGitBaselinesDir(): string {
  return process.env.CREWDESK_BASELINE_DIR ?? path.join(os.homedir(), '.crewdesk', 'baselines');
}

function baselineFilePath(taskId: string): string {
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(getNonGitBaselinesDir(), `${safeId}.json`);
}

/** 冻结非 Git 任务启动前的工作区基线快照；若已存在则不覆盖。 */
export function captureNonGitBaseline(taskId: string, targetDir: string): void {
  const file = baselineFilePath(taskId);
  if (fs.existsSync(file)) return;

  const workspaceFiles = scanWorkspaceFiles(targetDir);
  const entries: Record<string, NonGitBaselineEntry> = {};
  for (const rel of workspaceFiles) {
    const entry = readEntryForFile(path.join(targetDir, rel));
    if (entry !== null) {
      entries[rel] = entry;
    }
  }

  const baseline: NonGitBaseline = { capturedAt: Date.now(), files: entries };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(baseline), 'utf8');
}

/** 删除任务时一并清理其非 Git 基线快照文件。 */
export function cleanupNonGitBaseline(taskId: string): void {
  const file = baselineFilePath(taskId);
  try {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch {
    // 清理失败不阻断任务删除。
  }
}

function loadNonGitBaseline(taskId: string): NonGitBaseline {
  const file = baselineFilePath(taskId);
  if (!fs.existsSync(file)) {
    return { capturedAt: 0, files: {} };
  }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const parsed = NonGitBaselineSchema.safeParse(raw);
    return parsed.success ? parsed.data : { capturedAt: 0, files: {} };
  } catch {
    return { capturedAt: 0, files: {} };
  }
}

/** 非 Git 模式：浅层扫描目录文件列表（最多深度 2、上限 200 项）。 */
function scanWorkspaceFiles(targetDir: string): string[] {
  const results: string[] = [];

  const visit = (dir: string, depth: number): void => {
    if (depth > 2 || results.length >= 200) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= 200) return;
      if (entry.isSymbolicLink()) continue;

      const absolute = path.join(dir, entry.name);
      const relative = path.relative(targetDir, absolute).split(path.sep).join('/');

      if (entry.isDirectory()) {
        if (NON_GIT_IGNORED_DIRS.has(entry.name)) continue;
        visit(absolute, depth + 1);
        continue;
      }

      if (entry.isFile()) {
        results.push(relative);
      }
    }
  };

  visit(targetDir, 0);
  return results.sort();
}

/**
 * 计算任务当前的 Diff 快照。
 *
 * - Git 模式：基于 `git status` + `git diff HEAD` 生成准确 Unified Diff（空提交仓库回退 `--cached` 或整文件）；
 * - 非 Git 模式：与启动基线快照对比，同样输出精确增删行数与 Unified Diff，并附带 `workspaceFiles`。
 */
export async function computeDiffSnapshot(
  task: Pick<Task, 'id' | 'isGitRepo' | 'targetDir' | 'worktreePath'>,
): Promise<DiffSnapshot> {
  const generatedAt = Date.now();

  if (task.isGitRepo && task.worktreePath) {
    const cwd = task.worktreePath;
    const [statusResult, headCheck] = await Promise.all([
      execGit(['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-uall'], cwd),
      execGit(['rev-parse', '--verify', 'HEAD'], cwd),
    ]);
    const hasHead = headCheck.code === 0;
    const lines =
      statusResult.code === 0
        ? statusResult.stdout.split('\n').map((line) => line.trimEnd()).filter((line) => line.length > 0)
        : [];

    const files: DiffFile[] = [];

    for (const line of lines) {
      const parsed = parsePorcelainLine(line);
      if (parsed === null || parsed.status === null) continue;
      if (isIgnoredGitPath(parsed.filePath)) continue;

      if (parsed.status === 'untracked') {
        const { unifiedDiff, additions } = buildAddedFileDiff(cwd, parsed.filePath);
        files.push({
          path: parsed.filePath,
          status: 'untracked',
          additions,
          deletions: 0,
          unifiedDiff,
        });
        continue;
      }

      let unifiedDiff = '';
      if (hasHead) {
        const diffResult = await execGit(['diff', '--no-color', 'HEAD', '--', parsed.filePath], cwd);
        unifiedDiff = diffResult.code === 0 ? diffResult.stdout : '';
      } else {
        const cachedResult = await execGit(['diff', '--no-color', '--cached', '--', parsed.filePath], cwd);
        unifiedDiff = cachedResult.code === 0 ? cachedResult.stdout : '';
      }

      if (unifiedDiff.length === 0 && (parsed.status === 'added' || parsed.status === 'modified')) {
        const fallback = buildAddedFileDiff(cwd, parsed.filePath);
        unifiedDiff = fallback.unifiedDiff;
      }

      const { additions, deletions } = countUnifiedDiffStats(unifiedDiff);

      files.push({
        path: parsed.filePath,
        status: parsed.status,
        additions,
        deletions,
        unifiedDiff,
      });
    }

    const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0);
    const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0);

    return parseOrThrow(
      DiffSnapshotSchema,
      {
        taskId: task.id,
        isGitRepo: true,
        generatedAt,
        totalAdditions,
        totalDeletions,
        files,
      },
      'DiffSnapshot',
    );
  }

  const workspaceFiles = scanWorkspaceFiles(task.targetDir);
  const baseline = loadNonGitBaseline(task.id);
  const currentSet = new Set(workspaceFiles);
  const files: DiffFile[] = [];

  for (const rel of workspaceFiles) {
    const baseEntry = baseline.files[rel];
    if (baseEntry === undefined) {
      const { unifiedDiff, additions } = buildAddedFileDiff(task.targetDir, rel);
      files.push({
        path: rel,
        status: 'added',
        additions,
        deletions: 0,
        unifiedDiff,
      });
      continue;
    }

    const curEntry = readEntryForFile(path.join(task.targetDir, rel));
    if (curEntry === null) continue;
    const mod = await buildModifiedNonGitDiff(task.targetDir, rel, baseEntry, curEntry);
    if (mod !== null) {
      files.push({
        path: rel,
        status: 'modified',
        additions: mod.additions,
        deletions: mod.deletions,
        unifiedDiff: mod.unifiedDiff,
      });
    }
  }

  for (const [rel, baseEntry] of Object.entries(baseline.files)) {
    if (currentSet.has(rel)) continue;
    const del = buildDeletedFileDiff(rel, baseEntry);
    files.push({
      path: rel,
      status: 'deleted',
      additions: 0,
      deletions: del.deletions,
      unifiedDiff: del.unifiedDiff,
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0);

  return parseOrThrow(
    DiffSnapshotSchema,
    {
      taskId: task.id,
      isGitRepo: false,
      generatedAt,
      totalAdditions,
      totalDeletions,
      files,
      workspaceFiles,
    },
    'DiffSnapshot',
  );
}

function fingerprintOf(snapshot: DiffSnapshot): string {
  const hash = crypto.createHash('sha1');
  hash.update(`files=${snapshot.files.length};adds=${snapshot.totalAdditions};dels=${snapshot.totalDeletions}`);
  for (const file of snapshot.files) {
    hash.update(`|${file.path}|${file.status}|${file.additions}|${file.deletions}`);
  }
  for (const file of snapshot.files) {
    hash.update(file.unifiedDiff);
  }
  for (const wsFile of snapshot.workspaceFiles ?? []) {
    hash.update(`|ws:${wsFile}`);
  }
  return hash.digest('hex');
}

/**
 * Diff 监听管理器。
 */
export class DiffWatcherManager {
  private readonly debounceMs: number;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly taskCache = new Map<string, Task>();
  private readonly fingerprints = new Map<string, string>();

  constructor(
    private readonly eventBus: TaskEventBus,
    options: { debounceMs?: number } = {},
  ) {
    this.debounceMs = options.debounceMs ?? 300;
  }

  /** 幂等开启任务目录监听。 */
  watchTask(task: Task): void {
    if (this.watchers.has(task.id)) {
      this.taskCache.set(task.id, task);
      return;
    }

    const watchDir = task.worktreePath ?? task.targetDir;
    this.taskCache.set(task.id, task);

    if (!fs.existsSync(watchDir)) return;

    const watcher = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
      const name = filename === null ? '' : String(filename);
      if (isIgnoredWatchPath(name)) return;

      this.scheduleRefresh(task.id);
    });

    watcher.on('error', () => {
      // 目录可能正在被 worktree 清理，静默忽略并保留 watcher，等待下次调用清理。
    });

    this.watchers.set(task.id, watcher);
  }

  /** 立即计算最新快照，仅当指纹变化时推送 `diff.updated`，并返回快照。 */
  async refreshNow(task: Task): Promise<DiffSnapshot> {
    const snapshot = await computeDiffSnapshot(task);
    const fingerprint = fingerprintOf(snapshot);

    const previous = this.fingerprints.get(task.id);
    if (previous === fingerprint) {
      return snapshot;
    }

    this.fingerprints.set(task.id, fingerprint);

    const summary =
      snapshot.files.length > 0
        ? `${snapshot.files.length} 个文件变更，+${snapshot.totalAdditions} -${snapshot.totalDeletions}`
        : '工作区无变更';

    this.eventBus.publish({
      taskId: task.id,
      nodeId: 'system',
      agentId: 'diff-watcher',
      type: 'diff.updated',
      summary,
      payload: { diff: snapshot },
    });

    return snapshot;
  }

  unwatchTask(taskId: string): void {
    const timer = this.debounceTimers.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.debounceTimers.delete(taskId);
    }

    const watcher = this.watchers.get(taskId);
    if (watcher !== undefined) {
      watcher.close();
      this.watchers.delete(taskId);
    }

    this.taskCache.delete(taskId);
    this.fingerprints.delete(taskId);
  }

  /** 清理全部 watcher 与防抖定时器，防止测试或退出时挂起。 */
  closeAll(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    for (const watcher of this.watchers.values()) {
      watcher.close();
    }
    this.watchers.clear();

    this.taskCache.clear();
    this.fingerprints.clear();
  }

  private scheduleRefresh(taskId: string): void {
    const existing = this.debounceTimers.get(taskId);
    if (existing !== undefined) {
      clearTimeout(existing);
    }

    const timer = setTimeout(() => {
      this.debounceTimers.delete(taskId);
      const task = this.taskCache.get(taskId);
      if (task === undefined) return;
      void this.refreshNow(task).catch((error) => {
        console.error(`[diffWatcher] 任务 ${taskId} diff 刷新失败:`, error);
      });
    }, this.debounceMs);
    timer.unref?.();

    this.debounceTimers.set(taskId, timer);
  }
}

function isIgnoredWatchPath(filename: string): boolean {
  const normalized = filename.split(path.sep).join('/');
  const segments = normalized.split('/');
  if (segments.length > 0) {
    const top = segments[0] ?? '';
    if (REUSABLE_DEP_DIRS.has(top)) return true;
    if (top === '.git' || top === 'dist' || top === '.crewdesk') return true;
  }
  return false;
}
