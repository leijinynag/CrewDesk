import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  isQuotaErrorText,
  type AgentAdapter,
  type AgentRunResult,
  type AdapterParseContext,
  type NormalizedEventDraft,
} from '../base.js';
import { ClaudeAdapter, parseClaudeStreamLine } from '../claude.js';
import { CodexAdapter, parseCodexJsonLine } from '../codex.js';
import { PiAdapter, parsePiRpcLine } from '../pi.js';
import { ProcessManager } from '../processManager.js';

const CTX: AdapterParseContext = { taskId: 'task-1', nodeId: 'node-1', agentId: 'mock' };

function makeMockBinary(script: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-adapter-'));
  const file = path.join(dir, 'mock-cli.cjs');
  writeFileSync(file, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  return file;
}

interface RunOutcome {
  result: AgentRunResult;
  events: NormalizedEventDraft[];
}

async function runAdapter(
  adapter: AgentAdapter,
  binaryPath: string,
  options: {
    prompt?: string;
    sessionId?: string;
    sessionDir?: string;
    ephemeralSession?: boolean;
    model?: string;
    signal?: AbortSignal;
  } = {},
): Promise<RunOutcome> {
  const events: NormalizedEventDraft[] = [];
  const result = await adapter.run({
    taskId: 'task-1',
    nodeId: 'node-1',
    agentId: adapter.adapterType,
    cwd: process.cwd(),
    prompt: options.prompt ?? '请完成测试',
    binaryPath,
    model: options.model,
    sessionId: options.sessionId,
    sessionDir: options.sessionDir,
    ephemeralSession: options.ephemeralSession,
    signal: options.signal ?? new AbortController().signal,
    onEvent: (event) => events.push(event),
  });
  return { result, events };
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

describe('CodexAdapter 纯解析函数', () => {
  it('解析 thread.started 并提取 sessionId', () => {
    const parsed = parseCodexJsonLine(
      JSON.stringify({ type: 'thread.started', thread_id: 'sess-codex-1' }),
      CTX,
    );
    expect(parsed.sessionId).toBe('sess-codex-1');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.type).toBe('node.step');
  });

  it('解析 agent_message 为 text_delta 并更新 finalText', () => {
    const parsed = parseCodexJsonLine(
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '你好，世界' } }),
      CTX,
    );
    expect(parsed.finalText).toBe('你好，世界');
    expect(parsed.events[0]).toMatchObject({ type: 'node.text_delta', summary: '你好，世界' });
  });

  it('未知事件宽容降级为 node.step', () => {
    const parsed = parseCodexJsonLine(JSON.stringify({ type: 'mystery.event', foo: 1 }), CTX);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.type).toBe('node.step');
    expect(parsed.events[0]?.summary).toContain('mystery.event');
  });

  it('识别 429 限流并产出 quota_exceeded', () => {
    const parsed = parseCodexJsonLine(JSON.stringify({ type: 'error', message: 'HTTP 429 rate_limit exceeded' }), CTX);
    expect(parsed.quotaExceeded).toBe(true);
    expect(parsed.events[0]?.type).toBe('node.quota_exceeded');
  });
});

describe('PiAdapter 纯解析函数', () => {
  it('解析 tool_execution_start 为 tool_call 并提取参数摘要（含嵌套 args 与 result.content）', () => {
    const readParsed = parsePiRpcLine(
      JSON.stringify({ type: 'tool_execution_start', toolName: 'read_file', path: 'src/a.ts' }),
      CTX,
    );
    expect(readParsed.events[0]?.type).toBe('node.tool_call');
    expect(readParsed.events[0]?.summary).toBe('读取文件 src/a.ts');

    const start = parsePiRpcLine(
      JSON.stringify({
        type: 'tool_execution_start',
        toolCallId: 'call_01',
        toolName: 'bash',
        args: { command: 'echo hello', timeout: null },
      }),
      CTX,
    );
    expect(start.events[0]?.summary).toBe('执行命令 echo hello');
    expect(start.events[0]?.payload).toMatchObject({
      tool: 'bash',
      toolCallId: 'call_01',
      param: 'echo hello',
      input: { command: 'echo hello' },
    });

    const end = parsePiRpcLine(
      JSON.stringify({
        type: 'tool_execution_end',
        toolCallId: 'call_01',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'hello\n' }] },
        isError: false,
        durationMs: 9,
      }),
      CTX,
    );
    expect(end.events[0]?.type).toBe('node.tool_result');
    expect(end.events[0]?.payload).toMatchObject({
      tool: 'bash',
      toolCallId: 'call_01',
      durationMs: 9,
      output: 'hello\n',
    });
  });

  it('解析 message_update text_delta', () => {
    const parsed = parsePiRpcLine(
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', text: '完成' } }),
      CTX,
    );
    expect(parsed.events[0]?.type).toBe('node.text_delta');
    expect(parsed.events[0]?.summary).toBe('完成');
  });

  it('解析 agent_end 标记 finished', () => {
    const parsed = parsePiRpcLine(JSON.stringify({ type: 'agent_end' }), CTX);
    expect(parsed.finished).toBe(true);
  });

  it('识别 response success=false 的限流错误', () => {
    const parsed = parsePiRpcLine(
      JSON.stringify({ type: 'response', id: 'rpc-1', success: false, error: '429 too many requests' }),
      CTX,
    );
    expect(parsed.quotaExceeded).toBe(true);
    expect(parsed.events[0]?.type).toBe('node.quota_exceeded');
  });
});

