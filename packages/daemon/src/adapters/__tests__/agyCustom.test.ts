import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildAgyArgs, parseAgyStreamLine } from '../agy.js';
import {
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
  type AdapterParseContext,
  type NormalizedEventDraft,
} from '../base.js';
import { CustomCliAdapter } from '../custom.js';
import { AgyAdapter } from '../agy.js';
import { ProcessManager } from '../processManager.js';

const CTX: AdapterParseContext = { taskId: 'task-1', nodeId: 'node-1', agentId: 'agy' };

function makeMockBinary(script: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-agycustom-'));
  const file = path.join(dir, 'mock-cli.cjs');
  writeFileSync(file, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  return file;
}

function makeRunOptions(overrides: Partial<AgentRunOptions> = {}): AgentRunOptions {
  return {
    taskId: 'task-1',
    nodeId: 'node-1',
    agentId: 'agy',
    cwd: '/tmp/crewdesk',
    prompt: '请完成测试',
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  };
}

interface RunAdapterOptions {
  prompt?: string;
  sessionId?: string;
  model?: string;
  signal?: AbortSignal;
  extraArgs?: string[];
  jsonSchemaPath?: string;
  executionMode?: 'plan' | 'edit';
  cwd?: string;
}

async function runAdapter(
  adapter: AgentAdapter,
  binaryPath: string,
  options: RunAdapterOptions = {},
): Promise<{ result: AgentRunResult; events: NormalizedEventDraft[] }> {
  const events: NormalizedEventDraft[] = [];
  const result = await adapter.run({
    taskId: 'task-1',
    nodeId: 'node-1',
    agentId: adapter.adapterType,
    cwd: options.cwd ?? process.cwd(),
    prompt: options.prompt ?? '请完成测试',
    binaryPath,
    model: options.model,
    sessionId: options.sessionId,
    extraArgs: options.extraArgs,
    jsonSchemaPath: options.jsonSchemaPath,
    executionMode: options.executionMode,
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

describe('parseAgyStreamLine 纯函数（对齐 agy 1.5.25 NDJSON）', () => {
  it('解析 init 提取 conversation_id 并产出会话步骤', () => {
    const parsed = parseAgyStreamLine(
      JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { conversation_id: 'conv-1' } }),
      CTX,
    );
    expect(parsed.sessionId).toBe('conv-1');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({ type: 'node.step', summary: '已建立 Agy 会话' });
  });

  it('解析 step_update 的 agent_response thinking_delta 与 text_delta', () => {
    const parsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_type: 'agent_response',
          thinking_delta: '正在思考',
          text_delta: '回答内容',
        },
      }),
      CTX,
    );
    expect(parsed.sessionId).toBe('conv-1');
    expect(parsed.events.map((event) => event.type)).toEqual(['node.thinking', 'node.text_delta']);
    expect(parsed.events[0]?.payload).toMatchObject({ text: '正在思考' });
    expect(parsed.events[1]?.payload).toMatchObject({ delta: '回答内容' });
  });

  it('解析 step_update 工具调用：RUNNING -> tool_call，DONE -> tool_result', () => {
    const running = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool_call',
          tool_name: 'bash',
          tool_call_id: 'call-1',
          state: 'RUNNING',
          input: { command: 'ls' },
        },
      }),
      CTX,
    );
    expect(running.events[0]?.type).toBe('node.tool_call');
    expect(running.events[0]?.summary).toBe('执行命令 ls');

    const done = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool_call',
          tool_name: 'bash',
          tool_call_id: 'call-1',
          state: 'DONE',
          output: 'a.ts\n',
        },
      }),
      CTX,
    );
    expect(done.events[0]?.type).toBe('node.tool_result');
    expect(done.events[0]?.payload).toMatchObject({ tool: 'bash', toolCallId: 'call-1', output: 'a.ts\n' });
  });

  it('step_type === user_input 静默跳过', () => {
    const parsed = parseAgyStreamLine(
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', text_delta: '用户输入' } }),
      CTX,
    );
    expect(parsed.events).toHaveLength(0);
  });

  it('解析 result 成功并产出 finalText', () => {
    const parsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '完成' },
      }),
      CTX,
    );
    expect(parsed.sessionId).toBe('conv-1');
    expect(parsed.finalText).toBe('完成');
  });

  it('解析 result 429 限流错误', () => {
    const parsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: { status: 'ERROR', error: 'HTTP 429 rate_limit exceeded' },
      }),
      CTX,
    );
    expect(parsed.quotaExceeded).toBe(true);
    expect(parsed.errorMessage).toContain('429');
    expect(parsed.events[0]?.type).toBe('node.quota_exceeded');
  });

  it('未知事件宽容降级为 node.step，不崩溃', () => {
    const parsed = parseAgyStreamLine(JSON.stringify({ event: 'future_event', foo: 1 }), CTX);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.type).toBe('node.step');
    expect(parsed.events[0]?.summary).toContain('future_event');
  });
});

