import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  AgentAdapter,
  AgentRunResult,
  NormalizedEventDraft,
} from '../base.js';
import { AgyAdapter } from '../agy.js';
import { ClaudeAdapter } from '../claude.js';
import { CodexAdapter } from '../codex.js';
import { CustomCliAdapter } from '../custom.js';
import { PiAdapter } from '../pi.js';
import { ProcessManager } from '../processManager.js';
import { detectQuotaSignal, QuotaWatchdog, resolveHeartbeatTimeoutMs } from '../quotaDetector.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempCwd(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-quota-cwd-'));
  tempDirs.push(dir);
  return dir;
}

function makeMockBinary(script: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-quota-bin-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'mock-cli.cjs');
  writeFileSync(file, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  return file;
}

function makeFreezeBinary(quotaText: string): string {
  // 先在 cwd 写入 wip.txt，再向 stderr 输出限流/认证错误并挂起 30 秒，
  // 用于验证适配器会立即冻结且绝不回滚磁盘上已落地的改动。
  return makeMockBinary(`
const fs = require('node:fs');
fs.writeFileSync(process.cwd() + '/wip.txt', '现场快照-完整');
process.stdin.resume();
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stderr.write(${JSON.stringify(quotaText)} + '\\n');
  setTimeout(() => {}, 30000);
});
process.stderr.write(${JSON.stringify(quotaText)} + '\\n');
setTimeout(() => {}, 30000);
`);
}

interface RunOutcome {
  result: AgentRunResult;
  events: NormalizedEventDraft[];
  elapsedMs: number;
}

async function runAdapter(
  adapter: AgentAdapter,
  binaryPath: string,
  options: {
    cwd: string;
    signal?: AbortSignal;
    heartbeatTimeoutMs?: number;
    prompt?: string;
  },
): Promise<RunOutcome> {
  const events: NormalizedEventDraft[] = [];
  const startedAt = Date.now();
  const result = await adapter.run({
    taskId: 'task-quota',
    nodeId: 'node-quota',
    agentId: adapter.adapterType,
    cwd: options.cwd,
    prompt: options.prompt ?? '请完成测试',
    binaryPath,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs,
    signal: options.signal ?? new AbortController().signal,
    onEvent: (event) => events.push(event),
  });
  return { result, events, elapsedMs: Date.now() - startedAt };
}

