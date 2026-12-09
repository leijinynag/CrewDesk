import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { startDaemonServer, type DaemonServerHandle } from '../../server.js';
import { createWorkerSubWorktree, cleanupSubWorktree } from '../subWorktreeManager.js';
import {
  executeWorktreeHooks,
  parseCrewdeskHooksContent,
  resolveEffectiveWorktreeHooks,
  resolveSafeRelativePath,
} from '../worktreeHooks.js';
import { cleanupTaskWorktree, prepareTaskWorkspace } from '../worktreeManager.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createRepo(): string {
  const dir = makeTempDir('crewdesk-hooks-repo-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# Hooks Test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h !== undefined) await h.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('WorktreeHooks (.crewdesk.yaml + UI 配置合并与安全执行)', () => {
  it('解析 .crewdesk.yaml 并与本机 UI 钩子叠加合并（env 同名以 UI 覆盖）', () => {
    const repoDir = createRepo();
    writeFileSync(
      path.join(repoDir, '.crewdesk.yaml'),
      [
        '# 团队共享钩子配置',
        'copyFiles:',
        '  - .env.shared',
        'symlinkDirs: [".cache-build"]',
        'setupCommands:',
        '  - "echo boot > boot.txt"',
        'env:',
        '  PORT: "5173"',
        '  MODE: shared',
      ].join('\n'),
      'utf8',
    );

    const parsed = parseCrewdeskHooksContent(
      readFileSync(path.join(repoDir, '.crewdesk.yaml'), 'utf8'),
      path.join(repoDir, '.crewdesk.yaml'),
    );
    expect(parsed.warnings).toEqual([]);
    expect(parsed.hooks?.copyFiles).toEqual(['.env.shared']);
    expect(parsed.hooks?.symlinkDirs).toEqual(['.cache-build']);
    expect(parsed.hooks?.setupCommands).toEqual(['echo boot > boot.txt']);
    expect(parsed.hooks?.env).toEqual({ PORT: '5173', MODE: 'shared' });

    const merged = resolveEffectiveWorktreeHooks(repoDir, {
      copyFiles: ['.env.local', '.env.shared'],
      symlinkDirs: ['.turbo'],
      setupCommands: ['echo local > local.txt'],
      env: { PORT: '5199', EXTRA: 'yes' },
    });

    expect(merged.yamlDetected).toBe(true);
    expect(merged.effectiveHooks.copyFiles).toEqual(['.env.shared', '.env.local']);
    expect(merged.effectiveHooks.symlinkDirs).toEqual(['.cache-build', '.turbo']);
    expect(merged.effectiveHooks.setupCommands).toEqual(['echo boot > boot.txt', 'echo local > local.txt']);
    expect(merged.effectiveHooks.env).toEqual({ PORT: '5199', MODE: 'shared', EXTRA: 'yes' });
  });

  it('创建任务主 Worktree 与子 Worktree 自动执行拷贝、自定义软链与 setup 命令，且清理绝不伤及原目录', async () => {
    const repoDir = createRepo();
    writeFileSync(path.join(repoDir, '.env.local'), 'SECRET=123\n', 'utf8');
    mkdirSync(path.join(repoDir, '.custom-cache'), { recursive: true });
    writeFileSync(path.join(repoDir, '.custom-cache', 'cache.bin'), 'warm\n', 'utf8');
    writeFileSync(
      path.join(repoDir, '.crewdesk.yaml'),
      [
        'copyFiles:',
        '  - .env.local',
        'symlinkDirs:',
        '  - .custom-cache',
        'setupCommands:',
        '  - "node -e \\"require(\'fs\').writeFileSync(\'.hook-ran\', process.env.CREWDESK_HOOK_TAG + \':\' + process.env.CREWDESK_BRANCH)\\""',
        'env:',
        '  CREWDESK_HOOK_TAG: ok',
      ].join('\n'),
      'utf8',
    );

    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(handle);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '钩子联动测试', targetDir: repoDir, engineId: 'pi' }),
    });
    expect(createRes.status).toBe(201);
    const { task } = (await createRes.json()) as { task: Task };

    // 主 Worktree 已拿到拷贝文件、自定义软链及 setup 产物，并写入事件流记录。
    expect(readFileSync(path.join(task.worktreePath!, '.env.local'), 'utf8')).toBe('SECRET=123\n');
    expect(readFileSync(path.join(task.worktreePath!, '.custom-cache', 'cache.bin'), 'utf8')).toBe('warm\n');
    expect(readFileSync(path.join(task.worktreePath!, '.hook-ran'), 'utf8')).toBe(`ok:${task.branchName}`);
    const events = handle.repos.listEventsAfter(task.id, 0);
    expect(events.some((e) => e.agentId === 'worktree-hooks')).toBe(true);

    // 子 Worktree 同样触发钩子，且清理子 Worktree 与主 Worktree 后原目录 `.custom-cache` 必须完好。
    const subHandle = await createWorkerSubWorktree(task, 'w1');
    expect(readFileSync(path.join(subHandle.worktreePath, '.env.local'), 'utf8')).toBe('SECRET=123\n');
    expect(readFileSync(path.join(subHandle.worktreePath, '.custom-cache', 'cache.bin'), 'utf8')).toBe('warm\n');
    await cleanupSubWorktree(subHandle);
    await cleanupTaskWorktree(task);

    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(readFileSync(path.join(repoDir, '.custom-cache', 'cache.bin'), 'utf8')).toBe('warm\n');
  });

  it('负向防护：严禁路径穿越 ../secret 与命令超时卡死', async () => {
    const repoDir = createRepo();
    const prep = await prepareTaskWorkspace('t-safe', repoDir);

    expect(resolveSafeRelativePath(repoDir, '../etc/passwd')).toBeNull();
    expect(resolveSafeRelativePath(repoDir, '/etc/passwd')).toBeNull();

    const result = await executeWorktreeHooks({
      repoRoot: repoDir,
      worktreePath: prep.worktreePath!,
      branchName: prep.branchName!,
      hooks: {
        copyFiles: ['../outside.txt', 'missing.env'],
        symlinkDirs: ['../../escape'],
        setupCommands: ['node -e "setTimeout(() => {}, 5000)"'],
        env: {},
      },
      timeoutMs: 120,
    });

    expect(result.copiedFiles).toEqual([]);
    expect(result.symlinkedDirs).toEqual([]);
    expect(result.warnings.some((w) => w.includes('越界') || w.includes('非法'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('不存在'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('超时'))).toBe(true);
    await cleanupTaskWorktree({
      isGitRepo: true,
      targetDir: repoDir,
      worktreePath: prep.worktreePath,
      branchName: prep.branchName,
    });
  });
});
