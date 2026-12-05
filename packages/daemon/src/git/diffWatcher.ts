import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  DiffSnapshotSchema,
  parseOrThrow,
  type DiffFile,
  type DiffFileStatus,
  type DiffSnapshot,
  type Task,
} from '@crewdesk/shared';

import type { TaskEventBus } from '../events/eventBus.js';

/**
 * 实时 Diff 计算与监听器。
 *
 * 目标：把 Agent 在隔离 worktree 里的改动压缩成前端可渲染的 Unified Diff 快照，
 * 通过 `fs.watch` + 防抖 + 指纹去重，避免高频文件变更刷屏式推事件。
 */

const IGNORED_GIT_PATHS = ['.crewdesk/', 'node_modules/', '.venv/', '.pnpm-store/'];
const REUSABLE_DEP_DIRS = new Set(['node_modules', '.venv', '.pnpm-store']);
const NON_GIT_IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.crewdesk']);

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

/** 解析 `git status --porcelain=v1 -uall` 的单行，返回状态与文件路径。 */
function parsePorcelainLine(line: string): { status: DiffFileStatus | 'untracked' | null; filePath: string } | null {
  if (line.length < 4) return null;

  const x = line[0] ?? '';
  const y = line[1] ?? '';
  const rest = line.slice(3);

  if (x === '?' && y === '?') {
    const filePath = rest.trim();
    if (filePath.length === 0) return null;
    return { status: 'untracked', filePath };
  }

  // 重命名格式：`R  old -> new`，统一取箭头右侧的新路径。
  let filePath = rest;
  const arrowIndex = rest.indexOf(' -> ');
  if (arrowIndex >= 0) {
    filePath = rest.slice(arrowIndex + 4);
  }
  filePath = filePath.trim();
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

/** 读取未跟踪新文件内容并拼装标准 unified diff；二进制 / 超大文件生成占位说明而非爆内存。 */
function buildUntrackedDiff(cwd: string, filePath: string): { unifiedDiff: string; additions: number } {
  const absolute = path.join(cwd, filePath);
  try {
    const stat = fs.statSync(absolute);
    const isLikelyBinary = stat.size > 200 * 1024;

    const buffer = fs.readFileSync(absolute);
    const containsNul = buffer.includes(0);

    if (isLikelyBinary || containsNul) {
      return {
        unifiedDiff: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,1 @@\n+[二进制或超大文件，diff 省略]\n`,
        additions: 1,
      };
    }

    const content = buffer.toString('utf8');
    const rawLines = content.split('\n');
    // 去掉因末尾换行符产生的空字符串，保持行数与文本编辑器一致。
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }

    const additions = rawLines.length;
    const body = rawLines.map((line) => `+${line}`).join('\n');
    const unifiedDiff = `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${additions} @@\n${body}${body.length > 0 ? '\n' : ''}`;

    return { unifiedDiff, additions };
  } catch (error) {
    // 文件在读取窗口内被删除时，退化为空 diff。
    console.warn(`[diffWatcher] 读取未跟踪文件 ${filePath} 失败:`, error);
    return { unifiedDiff: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +0,0 @@\n`, additions: 0 };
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
 * - Git 模式：基于 `git status` + `git diff HEAD` 生成准确 Unified Diff；
 * - 非 Git 模式：返回浅层 `workspaceFiles` 列表，`files` 恒为空。
 */
export async function computeDiffSnapshot(
  task: Pick<Task, 'id' | 'isGitRepo' | 'targetDir' | 'worktreePath'>,
): Promise<DiffSnapshot> {
  const generatedAt = Date.now();

  if (task.isGitRepo && task.worktreePath) {
    const cwd = task.worktreePath;
    const statusResult = await execGit(['status', '--porcelain=v1', '-uall'], cwd);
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
        const { unifiedDiff, additions } = buildUntrackedDiff(cwd, parsed.filePath);
        files.push({
          path: parsed.filePath,
          status: 'untracked',
          additions,
          deletions: 0,
          unifiedDiff,
        });
        continue;
      }

      const diffResult = await execGit(['diff', 'HEAD', '--', parsed.filePath], cwd);
      const unifiedDiff = diffResult.code === 0 ? diffResult.stdout : '';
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
  return parseOrThrow(
    DiffSnapshotSchema,
    {
      taskId: task.id,
      isGitRepo: false,
      generatedAt,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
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
  return hash.digest('hex');
}

/**
 * Diff 监听管理器。
 *
 * 为什么必须防抖 + 指纹去重：
 * - Agent 一次写文件会触发多次 `fs.watch` 回调，若每次都算 diff 并推 SSE 会造成刷屏；
 * - 防抖把同一轮密集变更合并成一次计算；指纹去重确保内容真的变化时才推送，
 *   避免“算出来一样”的重复事件打断前端渲染。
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

    const watcher = fs.watch(watchDir, { recursive: true }, (eventType, filename) => {
      const name = filename === null ? '' : String(filename);
      if (isIgnoredWatchPath(name)) return;

      this.scheduleRefresh(task.id);
    });

    // fs.watch 在目录被删除等场景会 emit error；必须挂监听器避免未处理异常打崩 Daemon。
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
      snapshot.isGitRepo && snapshot.files.length > 0
        ? `${snapshot.files.length} 个文件变更，+${snapshot.totalAdditions} -${snapshot.totalDeletions}`
        : snapshot.files.length > 0
          ? `${snapshot.files.length} 个文件变更`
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
      // 防抖回调异步触发，捕获错误避免成为未处理 Promise 拒绝。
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
