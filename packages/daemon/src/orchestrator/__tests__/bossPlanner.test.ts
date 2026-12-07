import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { BossPlan, EngineProfile, NormalizedEvent, Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import type {
  AgentAdapter,
  AgentRunOptions,
  AgentRunResult,
  ProbeResult,
} from '../../adapters/base.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';
import {
  PlanValidationError,
  extractJsonBlock,
  parseAndValidateBossPlan,
  validatePlanDag,
} from '../planParser.js';

const VALID_PLAN: BossPlan = {
  intent: 'orchestrate',
  skipReview: false,
  goalSummary: '实现登录接口',
  complexity: 'medium',
  architectureNotes: '复用现有 auth 模块',
  subtasks: [
    {
      id: 'w1',
      title: '实现 POST /login',
      assignedRole: 'mock',
      brief: '实现登录接口与校验逻辑',
      expectedFiles: ['src/login.ts'],
      dependsOn: [],
      verifyCommands: ['pnpm test'],
    },
    {
      id: 'w2',
      title: '补充登录测试',
      assignedRole: 'mock',
      brief: '编写登录接口测试',
      expectedFiles: ['src/login.test.ts'],
      dependsOn: ['w1'],
      verifyCommands: ['pnpm test'],
    },
  ],
  acceptanceCriteria: ['登录成功返回 token'],
};

const VALID_PLAN_JSON = JSON.stringify(VALID_PLAN);

function makePlanResult(finalText: string): AgentRunResult {
  return {
    finalText,
    sessionId: 'boss-sess-1',
    exitCode: 0,
    aborted: false,
    quotaExceeded: false,
  };
}

class MockPlanAdapter implements AgentAdapter {
  readonly adapterType = 'custom' as const;
  readonly calls: AgentRunOptions[] = [];
  private readonly results: AgentRunResult[];

  constructor(results: AgentRunResult[]) {
    this.results = [...results];
  }

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    this.calls.push(options);
    const next = this.results.shift();
    if (next !== undefined) return next;
    return makePlanResult(VALID_PLAN_JSON);
  }

  async probe(_binaryPath?: string): Promise<ProbeResult> {
    return { available: true, version: 'mock-plan-1.0' };
  }
}

