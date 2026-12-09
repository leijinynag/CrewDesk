import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type {
  ExternalAppId,
  ExternalAppInfo,
  ExternalAppKind,
  OpenExternalRequest,
  OpenExternalResponse,
} from '@crewdesk/shared';

const execFileAsync = promisify(execFile);

export interface ExternalExecResult {
  stdout: string;
  stderr: string;
}

export type ExternalExecFn = (
  command: string,
  args: string[],
  options: { timeout: number },
) => Promise<ExternalExecResult>;

export type PathExistsFn = (targetPath: string) => Promise<boolean>;
export type RealpathFn = (targetPath: string) => Promise<string>;
export type IsDirectoryFn = (targetPath: string) => Promise<boolean>;

interface ExternalAppDescriptor {
  id: ExternalAppId;
  label: string;
  kind: ExternalAppKind;
  macApps?: readonly string[];
  cliCommands?: readonly string[];
  winCommands?: readonly string[];
  linuxCommands?: readonly string[];
}

const EXTERNAL_APP_CATALOG: readonly ExternalAppDescriptor[] = [
  {
    id: 'cursor',
    label: 'Cursor',
    kind: 'editor',
    macApps: ['Cursor'],
    cliCommands: ['cursor'],
    winCommands: ['cursor'],
    linuxCommands: ['cursor'],
  },
  {
    id: 'devin',
    label: 'Devin',
    kind: 'editor',
    macApps: ['Devin'],
    cliCommands: ['devin-desktop', 'devin'],
    winCommands: ['devin-desktop', 'devin'],
    linuxCommands: ['devin-desktop', 'devin'],
  },
  {
    id: 'vscode',
    label: 'VS Code',
    kind: 'editor',
    macApps: ['Visual Studio Code'],
    cliCommands: ['code'],
    winCommands: ['code'],
    linuxCommands: ['code'],
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    kind: 'editor',
    macApps: ['Windsurf'],
    cliCommands: ['windsurf'],
    winCommands: ['windsurf'],
    linuxCommands: ['windsurf'],
  },
  {
    id: 'zed',
    label: 'Zed',
    kind: 'editor',
    macApps: ['Zed'],
    cliCommands: ['zed'],
    winCommands: ['zed'],
    linuxCommands: ['zed'],
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    kind: 'editor',
    macApps: ['Antigravity'],
    cliCommands: ['agy'],
    winCommands: ['agy'],
    linuxCommands: ['agy'],
  },
  {
    id: 'iterm',
    label: 'iTerm2',
    kind: 'terminal',
    macApps: ['iTerm'],
  },
  {
    id: 'terminal',
    label: 'Terminal',
    kind: 'terminal',
    macApps: ['Terminal'],
    winCommands: ['wt', 'powershell'],
    linuxCommands: ['x-terminal-emulator', 'gnome-terminal', 'konsole'],
  },
  {
    id: 'finder',
    label: 'Finder',
    kind: 'file_manager',
    winCommands: ['explorer'],
    linuxCommands: ['xdg-open'],
  },
];

/**
 * 外部打开受控异常，携带明确 HTTP 状态码以便路由层精准映射为 400 / 404 / 500。
 */
export class ExternalOpenError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 500 = 400,
  ) {
    super(message);
    this.name = 'ExternalOpenError';
  }
}

export interface ExternalOpenerDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  exec?: ExternalExecFn;
  pathExists?: PathExistsFn;
  realpath?: RealpathFn;
  isDirectory?: IsDirectoryFn;
}

const defaultExec: ExternalExecFn = (command, args, options) => execFileAsync(command, args, options);

const defaultPathExists: PathExistsFn = async (targetPath) => {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
};

const defaultRealpath: RealpathFn = (targetPath) => fs.realpath(targetPath);

const defaultIsDirectory: IsDirectoryFn = async (targetPath) => {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
};

