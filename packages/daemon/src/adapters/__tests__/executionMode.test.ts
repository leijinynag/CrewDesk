import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildAgyArgs } from '../agy.js';
import { buildClaudeArgs, ClaudeAdapter } from '../claude.js';
import { buildCodexArgs } from '../codex.js';
import { buildPiArgs } from '../pi.js';
import { ProcessManager } from '../processManager.js';
import type { AgentRunOptions, NormalizedEventDraft } from '../base.js';

const tempDirs: string[] = [];

function makeBaseOptions(overrides: Partial<AgentRunOptions> = {}): AgentRunOptions {
  return {
    taskId: 't-mode',
    nodeId: 'n-mode',
    agentId: 'boss',
    cwd: '/tmp/repo',
    prompt: '请调研现状并给出方案',
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI 适配器原生 Plan / Readonly 模式参数与降级重试', () => {
  it('各适配器在 plan / readonly 模式下注入对应的只读原生参数', () => {
    const agyPlan = buildAgyArgs(makeBaseOptions({ executionMode: 'plan' }));
    expect(agyPlan).toContain('--mode');
    expect(agyPlan[agyPlan.indexOf('--mode') + 1]).toBe('plan');

    const agyReadonly = buildAgyArgs(makeBaseOptions({ executionMode: 'readonly' }));
    expect(agyReadonly[agyReadonly.indexOf('--mode') + 1]).toBe('plan');

    const claudePlan = buildClaudeArgs(makeBaseOptions({ executionMode: 'plan' }));
    expect(claudePlan).toContain('--permission-mode');
    expect(claudePlan[claudePlan.indexOf('--permission-mode') + 1]).toBe('plan');

    const codexPlan = buildCodexArgs(makeBaseOptions({ executionMode: 'plan' }));
    expect(codexPlan[codexPlan.indexOf('-s') + 1]).toBe('read-only');

    const codexResumePlan = buildCodexArgs(
      makeBaseOptions({ executionMode: 'readonly', sessionId: 'thread-1' }),
    );
    expect(codexResumePlan).toContain('sandbox_mode="read-only"');
    expect(codexResumePlan.indexOf('-C')).toBeGreaterThan(-1);
    expect(codexResumePlan.indexOf('-C')).toBeLessThan(codexResumePlan.indexOf('resume'));

    const piPlan = buildPiArgs(makeBaseOptions({ executionMode: 'plan' }), 'sess-1');
    expect(piPlan).toContain('--tools');
    expect(piPlan[piPlan.indexOf('--tools') + 1]).toBe('read,grep,find,ls');
  });

  it('旧版 CLI 拒绝 --permission-mode 时自动降级为只读提示词重试一次', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-flag-fallback-'));
    tempDirs.push(dir);
    const scriptPath = path.join(dir, 'mock-claude.mjs');
    writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
if (args.includes('--permission-mode')) {
  process.stderr.write("error: unknown option '--permission-mode'\\n");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'fallback-ok:' + prompt.includes('[只读约束]'), session_id: 'c-1' }) + '\\n');
`,
      'utf8',
    );
    chmodSync(scriptPath, 0o755);

    const pm = new ProcessManager();
    const adapter = new ClaudeAdapter(pm);
    const events: NormalizedEventDraft[] = [];

    const result = await adapter.run(
      makeBaseOptions({
        binaryPath: scriptPath,
        cwd: dir,
        executionMode: 'plan',
        onEvent: (evt) => events.push(evt),
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.finalText).toBe('fallback-ok:true');
    expect(events.some((evt) => evt.summary.includes('降级为只读提示词重试'))).toBe(true);
  });
});