function mockEngine(): EngineProfile {
  return {
    id: 'mock',
    adapterType: 'custom',
    displayName: 'Mock Adapter',
    binaryPath: 'mock',
    defaultModel: 'mock-model',
    extraArgs: [],
    status: 'available',
    avatarKey: 'mock',
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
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

async function createTask(
  handle: DaemonServerHandle,
  targetDir: string,
  orchestrationMode: 'single' | 'multi',
  autoApprovePlan = false,
): Promise<Task> {
  const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Boss 规划测试任务',
      targetDir,
      engineId: 'mock',
      orchestrationMode,
      autoApprovePlan,
    }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { task: Task };
  return body.task;
}

async function sendMessage(
  handle: DaemonServerHandle,
  taskId: string,
  content = '请规划登录功能',
  forceOrchestrate = false,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${taskId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, forceOrchestrate }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function approvePlan(
  handle: DaemonServerHandle,
  taskId: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${taskId}/plan/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function registerPlanAdapter(handle: DaemonServerHandle, results: AgentRunResult[]): MockPlanAdapter {
  const adapter = new MockPlanAdapter(results);
  handle.repos.upsertEngine(mockEngine());
  handle.registry.register(adapter);
  return adapter;
}

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

async function boot(): Promise<DaemonServerHandle> {
  const handle = await startDaemonServer({ port: 0, dbPath: ':memory:' });
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('planParser 纯函数', () => {
  it('解析裸 JSON 与 Markdown 包裹的 ```json 块', () => {
    expect(parseAndValidateBossPlan(VALID_PLAN_JSON).subtasks).toHaveLength(2);

    const wrapped = `Boss 调研结果如下：\n\`\`\`json\n${VALID_PLAN_JSON}\n\`\`\`\n请人工审阅。`;
    expect(parseAndValidateBossPlan(wrapped).goalSummary).toBe('实现登录接口');
  });

  it('extractJsonBlock 从说明文字中提取平衡 JSON 对象', () => {
    const raw = '前面说明 {"goalSummary":"x","complexity":"simple","architectureNotes":"","subtasks":[],"acceptanceCriteria":[]} 后面说明';
    expect(extractJsonBlock(raw)).toContain('"goalSummary"');
  });

  it('空 subtasks 抛出 PlanValidationError', () => {
    const plan = { ...VALID_PLAN, subtasks: [] };
    expect(() => parseAndValidateBossPlan(JSON.stringify(plan))).toThrowError(PlanValidationError);
  });

  it('重复子任务 id 抛出 PlanValidationError', () => {
    const subtask = VALID_PLAN.subtasks[0]!;
    const plan = { ...VALID_PLAN, subtasks: [subtask, { ...subtask }] };
    expect(() => parseAndValidateBossPlan(JSON.stringify(plan))).toThrowError(PlanValidationError);
  });

  it('悬空 dependsOn 抛出 PlanValidationError', () => {
    const subtasks = [
      { ...VALID_PLAN.subtasks[0]!, dependsOn: ['missing'] },
    ];
    const plan = { ...VALID_PLAN, subtasks };
    expect(() => validatePlanDag(plan)).toThrowError(PlanValidationError);
  });

  it('自依赖 w1 -> w1 抛出 PlanValidationError', () => {
    const subtasks = [
      { ...VALID_PLAN.subtasks[0]!, dependsOn: ['w1'] },
    ];
    const plan = { ...VALID_PLAN, subtasks };
    expect(() => validatePlanDag(plan)).toThrowError(PlanValidationError);
  });

  it('三节点环 w1 -> w2 -> w3 -> w1 抛出含环路节点的 PlanValidationError', () => {
    const plan = {
      ...VALID_PLAN,
      subtasks: [
        { ...VALID_PLAN.subtasks[0]!, id: 'w1', dependsOn: ['w2'] },
        { ...VALID_PLAN.subtasks[0]!, id: 'w2', dependsOn: ['w3'] },
        { ...VALID_PLAN.subtasks[0]!, id: 'w3', dependsOn: ['w1'] },
      ],
    };
    expect(() => validatePlanDag(plan)).toThrowError(/w1 -> w2 -> w3 -> w1/);
  });
});

describe('BossPlanner HTTP + MockAdapter 集成', () => {
  it('畸形 JSON 首次输出后自动复用 sessionId 重试，最终暂停在 awaiting_approval', async () => {
    const handle = await boot();
    const adapter = registerPlanAdapter(handle, [
      makePlanResult('这不是 JSON'),
      makePlanResult(VALID_PLAN_JSON),
    ]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-retry-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi');

    const res = await sendMessage(handle, task.id);
    expect(res.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const updated = handle.repos.getTask(task.id);
    expect(updated?.plan?.subtasks).toHaveLength(2);

    const events = handle.repos.listEventsAfter(task.id, 0).map((event) => event.type);
    expect(events).toEqual(expect.arrayContaining(['plan.ready']));
    expect(events).toEqual(expect.arrayContaining(['node.step']));

    expect(adapter.calls).toHaveLength(2);
    expect(adapter.calls[1]?.sessionId).toBe('boss-sess-1');
    expect(adapter.calls[1]?.prompt).toContain('上一轮输出校验失败');
  });

  it('连续 3 次畸形 JSON 后重试耗尽，节点与任务置为 failed', async () => {
    const handle = await boot();
    const adapter = registerPlanAdapter(handle, [
      makePlanResult('bad-1'),
      makePlanResult('bad-2'),
      makePlanResult('bad-3'),
    ]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-fail-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi');

    const res = await sendMessage(handle, task.id);
    expect(res.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'failed');

    const updated = handle.repos.getTask(task.id);
    expect(updated?.status).toBe('failed');
    expect(handle.repos.listNodes(task.id)[0]?.status).toBe('failed');
    expect(adapter.calls).toHaveLength(3);

    const failedEvents = handle.repos
      .listEventsAfter(task.id, 0)
      .filter((event: NormalizedEvent) => event.type === 'node.failed');
    expect(failedEvents).toHaveLength(1);
  });

  it('approve + subtaskAssignments 改派引擎并触发 onPlanApproved', async () => {
    const handle = await boot();
    registerPlanAdapter(handle, [makePlanResult(VALID_PLAN_JSON)]);

    const approvedIds: string[] = [];
    handle.bossPlanner.setOnPlanApproved((id) => approvedIds.push(id));

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-approve-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi');

    const res = await sendMessage(handle, task.id);
    expect(res.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const approve = await approvePlan(handle, task.id, {
      action: 'approve',
      subtaskAssignments: { w1: { engineId: 'codex' } },
    });
    expect(approve.status).toBe(202);

    await waitFor(() => approvedIds.length === 1);
    expect(approvedIds[0]).toBe(task.id);

    const updated = handle.repos.getTask(task.id);
    expect(updated?.status).toBe('running');
    expect(updated?.plan?.subtasks[0]?.assignedRole).toBe('codex');

    const events = handle.repos.listEventsAfter(task.id, 0).map((event) => event.type);
    expect(events).toEqual(expect.arrayContaining(['plan.approved']));
  });

  it('revise + feedback 发出 plan.rejected 并携反馈重新规划', async () => {
    const handle = await boot();
    registerPlanAdapter(handle, [
      makePlanResult(VALID_PLAN_JSON),
      makePlanResult(VALID_PLAN_JSON),
    ]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-revise-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi');

    const res = await sendMessage(handle, task.id);
    expect(res.status).toBe(202);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const revise = await approvePlan(handle, task.id, {
      action: 'revise',
      feedback: '请把子任务拆得更细',
    });
    expect(revise.status).toBe(202);

    await waitFor(() => handle.repos.listNodes(task.id).length >= 2);
    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');

    const events = handle.repos.listEventsAfter(task.id, 0);
    const types = events.map((event) => event.type);
    expect(types).toEqual(expect.arrayContaining(['plan.rejected', 'plan.ready']));

    const rejected = events.find((event) => event.type === 'plan.rejected');
    expect(rejected?.payload?.feedback).toBe('请把子任务拆得更细');
  });

  it('autoApprovePlan: true 跳过 awaiting_approval，自动批准并触发回调', async () => {
    const handle = await boot();
    registerPlanAdapter(handle, [makePlanResult(VALID_PLAN_JSON)]);

    const approvedIds: string[] = [];
    handle.bossPlanner.setOnPlanApproved((id) => approvedIds.push(id));

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-auto-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi', true);

    const res = await sendMessage(handle, task.id);
    expect(res.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'running');
    await waitFor(() => approvedIds.length === 1);
    expect(approvedIds[0]).toBe(task.id);

    const events = handle.repos.listEventsAfter(task.id, 0);
    const approved = events.find((event) => event.type === 'plan.approved');
    expect(approved?.payload?.autoApproved).toBe(true);
    expect(events.map((event) => event.type)).not.toEqual(expect.arrayContaining(['plan.rejected']));
  });

  it('PATCH mode 切 multi 自动补齐编队，PATCH config 校验并更新配置', async () => {
    const handle = await boot();
    registerPlanAdapter(handle, [makePlanResult(VALID_PLAN_JSON)]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-config-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'single');

    const modeResponse = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${task.id}/mode`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orchestrationMode: 'multi' }),
    });
    expect(modeResponse.status).toBe(200);
    const modeBody = (await modeResponse.json()) as { task: Task };
    expect(modeBody.task.multiAgentConfig).not.toBeNull();
    expect(modeBody.task.multiAgentConfig?.bossEngineId).toBe('mock');

    const configResponse = await fetch(`http://127.0.0.1:${handle.port}/api/tasks/${task.id}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        multiAgentConfig: {
          bossEngineId: 'mock',
          bossModel: null,
          workerEngineIds: ['codex', 'pi'],
          reviewerEngineId: 'claude',
          reviewerModel: null,
          maxReviewRounds: 3,
        },
        autoApprovePlan: true,
      }),
    });
    expect(configResponse.status).toBe(200);
    const configBody = (await configResponse.json()) as { task: Task };
    expect(configBody.task.multiAgentConfig?.workerEngineIds).toEqual(['codex', 'pi']);
    expect(configBody.task.multiAgentConfig?.maxReviewRounds).toBe(3);
    expect(configBody.task.autoApprovePlan).toBe(true);

    const badConfigResponse = await fetch(
      `http://127.0.0.1:${handle.port}/api/tasks/${task.id}/config`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          multiAgentConfig: {
            bossEngineId: 'nope',
            bossModel: null,
            workerEngineIds: ['codex'],
            reviewerEngineId: 'claude',
            reviewerModel: null,
            maxReviewRounds: 2,
          },
        }),
      },
    );
    expect(badConfigResponse.status).toBe(400);
  });

  it('非 awaiting_approval 状态调用审批接口返回 409', async () => {
    const handle = await boot();
    registerPlanAdapter(handle, [makePlanResult(VALID_PLAN_JSON)]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-409-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi');

    const approve = await approvePlan(handle, task.id, { action: 'approve' });
    expect(approve.status).toBe(409);
    expect(approve.body.error).toBe('invalid_plan_state');
  });

  it('Boss 输出 intent=direct_reply 时直接回复并回到 idle，不弹审批且不触发 Worker', async () => {
    const handle = await boot();
    const directJson = JSON.stringify({
      intent: 'direct_reply',
      directReply: '我是 Gemini 4 Hydrogen，当前目录仅含 README.md。',
      skipReview: true,
      goalSummary: '回答模型与目录状态',
      complexity: 'simple',
      architectureNotes: '',
      subtasks: [],
      acceptanceCriteria: [],
    });
    registerPlanAdapter(handle, [makePlanResult(directJson)]);

    const approvedIds: string[] = [];
    handle.bossPlanner.setOnPlanApproved((id) => approvedIds.push(id));

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-direct-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi');

    const res = await sendMessage(handle, task.id, '你好，你是什么模型？');
    expect(res.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'idle');
    const updated = handle.repos.getTask(task.id);
    expect(updated?.plan).toBeNull();
    expect(approvedIds).toHaveLength(0);

    const events = handle.repos.listEventsAfter(task.id, 0);
    expect(events.some((e) => e.type === 'plan.ready')).toBe(false);
    const completed = events.find((e) => e.type === 'node.completed');
    expect(completed?.payload?.directReply).toBe(true);
    expect(completed?.payload?.finalText).toContain('Gemini 4 Hydrogen');
  });

  it('开启 forceOrchestrate 时拒收 direct_reply 并回喂纠错，强制产出多 Agent 执行方案', async () => {
    const handle = await boot();
    const directJson = JSON.stringify({
      intent: 'direct_reply',
      directReply: '只需查看一下即可',
      skipReview: true,
      goalSummary: '简单问答',
      complexity: 'simple',
      architectureNotes: '',
      subtasks: [],
      acceptanceCriteria: [],
    });
    const skipReviewPlanJson = JSON.stringify({
      ...VALID_PLAN,
      skipReview: true,
    });
    const adapter = registerPlanAdapter(handle, [
      makePlanResult(directJson),
      makePlanResult(skipReviewPlanJson),
    ]);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-boss-force-'));
    tempDirs.push(dir);
    const task = await createTask(handle, dir, 'multi');

    const res = await sendMessage(handle, task.id, '帮我核对并完善登录接口', true);
    expect(res.status).toBe(202);

    await waitFor(() => handle.repos.getTask(task.id)?.status === 'awaiting_approval');
    expect(adapter.calls).toHaveLength(2);
    expect(adapter.calls[1]?.prompt).toContain('禁止使用 direct_reply');
    const updated = handle.repos.getTask(task.id);
    expect(updated?.plan?.subtasks).toHaveLength(2);
    // forceOrchestrate 模式下强制关闭 skipReview，确保走完 Reviewer
    expect(updated?.plan?.skipReview).toBe(false);
  });
});