function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('waitFor 超时'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe('detectQuotaSignal 纯函数探测', () => {
  it('覆盖 429 与限流 / 额度类关键字', () => {
    expect(detectQuotaSignal('HTTP 429 Too Many Requests')?.category).toBe('rate_limit');
    expect(detectQuotaSignal('rate_limit_exceeded')?.category).toBe('rate_limit');
    expect(detectQuotaSignal('insufficient_quota')?.category).toBe('rate_limit');
    expect(detectQuotaSignal('RESOURCE_EXHAUSTED')?.category).toBe('rate_limit');
    expect(detectQuotaSignal('credit balance too low')?.category).toBe('rate_limit');
  });

  it('覆盖 401 与认证失效类关键字', () => {
    expect(detectQuotaSignal('401 Unauthorized')?.category).toBe('auth_error');
    expect(detectQuotaSignal('invalid_api_key')?.category).toBe('auth_error');
    expect(detectQuotaSignal('not logged in')?.category).toBe('auth_error');
  });

  it('不把 UUID 中的 4290、端口号 14012 或普通编译错误误报为限流', () => {
    expect(detectQuotaSignal('550e8400-e29b-4290-b976-1c550dafbbfe')).toBeNull();
    expect(detectQuotaSignal('listening on port 14012')).toBeNull();
    expect(detectQuotaSignal('TypeError: cannot read properties of undefined')).toBeNull();
  });

  it('rawText 超过 500 字符时截断', () => {
    const signal = detectQuotaSignal(`rate_limit ${'x'.repeat(600)}`);
    expect(signal?.rawText).toHaveLength(500);
  });
});

describe('resolveHeartbeatTimeoutMs', () => {
  it('显式值 <= 0 时关闭看门狗，正值原样返回', () => {
    expect(resolveHeartbeatTimeoutMs(150)).toBe(150);
    expect(resolveHeartbeatTimeoutMs(0)).toBe(0);
    expect(resolveHeartbeatTimeoutMs(-1)).toBe(0);
  });

  it('未显式传值且无环境变量时回退默认 5 分钟', () => {
    const prev = process.env.CREWDESK_HEARTBEAT_TIMEOUT_MS;
    delete process.env.CREWDESK_HEARTBEAT_TIMEOUT_MS;
    try {
      expect(resolveHeartbeatTimeoutMs()).toBe(300_000);
    } finally {
      if (prev === undefined) {
        delete process.env.CREWDESK_HEARTBEAT_TIMEOUT_MS;
      } else {
        process.env.CREWDESK_HEARTBEAT_TIMEOUT_MS = prev;
      }
    }
  });
});

describe('QuotaWatchdog 幂等触发', () => {
  it('inspectText 命中后 recordSignal / 后续文本只触发一次 onTriggered', () => {
    let fired = 0;
    const watchdog = new QuotaWatchdog({
      heartbeatTimeoutMs: 0,
      onTriggered: () => {
        fired += 1;
      },
    });

    const signal = watchdog.inspectText('rate_limit_exceeded');
    expect(signal).not.toBeNull();
    if (signal !== null) watchdog.recordSignal(signal);
    watchdog.inspectText('401 Unauthorized');

    expect(fired).toBe(1);
    expect(watchdog.isTriggered()).toBe(true);
    expect(watchdog.getSignal()?.category).toBe('rate_limit');
    watchdog.dispose();
  });
});

describe('适配器实时冻结：终止失控进程且磁盘现场零丢失', () => {
  const cases: Array<{
    label: string;
    text: string;
    category: 'rate_limit' | 'auth_error';
    make: () => AgentAdapter;
  }> = [
    {
      label: 'CodexAdapter',
      text: 'HTTP 429 rate_limit exceeded',
      category: 'rate_limit',
      make: () => new CodexAdapter(new ProcessManager()),
    },
    {
      label: 'PiAdapter',
      text: '401 Unauthorized: invalid_api_key',
      category: 'auth_error',
      make: () => new PiAdapter(new ProcessManager()),
    },
    {
      label: 'ClaudeAdapter',
      text: 'insufficient_quota: 请稍后再试',
      category: 'rate_limit',
      make: () => new ClaudeAdapter(new ProcessManager()),
    },
    {
      label: 'AgyAdapter',
      text: 'resource_exhausted: 容量已耗尽',
      category: 'rate_limit',
      make: () => new AgyAdapter(new ProcessManager()),
    },
    {
      label: 'CustomCliAdapter',
      text: 'not logged in, please login required',
      category: 'auth_error',
      make: () => new CustomCliAdapter(new ProcessManager()),
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.label} 实时捕获信号并在 2500ms 内冻结`, async () => {
      const cwd = makeTempCwd();
      const binaryPath = makeFreezeBinary(testCase.text);
      const adapter = testCase.make();

      const { result, events, elapsedMs } = await runAdapter(adapter, binaryPath, { cwd });

      expect(elapsedMs).toBeLessThan(2500);
      expect(result.quotaExceeded).toBe(true);
      expect(result.aborted).toBe(false);
      expect(result.quotaCategory).toBe(testCase.category);
      expect(result.quotaReason).toBeTruthy();

      const quotaEvents = events.filter((event) => event.type === 'node.quota_exceeded');
      expect(quotaEvents).toHaveLength(1);

      // 冻结只终止失控进程组，绝不回滚或删除 Worktree 内已落地的文件。
      expect(readFileSync(path.join(cwd, 'wip.txt'), 'utf8')).toBe('现场快照-完整');
    });
  }
});

describe('心跳超时看门狗', () => {
  it('沉默挂起子进程 + heartbeatTimeoutMs:150 在 2000ms 内冻结', async () => {
    const cwd = makeTempCwd();
    const binaryPath = makeMockBinary(`
process.stdin.resume();
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  setTimeout(() => {}, 30000);
});
`);
    const adapter = new CodexAdapter(new ProcessManager());

    const { result, events, elapsedMs } = await runAdapter(adapter, binaryPath, {
      cwd,
      heartbeatTimeoutMs: 150,
    });

    expect(elapsedMs).toBeLessThan(2000);
    expect(result.quotaExceeded).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.quotaCategory).toBe('heartbeat_timeout');

    const quotaEvents = events.filter((event) => event.type === 'node.quota_exceeded');
    expect(quotaEvents).toHaveLength(1);
  });
});

describe('外部 AbortSignal 优先级', () => {
  it('外部主动 abort 仍返回 aborted:true 且不误判为限流', async () => {
    const cwd = makeTempCwd();
    const binaryPath = makeMockBinary(`
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  setInterval(() => {}, 1000);
});
`);
    const manager = new ProcessManager();
    const adapter = new CodexAdapter(manager);
    const controller = new AbortController();

    const runPromise = runAdapter(adapter, binaryPath, { cwd, signal: controller.signal });
    await waitFor(() => manager.activeCount() === 1);
    controller.abort();

    const { result } = await runPromise;
    expect(result.aborted).toBe(true);
    expect(result.quotaExceeded).toBe(false);
    expect(manager.activeCount()).toBe(0);
  });
});