describe('ClaudeAdapter 纯解析函数', () => {
  it('解析 system 事件提取 session_id', () => {
    const parsed = parseClaudeStreamLine(JSON.stringify({ type: 'system', session_id: 'sess-claude-1' }), CTX);
    expect(parsed.sessionId).toBe('sess-claude-1');
    expect(parsed.events[0]?.type).toBe('node.step');
  });

  it('解析 assistant 的 text/thinking/tool_use', () => {
    const parsed = parseClaudeStreamLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: '你好' },
            { type: 'thinking', thinking: '思考中' },
            { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      }),
      CTX,
    );
    expect(parsed.events.map((event) => event.type)).toEqual(['node.text_delta', 'node.thinking', 'node.tool_call']);
    expect(parsed.finalText).toBe('你好');
  });

  it('解析 user tool_result 为 tool_result', () => {
    const parsed = parseClaudeStreamLine(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file list' }] },
      }),
      CTX,
    );
    expect(parsed.events[0]?.type).toBe('node.tool_result');
    expect((parsed.events[0]?.payload as { toolUseId?: string }).toolUseId).toBe('tool-1');
  });

  it('识别 result is_error 的限流错误', () => {
    const parsed = parseClaudeStreamLine(
      JSON.stringify({ type: 'result', is_error: true, result: 'insufficient_quota: 请稍后再试' }),
      CTX,
    );
    expect(parsed.quotaExceeded).toBe(true);
    expect(parsed.events[0]?.type).toBe('node.quota_exceeded');
  });

  it('isQuotaErrorText 不把 UUID 中的 4290 误判为 429 限流', () => {
    expect(isQuotaErrorText("Warning: No session '402b0214-cf72-4290-b976-1c550dafbbfe'")).toBe(false);
    expect(isQuotaErrorText('HTTP 429 too many requests')).toBe(true);
  });
});