describe('buildAgyArgs', () => {
  it('--print 必须与 prompt 绑定在同一参数，且各模式参数正确', () => {
    const args = buildAgyArgs(
      makeRunOptions({
        prompt: 'hello world',
        model: 'gpt-4',
        sessionId: 'sess-1',
        jsonSchemaPath: '/tmp/schema.json',
        executionMode: 'plan',
        extraArgs: ['--verbose'],
      }),
    );

    expect(args).toContain('--output-format');
    expect(args).toContain('stream-json');
    expect(args).toContain('--mode');
    expect(args).toContain('plan');
    expect(args).toContain('--model');
    expect(args).toContain('gpt-4');
    expect(args).toContain('--resume');
    expect(args).toContain('sess-1');
    expect(args).toContain('--json-schema');
    expect(args).toContain('/tmp/schema.json');
    expect(args).toContain('--verbose');
    expect(args).not.toContain('--print');
    expect(args[args.length - 1]).toBe('--print=hello world');
  });
});

describe('AgyAdapter 端到端 Mock 子进程', () => {
  it('参数准确传入（--print 绑定、--mode plan、--json-schema、--resume）并产出 finalText 与 sessionId', async () => {
    const argsCapture = path.join(mkdtempSync(path.join(os.tmpdir(), 'crewdesk-agy-args-')), 'args.json');
    const binaryPath = makeMockBinary(`
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsCapture)}, JSON.stringify(process.argv.slice(2)));
const lines = [
  { event: 'init', conversation_id: 'conv-e2e', init: { conversation_id: 'conv-e2e' } },
  { event: 'result', result: { conversation_id: 'conv-e2e', status: 'SUCCESS', response: '完成' } },
];
for (const line of lines) process.stdout.write(JSON.stringify(line) + '\\n');
`);

    const adapter = new AgyAdapter(new ProcessManager());
    const { result } = await runAdapter(adapter, binaryPath, {
      prompt: 'hello world',
      model: 'gpt-4',
      sessionId: 'sess-1',
      jsonSchemaPath: '/tmp/schema.json',
      executionMode: 'plan',
      extraArgs: ['--verbose'],
    });

    expect(result.sessionId).toBe('conv-e2e');
    expect(result.finalText).toBe('完成');
    expect(result.exitCode).toBe(0);

    const argv = JSON.parse(readFileSync(argsCapture, 'utf8')) as string[];
    expect(argv).toContain('--mode');
    expect(argv).toContain('plan');
    expect(argv).toContain('--json-schema');
    expect(argv).toContain('/tmp/schema.json');
    expect(argv).toContain('--resume');
    expect(argv).toContain('sess-1');
    expect(argv).not.toContain('--print');
    expect(argv[argv.length - 1]).toBe('--print=hello world');
  });

  it('收到 result 429 时 quotaExceeded=true', async () => {
    const binaryPath = makeMockBinary(`
process.stdin.resume();
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: '429 too many requests' } }) + '\\n');
`);

    const adapter = new AgyAdapter(new ProcessManager());
    const { result, events } = await runAdapter(adapter, binaryPath);

    expect(result.quotaExceeded).toBe(true);
    expect(events.some((event) => event.type === 'node.quota_exceeded')).toBe(true);
  });

  it('AbortSignal 中途取消可终止子进程并回收，不留孤儿进程', async () => {
    const binaryPath = makeMockBinary(`
process.stdin.resume();
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-abort' }) + '\\n');
setInterval(() => {}, 1000);
`);

    const manager = new ProcessManager();
    const adapter = new AgyAdapter(manager);
    const controller = new AbortController();

    const runPromise = runAdapter(adapter, binaryPath, { signal: controller.signal });
    await waitFor(() => manager.activeCount() === 1);
    controller.abort();

    const { result } = await runPromise;
    expect(result.aborted).toBe(true);
    expect(manager.activeCount()).toBe(0);
  });
});

describe('CustomCliAdapter', () => {
  it('extraArgs 含 {prompt}/{cwd} 占位符时替换进参数而非 stdin', async () => {
    const argsCapture = path.join(mkdtempSync(path.join(os.tmpdir(), 'crewdesk-custom-args-')), 'args.json');
    const binaryPath = makeMockBinary(`
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsCapture)}, JSON.stringify(process.argv.slice(2)));
`);

    const adapter = new CustomCliAdapter(new ProcessManager());
    const { result } = await runAdapter(adapter, binaryPath, {
      prompt: '自定义提示',
      cwd: process.cwd(),
      extraArgs: ['--prompt', '{prompt}', '--dir', '{cwd}'],
    });

    expect(result.exitCode).toBe(0);
    const argv = JSON.parse(readFileSync(argsCapture, 'utf8')) as string[];
    expect(argv).toEqual(['--prompt', '自定义提示', '--dir', process.cwd()]);
  });

  it('无占位符时通过 stdin 注入 prompt 并按行发 text_delta', async () => {
    const stdinCapture = path.join(mkdtempSync(path.join(os.tmpdir(), 'crewdesk-custom-stdin-')), 'stdin.txt');
    const binaryPath = makeMockBinary(`
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(stdinCapture)}, input);
  process.stdout.write('第一行\\n第二行\\n');
});
`);

    const adapter = new CustomCliAdapter(new ProcessManager());
    const { result, events } = await runAdapter(adapter, binaryPath, { prompt: 'stdin提示', extraArgs: [] });

    expect(readFileSync(stdinCapture, 'utf8')).toBe('stdin提示');
    expect(result.finalText).toBe('第一行\n第二行');
    const textEvents = events.filter((event) => event.type === 'node.text_delta');
    // SSEReducer 会在 80ms 窗口内合并同一节点的连续 text_delta，因此只保留一条汇总事件。
    expect(textEvents).toHaveLength(1);
    expect(textEvents[0]?.summary).toBe('第一行第二行');
  });
});
