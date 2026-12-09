import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { WorktreeHooksConfigSchema, type WorktreeHooksConfig } from '@crewdesk/shared';

/**
 * 项目级 Worktree 初始化钩子解析与执行引擎。
 *
 * 支持来源：
 * 1. 仓库根目录共享文件：`.crewdesk.yaml` / `.crewdesk.yml` / `.crewdesk.json`；
 * 2. 本机 SQLite 项目配置（`Project.worktreeHooks`）。
 *
 * 合并原则：以仓库共享配置为基线，本机配置叠加去重（`env` 同名键以本机配置为准）。
 */

export const CREWDESK_HOOK_FILENAMES = [
  '.crewdesk.yaml',
  '.crewdesk.yml',
  '.crewdesk.json',
] as const;

export interface EffectiveWorktreeHooksResult {
  yamlDetected: boolean;
  yamlPath: string | null;
  yamlHooks: WorktreeHooksConfig | null;
  effectiveHooks: WorktreeHooksConfig;
  warnings: string[];
}

export interface WorktreeHooksExecutionResult {
  executed: boolean;
  copiedFiles: string[];
  symlinkedDirs: string[];
  commandsRun: string[];
  warnings: string[];
}

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

function emptyHooks(): WorktreeHooksConfig {
  return {
    copyFiles: [],
    symlinkDirs: [],
    setupCommands: [],
    env: {},
  };
}

/** 去掉不在单/双引号内的 `#` 注释。 */
function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === quote && line[i - 1] !== '\\') {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseInlineStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    return [];
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];

  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote !== null) {
      if (ch === quote && inner[i - 1] !== '\\') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      const val = unquoteScalar(current);
      if (val.length > 0) items.push(val);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteScalar(current);
  if (tail.length > 0) items.push(tail);
  return items;
}

function canonicalHookKey(rawKey: string): keyof WorktreeHooksConfig | null {
  switch (rawKey.trim()) {
    case 'copyFiles':
    case 'copy_files':
      return 'copyFiles';
    case 'symlinkDirs':
    case 'symlink_dirs':
      return 'symlinkDirs';
    case 'setupCommands':
    case 'setup_commands':
      return 'setupCommands';
    case 'env':
      return 'env';
    default:
      return null;
  }
}

/**
 * 零外部依赖解析 `.crewdesk.yaml`（同时兼容 JSON 与 snake_case 别名）。
 */
export function parseCrewdeskHooksContent(
  rawText: string,
  filePath: string,
): { hooks: WorktreeHooksConfig | null; warnings: string[] } {
  const warnings: string[] = [];
  const trimmedAll = rawText.trim();
  if (trimmedAll.length === 0) {
    return { hooks: emptyHooks(), warnings };
  }

  if (filePath.endsWith('.json') || trimmedAll.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmedAll);
      const checked = WorktreeHooksConfigSchema.safeParse(parsed);
      if (!checked.success) {
        warnings.push(`${path.basename(filePath)} 校验失败: ${checked.error.issues[0]?.message ?? '格式错误'}`);
        return { hooks: null, warnings };
      }
      return { hooks: checked.data, warnings };
    } catch (error) {
      warnings.push(`${path.basename(filePath)} JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`);
      return { hooks: null, warnings };
    }
  }

  const draft: {
    copyFiles: string[];
    symlinkDirs: string[];
    setupCommands: string[];
    env: Record<string, string>;
  } = emptyHooks();

  let currentSection: keyof WorktreeHooksConfig | null = null;
  const lines = rawText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripYamlComment(lines[i] ?? '').replace(/\t/g, '  ');
    if (cleaned.trim().length === 0) continue;

    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (indent === 0) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) {
        warnings.push(`${path.basename(filePath)} 第 ${i + 1} 行语法无效，已跳过: ${trimmed}`);
        currentSection = null;
        continue;
      }

      const key = canonicalHookKey(trimmed.slice(0, colonIdx));
      const rest = trimmed.slice(colonIdx + 1).trim();
      currentSection = key;

      if (key === null) {
        warnings.push(`${path.basename(filePath)} 第 ${i + 1} 行存在未知配置项，已忽略: ${trimmed.slice(0, colonIdx)}`);
        continue;
      }

      if (key !== 'env' && rest.length > 0 && rest !== '[]') {
        const inline = parseInlineStringArray(rest);
        if (inline.length > 0) {
          draft[key].push(...inline);
        } else if (rest.startsWith('[')) {
          // 空行内数组已跳过
        } else {
          draft[key].push(unquoteScalar(rest));
        }
      }
      continue;
    }

    if (currentSection === null) continue;

    if (trimmed.startsWith('- ')) {
      if (currentSection === 'env') {
        warnings.push(`${path.basename(filePath)} 第 ${i + 1} 行 env 应为键值对而非数组项`);
        continue;
      }
      const item = unquoteScalar(trimmed.slice(2));
      if (item.length > 0) {
        draft[currentSection].push(item);
      }
      continue;
    }

    if (currentSection === 'env') {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) {
        warnings.push(`${path.basename(filePath)} 第 ${i + 1} 行 env 键值格式无效`);
        continue;
      }
      const envKey = unquoteScalar(trimmed.slice(0, colonIdx));
      const envVal = unquoteScalar(trimmed.slice(colonIdx + 1));
      if (envKey.length > 0) {
        draft.env[envKey] = envVal;
      }
    }
  }

  const checked = WorktreeHooksConfigSchema.safeParse(draft);
  if (!checked.success) {
    warnings.push(`${path.basename(filePath)} 校验失败: ${checked.error.issues[0]?.message ?? '格式错误'}`);
    return { hooks: null, warnings };
  }

  return { hooks: checked.data, warnings };
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/** 探测仓库根目录配置文件并与本机 UI 配置合并。 */
export function resolveEffectiveWorktreeHooks(
  repoRoot: string,
  dbHooks: WorktreeHooksConfig | null | undefined,
): EffectiveWorktreeHooksResult {
  let yamlPath: string | null = null;
  let yamlHooks: WorktreeHooksConfig | null = null;
  const warnings: string[] = [];

  for (const filename of CREWDESK_HOOK_FILENAMES) {
    const candidate = path.join(repoRoot, filename);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      yamlPath = candidate;
      const content = fs.readFileSync(candidate, 'utf8');
      const parsed = parseCrewdeskHooksContent(content, candidate);
      yamlHooks = parsed.hooks;
      warnings.push(...parsed.warnings);
      break;
    }
  }

  const base = yamlHooks ?? emptyHooks();
  const extra = dbHooks ?? emptyHooks();

  const effectiveHooks: WorktreeHooksConfig = {
    copyFiles: dedupeStrings([...base.copyFiles, ...extra.copyFiles]),
    symlinkDirs: dedupeStrings([...base.symlinkDirs, ...extra.symlinkDirs]),
    setupCommands: dedupeStrings([...base.setupCommands, ...extra.setupCommands]),
    env: { ...base.env, ...extra.env },
  };

  return {
    yamlDetected: yamlPath !== null,
    yamlPath,
    yamlHooks,
    effectiveHooks,
    warnings,
  };
}

