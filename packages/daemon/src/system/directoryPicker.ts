import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import type { PickDirectoryResponse } from '@crewdesk/shared';

const execFileAsync = promisify(execFile);

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type ExecFileFn = (
  command: string,
  args: string[],
  options: { timeout: number },
) => Promise<ExecResult>;

/**
 * 目录选择失败错误（非用户主动取消）。
 *
 * 与用户点击“取消”区分开：取消是正常交互，返回 `{ canceled: true, path: null }`；
 * 只有缺少系统弹窗工具或权限异常时才抛此错误。
 */
export class DirectoryPickerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectoryPickerError';
  }
}

function normalizeSelectedPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  // AppleScript `POSIX path of` 对目录会带末尾斜杠（根目录 `/` 除外），统一规范化。
  return path.resolve(trimmed);
}

function isCancelError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; stderr?: unknown; message?: unknown };
  const stderr = typeof record.stderr === 'string' ? record.stderr : '';
  const message = typeof record.message === 'string' ? record.message : '';
  // macOS osascript 取消固定返回 (-128) / User canceled；zenity/kdialog 取消返回退出码 1 且无错误输出。
  return (
    stderr.includes('-128') ||
    stderr.toLowerCase().includes('user canceled') ||
    message.includes('-128') ||
    (record.code === 1 && stderr.trim().length === 0)
  );
}

const defaultExecFile: ExecFileFn = (command, args, options) => execFileAsync(command, args, options);

/**
 * 调起操作系统原生的文件夹选择对话框，返回所选目录的磁盘绝对路径。
 *
 * 为什么不由浏览器 `<input webkitdirectory>` 直接选择：
 * - 浏览器出于安全沙箱限制，不会把本地目录的绝对路径暴露给网页 JS；
 * - Daemon 本身运行在用户本机，由本机进程唤起系统原生 Finder/文件管理器窗口，
 *   既符合桌面级体验，又能拿到真实绝对路径供 Git Worktree 使用。
 */
export async function pickNativeDirectory(
  deps: { platform?: NodeJS.Platform; exec?: ExecFileFn } = {},
): Promise<PickDirectoryResponse> {
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExecFile;

  try {
    if (platform === 'darwin') {
      const { stdout } = await exec(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择 CrewDesk 目标工作目录")'],
        { timeout: 120_000 },
      );
      const selected = normalizeSelectedPath(stdout);
      if (selected.length === 0) {
        return { canceled: true, path: null };
      }
      return { canceled: false, path: selected };
    }

    if (platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
        '$d.Description = "选择 CrewDesk 目标工作目录";',
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
      ].join(' ');
      const { stdout } = await exec('powershell', ['-NoProfile', '-Command', psScript], {
        timeout: 120_000,
      });
      const selected = normalizeSelectedPath(stdout);
      if (selected.length === 0) {
        return { canceled: true, path: null };
      }
      return { canceled: false, path: selected };
    }

    // Linux 尝试 zenity
    const { stdout } = await exec(
      'zenity',
      ['--file-selection', '--directory', '--title=选择 CrewDesk 目标工作目录'],
      { timeout: 120_000 },
    );
    const selected = normalizeSelectedPath(stdout);
    if (selected.length === 0) {
      return { canceled: true, path: null };
    }
    return { canceled: false, path: selected };
  } catch (error: unknown) {
    if (isCancelError(error)) {
      return { canceled: true, path: null };
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new DirectoryPickerError(`调起系统目录选择器失败: ${detail}`);
  }
}