describe('适配器端到端 Mock 子进程', () => {
  it('CodexAdapter 完整生命周期：stdin 传参、sessionId 提取与文本事件', async () => {
    const captureFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'crewdesk-stdin-')), 'input.txt');
    const binaryPath = makeMockBinary(`
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(captureFile)}, input);
  const lines = [
    { type: 'thread.started', thread_id: 'sess-codex-e2e' },
    { type: 'item.completed', item: { type: 'agent_message', text: '你好，世界' } },
  ];
  for (const line of lines) process.stdout.write(JSON.stringify(line) + '\\n');
});
`);

    const manager = new ProcessManager();
    const adapter = new CodexAdapter(manager);
    const { result, events } = await runAdapter(adapter, binaryPath, { prompt: '写一段代码' });

    expect(result.sessionId).toBe('sess-codex-e2e');
    expect(result.finalText).toBe('你好，世界');
    expect(result.exitCode).toBe(0);
    expect(events.some((event) => event.type === 'node.text_delta')).toBe(true);
    expect(readFileSync(captureFile, 'utf8')).toBe('写一段代码');
  });

  it('CodexAdapter 非零退出时上报 stderr 错误', async () => {
    const binaryPath = makeMockBinary(`
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stderr.write('mock codex failure');
  process.exit(3);
});
`);

    const adapter = new CodexAdapter(new ProcessManager());
    const { result } = await runAdapter(adapter, binaryPath);

    expect(result.exitCode).toBe(3);
    expect(result.errorMessage).toContain('mock codex failure');
  });

  it('CodexAdapter 遇到 429 时 quotaExceeded=true 并产出 node.quota_exceeded', async () => {
    const binaryPath = makeMockBinary(`
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'error', message: 'HTTP 429 rate_limit exceeded' }) + '\\n');
});
`);

    const adapter = new CodexAdapter(new ProcessManager());
    const { result, events } = await runAdapter(adapter, binaryPath);

    expect(result.quotaExceeded).toBe(true);
    expect(events.some((event) => event.type === 'node.quota_exceeded')).toBe(true);
  });

  it('PiAdapter 收到 agent_end 后优雅结束 stdin 并收敛，且默认持久化并返回 sessionId', async () => {
    const captureFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'crewdesk-pi-stdin-')), 'input.txt');
    const argvFile = path.join(path.dirname(captureFile), 'argv.json');
    const sessionDir = path.join(path.dirname(captureFile), 'sessions');
    const binaryPath = makeMockBinary(`
const fs = require('node:fs');
let started = false;
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (started) return;
  started = true;
  fs.writeFileSync(${JSON.stringify(captureFile)}, chunk);
  const request = JSON.parse(chunk);
  const lines = [
    { type: 'response', id: request.id, success: true },
    { type: 'tool_execution_start', toolName: 'read_file', path: 'src/a.ts' },
    { type: 'tool_execution_end', toolName: 'read_file', isError: false, output: 'content' },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', text: '完成' } },
    { type: 'message_end', assistantMessage: { text: '完成' } },
    { type: 'agent_end' },
  ];
  for (const line of lines) process.stdout.write(JSON.stringify(line) + '\\n');
});
process.stdin.on('end', () => process.exit(0));
`);

    const manager = new ProcessManager();
    const adapter = new PiAdapter(manager);
    const { result, events } = await runAdapter(adapter, binaryPath, {
      prompt: '查看 src/a.ts',
      sessionDir,
    });

    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBeTruthy();
    expect(events.some((event) => event.type === 'node.tool_call')).toBe(true);
    expect(events.some((event) => event.type === 'node.tool_result')).toBe(true);
    expect(events.some((event) => event.type === 'node.text_delta')).toBe(true);
    const captured = readFileSync(captureFile, 'utf8');
    expect(JSON.parse(captured)).toMatchObject({ type: 'prompt', message: '查看 src/a.ts' });

    const argv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
    expect(argv).toContain('--session-id');
    expect(argv).toContain(result.sessionId);
    expect(argv).toContain('--session-dir');
    expect(argv).toContain(sessionDir);
    expect(argv).not.toContain('--no-session');

    // ephemeralSession: true 时回退 --no-session 且不分配 sessionId
    const ephemeral = await runAdapter(adapter, binaryPath, {
      prompt: '临时审阅',
      ephemeralSession: true,
    });
    expect(ephemeral.result.sessionId).toBeUndefined();
    const ephArgv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
    expect(ephArgv).toContain('--no-session');
  });

  it('ClaudeAdapter 完整生命周期：thinking/tool_use/tool_result/result', async () => {
    const captureFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'crewdesk-claude-stdin-')), 'input.txt');
    const binaryPath = makeMockBinary(`
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(captureFile)}, input);
  const lines = [
    { type: 'system', session_id: 'sess-claude-e2e' },
    { type: 'assistant', message: { content: [
      { type: 'thinking', thinking: '先查看文件' },
      { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
    ] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file list' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '完成' }] } },
    { type: 'result', result: '完成', session_id: 'sess-claude-e2e', is_error: false },
  ];
  for (const line of lines) process.stdout.write(JSON.stringify(line) + '\\n');
});
`);

    const adapter = new ClaudeAdapter(new ProcessManager());
    const { result, events } = await runAdapter(adapter, binaryPath, { prompt: '列出文件' });

    expect(result.sessionId).toBe('sess-claude-e2e');
    expect(result.finalText).toBe('完成');
    expect(result.exitCode).toBe(0);
    expect(events.some((event) => event.type === 'node.thinking')).toBe(true);
    expect(events.some((event) => event.type === 'node.tool_call')).toBe(true);
    expect(events.some((event) => event.type === 'node.tool_result')).toBe(true);
    expect(readFileSync(captureFile, 'utf8')).toBe('列出文件');
  });

  it('AbortSignal 中途取消可终止子进程并返回 aborted', async () => {
    const binaryPath = makeMockBinary(`
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'sess-abort' }) + '\\n');
  setInterval(() => {}, 1000);
});
`);

    const manager = new ProcessManager();
    const adapter = new CodexAdapter(manager);
    const controller = new AbortController();

    const runPromise = runAdapter(adapter, binaryPath, { signal: controller.signal });
    await waitFor(() => manager.activeCount() === 1);
    controller.abort();

    const { result } = await runPromise;
    expect(result.aborted).toBe(true);
    expect(manager.activeCount()).toBe(0);
  });

  it('model 传入 default 或空白时自动省略 --model/-m 参数，交由本地 CLI 选用默认模型', async () => {
    const argsCapture = path.join(mkdtempSync(path.join(os.tmpdir(), 'crewdesk-model-default-')), 'args.json');
    const binaryPath = makeMockBinary(`
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsCapture)}, JSON.stringify(process.argv.slice(2)));
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('"prompt"')) {
    process.stdout.write(JSON.stringify({ type: 'agent_settled', aborted: false }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { text: 'ok' } }) + '\\n');
  }
});
`);

    const pi = new PiAdapter(new ProcessManager());
    const { result } = await runAdapter(pi, binaryPath, { model: 'default', prompt: 'hi' });
    expect(result.exitCode).toBe(0);
    expect(result.finalText).toBe('ok');
    const argv = JSON.parse(readFileSync(argsCapture, 'utf8')) as string[];
    expect(argv).not.toContain('--model');
    expect(argv).not.toContain('default');
  });
});