async function findCommandOnPath(
  commands: readonly string[],
  platform: NodeJS.Platform,
  exec: ExternalExecFn,
): Promise<string | null> {
  const probe = platform === 'win32' ? 'where' : 'which';
  for (const cmd of commands) {
    try {
      await exec(probe, [cmd], { timeout: 3_000 });
      return cmd;
    } catch {
      // 未找到当前候选 CLI，继续检查下一个。
    }
  }
  return null;
}

async function findMacAppBundle(
  appNames: readonly string[],
  homeDir: string,
  pathExists: PathExistsFn,
): Promise<string | null> {
  for (const name of appNames) {
    const candidates = [
      path.join('/Applications', `${name}.app`),
      path.join('/System/Applications', `${name}.app`),
      path.join('/System/Applications/Utilities', `${name}.app`),
      path.join(homeDir, 'Applications', `${name}.app`),
    ];
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function displayLabelForDescriptor(descriptor: ExternalAppDescriptor, platform: NodeJS.Platform): string {
  if (descriptor.id === 'finder') {
    if (platform === 'win32') return '资源管理器';
    if (platform === 'linux') return '文件管理器';
  }
  return descriptor.label;
}

/**
 * 探测当前宿主机已安装的白名单外部应用（编辑器 / 终端 / 文件管理器）。
 */
export async function detectExternalApps(deps: ExternalOpenerDeps = {}): Promise<ExternalAppInfo[]> {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? os.homedir();
  const exec = deps.exec ?? defaultExec;
  const pathExists = deps.pathExists ?? defaultPathExists;

  const results: ExternalAppInfo[] = [];

  for (const item of EXTERNAL_APP_CATALOG) {
    let available = false;

    if (platform === 'darwin') {
      if (item.id === 'finder' || item.id === 'terminal') {
        available = true;
      } else {
        const bundle = item.macApps ? await findMacAppBundle(item.macApps, homeDir, pathExists) : null;
        if (bundle !== null) {
          available = true;
        } else if (item.cliCommands && item.cliCommands.length > 0) {
          available = (await findCommandOnPath(item.cliCommands, platform, exec)) !== null;
        }
      }
    } else if (platform === 'win32') {
      if (item.id === 'finder' || item.id === 'terminal') {
        available = true;
      } else if (item.winCommands && item.winCommands.length > 0) {
        available = (await findCommandOnPath(item.winCommands, platform, exec)) !== null;
      }
    } else {
      const commands = item.linuxCommands ?? [];
      if (commands.length > 0) {
        available = (await findCommandOnPath(commands, platform, exec)) !== null;
      }
    }

    results.push({
      id: item.id,
      label: displayLabelForDescriptor(item, platform),
      kind: item.kind,
      available,
    });
  }

  return results;
}

async function resolveComparablePath(targetPath: string, realpath: RealpathFn): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  if (targetPath === rootPath) return true;
  const prefix = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  return targetPath.startsWith(prefix);
}

/**
 * 校验外部打开目标目录合法性。
 *
 * 安全边界：
 * - 只允许打开磁盘上真实存在的目录；
 * - 必须位于 CrewDesk 已登记项目目录或任务工作区/Worktree 目录树内部，杜绝任意系统路径打开。
 */
export async function assertAllowedTargetPath(
  targetPath: string,
  allowedRoots: readonly string[],
  deps: ExternalOpenerDeps = {},
): Promise<string> {
  const realpath = deps.realpath ?? defaultRealpath;
  const isDirectory = deps.isDirectory ?? defaultIsDirectory;

  const resolvedTarget = path.resolve(targetPath.trim());
  if (resolvedTarget.length === 0) {
    throw new ExternalOpenError('目标目录不能为空', 400);
  }

  const dirOk = await isDirectory(resolvedTarget);
  if (!dirOk) {
    throw new ExternalOpenError(`目标目录不存在或不可访问: ${resolvedTarget}`, 404);
  }

  const canonicalTarget = await resolveComparablePath(resolvedTarget, realpath);
  let matched = false;

  for (const root of allowedRoots) {
    if (root.trim().length === 0) continue;
    const canonicalRoot = await resolveComparablePath(root, realpath);
    if (isWithinRoot(canonicalTarget, canonicalRoot)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new ExternalOpenError('目标目录不在 CrewDesk 已登记的项目或任务工作区范围内', 400);
  }

  return canonicalTarget;
}

/**
 * 使用受控 `execFile`（`shell: false`）在外部应用中打开目标目录。
 */
export async function openPathInExternalApp(
  req: OpenExternalRequest,
  allowedRoots: readonly string[],
  deps: ExternalOpenerDeps = {},
): Promise<OpenExternalResponse> {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? os.homedir();
  const exec = deps.exec ?? defaultExec;
  const pathExists = deps.pathExists ?? defaultPathExists;

  const descriptor = EXTERNAL_APP_CATALOG.find((item) => item.id === req.appId);
  if (descriptor === undefined) {
    throw new ExternalOpenError(`不支持的外部应用: ${req.appId}`, 400);
  }

  const targetDir = await assertAllowedTargetPath(req.path, allowedRoots, deps);

  try {
    if (platform === 'darwin') {
      if (descriptor.id === 'finder') {
        await exec('open', [targetDir], { timeout: 10_000 });
        return { ok: true, appId: req.appId, path: targetDir };
      }

      const bundle = descriptor.macApps
        ? await findMacAppBundle(descriptor.macApps, homeDir, pathExists)
        : null;
      if (bundle !== null) {
        await exec('open', ['-a', bundle, targetDir], { timeout: 10_000 });
        return { ok: true, appId: req.appId, path: targetDir };
      }

      if (descriptor.id === 'terminal') {
        await exec('open', ['-a', 'Terminal', targetDir], { timeout: 10_000 });
        return { ok: true, appId: req.appId, path: targetDir };
      }

      const cli = descriptor.cliCommands
        ? await findCommandOnPath(descriptor.cliCommands, platform, exec)
        : null;
      if (cli !== null) {
        await exec(cli, [targetDir], { timeout: 10_000 });
        return { ok: true, appId: req.appId, path: targetDir };
      }

      throw new ExternalOpenError(`本机未检测到 ${descriptor.label}`, 400);
    }

    if (platform === 'win32') {
      if (descriptor.id === 'finder') {
        await exec('explorer', [targetDir], { timeout: 10_000 });
        return { ok: true, appId: req.appId, path: targetDir };
      }
      const winCli = descriptor.winCommands
        ? await findCommandOnPath(descriptor.winCommands, platform, exec)
        : null;
      if (winCli === 'wt') {
        await exec('wt', ['-d', targetDir], { timeout: 10_000 });
        return { ok: true, appId: req.appId, path: targetDir };
      }
      if (winCli === 'powershell') {
        await exec('powershell', ['-NoExit', '-Command', `Set-Location -LiteralPath '${targetDir}'`], {
          timeout: 10_000,
        });
        return { ok: true, appId: req.appId, path: targetDir };
      }
      if (winCli !== null) {
        await exec(winCli, [targetDir], { timeout: 10_000 });
        return { ok: true, appId: req.appId, path: targetDir };
      }
      throw new ExternalOpenError(`当前系统未检测到 ${descriptor.label}`, 400);
    }

    const linuxCli = descriptor.linuxCommands
      ? await findCommandOnPath(descriptor.linuxCommands, platform, exec)
      : null;
    if (linuxCli === null) {
      throw new ExternalOpenError(`当前系统未检测到 ${descriptor.label}`, 400);
    }
    await exec(linuxCli, [targetDir], { timeout: 10_000 });
    return { ok: true, appId: req.appId, path: targetDir };
  } catch (error: unknown) {
    if (error instanceof ExternalOpenError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new ExternalOpenError(`启动 ${descriptor.label} 失败: ${detail}`, 500);
  }
}