/**
 * 校验相对路径绝不穿越出给定根目录（拦截 `../`、绝对路径及空路径）。
 */
export function resolveSafeRelativePath(rootDir: string, relPath: string): string | null {
  const normalizedInput = relPath.trim();
  if (normalizedInput.length === 0 || path.isAbsolute(normalizedInput)) {
    return null;
  }

  const rootResolved = path.resolve(rootDir);
  const targetResolved = path.resolve(rootResolved, normalizedInput);
  const relative = path.relative(rootResolved, targetResolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  return targetResolved;
}

function runShellCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: 1, stdout: '', stderr: '任务已取消，跳过 setup 命令', timedOut: false });
      return;
    }

    const shellCmd = process.platform === 'win32' ? 'cmd.exe' : 'sh';
    const shellArgs = process.platform === 'win32' ? ['/c', command] : ['-c', command];
    const child = spawn(shellCmd, shellArgs, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const killTree = (): void => {
      const pid = child.pid;
      if (pid === undefined || pid <= 0) return;
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGKILL');
          return;
        } catch {
          // 忽略已退出进程的 kill 竞态
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略已退出进程的 kill 竞态
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      killTree();
    };
    signal?.addEventListener('abort', onAbort);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.once('error', (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: 1, stdout, stderr: error.message, timedOut });
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

/**
 * 在新创建的 Worktree 内安全执行项目初始化钩子。
 */
export async function executeWorktreeHooks(options: {
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  hooks: WorktreeHooksConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<WorktreeHooksExecutionResult> {
  const { repoRoot, worktreePath, branchName, hooks, signal } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  const copiedFiles: string[] = [];
  const symlinkedDirs: string[] = [];
  const commandsRun: string[] = [];
  const warnings: string[] = [];

  // 1. 拷贝未入库文件（例如 .env.local）
  for (const relPath of hooks.copyFiles) {
    const src = resolveSafeRelativePath(repoRoot, relPath);
    const dest = resolveSafeRelativePath(worktreePath, relPath);
    if (src === null || dest === null) {
      warnings.push(`copyFiles 路径越界或非法，已拒绝: ${relPath}`);
      continue;
    }
    if (!fs.existsSync(src)) {
      warnings.push(`copyFiles 源文件不存在，已跳过: ${relPath}`);
      continue;
    }
    try {
      const stat = fs.statSync(src);
      if (stat.isDirectory()) {
        fs.cpSync(src, dest, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
      }
      copiedFiles.push(relPath);
    } catch (error) {
      warnings.push(`copyFiles 拷贝 ${relPath} 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 2. 软链额外共享目录（清理 Worktree 前会摘除符号链接，绝不删原目录）
  for (const relDir of hooks.symlinkDirs) {
    const src = resolveSafeRelativePath(repoRoot, relDir);
    const dest = resolveSafeRelativePath(worktreePath, relDir);
    if (src === null || dest === null) {
      warnings.push(`symlinkDirs 路径越界或非法，已拒绝: ${relDir}`);
      continue;
    }
    if (!fs.existsSync(src) || fs.existsSync(dest)) continue;
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.symlinkSync(src, dest, 'dir');
      symlinkedDirs.push(relDir);
    } catch (error) {
      warnings.push(`symlinkDirs 软链 ${relDir} 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 3. 在隔离 Worktree 内顺序执行初始化命令
  if (hooks.setupCommands.length > 0) {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...hooks.env,
      CREWDESK_REPO_ROOT: repoRoot,
      CREWDESK_WORKTREE_PATH: worktreePath,
      CREWDESK_BRANCH: branchName,
    };

    for (const command of hooks.setupCommands) {
      const trimmed = command.trim();
      if (trimmed.length === 0) continue;
      const res = await runShellCommand(trimmed, worktreePath, childEnv, timeoutMs, signal);
      commandsRun.push(trimmed);
      if (res.timedOut) {
        warnings.push(`setup 命令超时 (${timeoutMs}ms): ${trimmed}`);
      } else if (res.code !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
        warnings.push(`setup 命令执行失败 (${trimmed}): ${detail.slice(0, 200)}`);
      }
    }
  }

  const executed =
    copiedFiles.length > 0 ||
    symlinkedDirs.length > 0 ||
    commandsRun.length > 0 ||
    warnings.length > 0;

  return { executed, copiedFiles, symlinkedDirs, commandsRun, warnings };
}
