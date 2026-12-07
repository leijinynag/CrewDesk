import { describe, expect, it } from 'vitest';
import {
  AdapterTypeSchema,
  ApprovePlanRequestSchema,
  BossPlanSchema,
  CreateTaskRequestSchema,
  DiffSnapshotSchema,
  EngineProfileSchema,
  HandoffBundleSchema,
  MultiAgentConfigSchema,
  NormalizedEventSchema,
  NormalizedEventTypeSchema,
  ProtocolValidationError,
  ReviewResultSchema,
  SendMessageRequestSchema,
  TaskNodeSchema,
  TaskSchema,
  TaskStatusSchema,
  UpdateModeRequestSchema,
  UpdateTaskConfigRequestSchema,
  parseOrThrow,
} from '../index';

const NOW = 1_700_000_000_000;

const validBossPlan = {
  goalSummary: '实现登录接口',
  complexity: 'medium' as const,
  architectureNotes: '复用现有 auth 模块',
  subtasks: [
    {
      id: 'w1',
      title: '实现 POST /login',
      assignedRole: 'worker',
      brief: '实现登录接口与测试',
      expectedFiles: ['src/login.ts'],
      dependsOn: [],
      verifyCommands: ['pnpm test'],
    },
  ],
  acceptanceCriteria: ['登录成功返回 token'],
};

describe('共享协议层正向校验', () => {
  it('EngineProfileSchema 接受合法引擎配置', () => {
    const profile = EngineProfileSchema.parse({
      id: 'pi-main',
      adapterType: 'pi',
      displayName: 'Pi',
      binaryPath: '/usr/local/bin/pi',
      defaultModel: 'anthropic/claude-sonnet-4',
      extraArgs: ['--thinking', 'high'],
      status: 'available',
      version: '1.0.0',
      avatarKey: 'pi-pixel',
    });
    expect(profile.adapterType).toBe('pi');
    expect(profile.extraArgs).toEqual(['--thinking', 'high']);
  });

  it('BossPlanSchema 接受合法规划并兼容历史字段默认值', () => {
    const plan = BossPlanSchema.parse(validBossPlan);
    expect(plan.subtasks[0]?.dependsOn).toEqual([]);
    expect(plan.intent).toBe('orchestrate');
    expect(plan.skipReview).toBe(false);

    const directPlan = BossPlanSchema.parse({
      intent: 'direct_reply',
      directReply: '当前目录仅包含 README.md。',
      goalSummary: '回答目录查询问题',
      complexity: 'simple',
      architectureNotes: '',
      subtasks: [],
      acceptanceCriteria: [],
    });
    expect(directPlan.intent).toBe('direct_reply');
    expect(directPlan.directReply).toContain('README.md');
  });

  it('SendMessageRequestSchema 与 UpdateTaskConfigRequestSchema 支持强化协作与换默认引擎', () => {
    const msgDefault = SendMessageRequestSchema.parse({ content: 'hello' });
    expect(msgDefault.forceOrchestrate).toBe(false);

    const msgForced = SendMessageRequestSchema.parse({ content: 'refactor', forceOrchestrate: true });
    expect(msgForced.forceOrchestrate).toBe(true);

    const cfg = UpdateTaskConfigRequestSchema.parse({ defaultEngineId: 'claude', defaultModel: null });
    expect(cfg.defaultEngineId).toBe('claude');
    expect(cfg.defaultModel).toBeNull();
  });

  it('TaskSchema 接受单 Agent 模式且 plan 为 null 的合法任务', () => {
    const task = TaskSchema.parse({
      id: 'task-1',
      title: '实现功能',
      targetDir: '/tmp/repo',
      isGitRepo: true,
      worktreePath: '/tmp/repo/.crewdesk/worktrees/task-1',
      branchName: 'cd/task-1',
      orchestrationMode: 'single',
      autoApprovePlan: false,
      defaultEngineId: 'pi-main',
      defaultModel: null,
      status: 'idle',
      plan: null,
      multiAgentConfig: null,
      reviewResult: null,
      reportPath: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(task.orchestrationMode).toBe('single');
    expect(task.plan).toBeNull();
    expect(task.multiAgentConfig).toBeNull();
    expect(task.reviewResult).toBeNull();
  });

  it('TaskNodeSchema 接受合法节点', () => {
    const node = TaskNodeSchema.parse({
      id: 'node-1',
      taskId: 'task-1',
      role: 'single',
      title: '单 Agent 执行',
      engineId: 'pi-main',
      model: 'anthropic/claude-sonnet-4',
      sessionId: 'sess-1',
      worktreePath: null,
      status: 'working',
      dependsOn: [],
      brief: '实现登录',
      round: 0,
      bubble: '正在写代码',
      startedAt: NOW,
      endedAt: null,
    });
    expect(node.endedAt).toBeNull();
  });

  it('NormalizedEventSchema 接受合法事件并保留 payload', () => {
    const event = NormalizedEventSchema.parse({
      seq: 7,
      taskId: 'task-1',
      nodeId: 'node-1',
      agentId: 'pi-main',
      type: 'node.tool_call',
      timestamp: NOW,
      summary: '调用 read 工具',
      payload: { tool: 'read', path: 'src/index.ts' },
    });
    expect(event.payload).toEqual({ tool: 'read', path: 'src/index.ts' });
  });

  it('ReviewResultSchema 接受边界分数', () => {
    expect(ReviewResultSchema.parse({ verdict: 'PASS', score: 0, summary: 'x', issues: [] }).score).toBe(0);
    expect(
      ReviewResultSchema.parse({
        verdict: 'CHANGES_REQUESTED',
        score: 10,
        summary: '需修改',
        issues: [{ path: 'src/a.ts', severity: 'error', message: '逻辑错误' }],
      }).score,
    ).toBe(10);
  });

  it('HandoffBundleSchema 接受合法快照', () => {
    const bundle = HandoffBundleSchema.parse({
      id: 'handoff-1',
      taskId: 'task-1',
      nodeId: 'node-1',
      fromEngineId: 'codex-main',
      toEngineId: 'pi-main',
      reason: 'HTTP 429 Quota Exceeded',
      worktreePath: '/tmp/repo/.crewdesk/worktrees/task-1',
      snapshotMarkdown: '# Handoff',
      createdAt: NOW,
    });
    expect(bundle.toEngineId).toBe('pi-main');
  });

  it('DiffSnapshotSchema 接受合法快照', () => {
    const snapshot = DiffSnapshotSchema.parse({
      taskId: 'task-1',
      isGitRepo: true,
      generatedAt: NOW,
      totalAdditions: 12,
      totalDeletions: 3,
      files: [
        { path: 'src/a.ts', status: 'modified', additions: 12, deletions: 3, unifiedDiff: '@@ -1 +1 @@' },
      ],
      workspaceFiles: ['src/a.ts'],
    });
    expect(snapshot.totalAdditions).toBe(12);
  });

  it('CreateTaskRequestSchema 填充默认编排模式与审批开关', () => {
    const request = CreateTaskRequestSchema.parse({
      title: '实现登录',
      targetDir: '/tmp/repo',
      engineId: 'pi-main',
    });
    expect(request.orchestrationMode).toBe('single');
    expect(request.autoApprovePlan).toBe(false);
  });

  it('SendMessageRequestSchema 与 UpdateModeRequestSchema 接受合法请求', () => {
    expect(
      SendMessageRequestSchema.parse({ content: '请实现登录', engineId: 'pi-main', model: 'x' }).content,
    ).toBe('请实现登录');
    expect(UpdateModeRequestSchema.parse({ orchestrationMode: 'multi' }).orchestrationMode).toBe('multi');
  });

  it('MultiAgentConfigSchema 填充默认 model 与 maxReviewRounds', () => {
    const config = MultiAgentConfigSchema.parse({
      bossEngineId: 'agy',
      workerEngineIds: ['codex', 'claude'],
      reviewerEngineId: 'pi',
    });
    expect(config.bossModel).toBeNull();
    expect(config.reviewerModel).toBeNull();
    expect(config.maxReviewRounds).toBe(2);
  });

  it('UpdateTaskConfigRequestSchema 支持局部更新', () => {
    expect(
      UpdateTaskConfigRequestSchema.parse({ autoApprovePlan: true }).autoApprovePlan,
    ).toBe(true);
    expect(
      UpdateTaskConfigRequestSchema.parse({}).multiAgentConfig,
    ).toBeUndefined();
  });

  it('ApprovePlanRequestSchema 接受 approve 与子任务指派', () => {
    const request = ApprovePlanRequestSchema.parse({
      action: 'approve',
      subtaskAssignments: {
        w1: { engineId: 'codex', model: null },
        w2: { engineId: 'agy' },
      },
      autoApprovePlan: true,
    });
    expect(request.subtaskAssignments?.w1?.engineId).toBe('codex');
    expect(request.autoApprovePlan).toBe(true);
  });
});

describe('共享协议层负向校验', () => {
  it('拒绝空 title / targetDir', () => {
    expect(() =>
      CreateTaskRequestSchema.parse({ title: '', targetDir: '/tmp/repo', engineId: 'pi-main' }),
    ).toThrow();
    expect(() =>
      CreateTaskRequestSchema.parse({ title: '实现登录', targetDir: '', engineId: 'pi-main' }),
    ).toThrow();
  });

  it('拒绝负数 seq', () => {
    expect(() =>
      NormalizedEventSchema.parse({
        seq: -1,
        taskId: 'task-1',
        nodeId: 'node-1',
        agentId: 'pi-main',
        type: 'node.started',
        timestamp: NOW,
        summary: 'bad',
      }),
    ).toThrow();
  });

  it('拒绝非法 AdapterType', () => {
    expect(() => AdapterTypeSchema.parse('gpt')).toThrow();
  });

  it('拒绝非法 TaskStatus', () => {
    expect(() => TaskStatusSchema.parse('weird')).toThrow();
  });

  it('拒绝非法 NormalizedEventType', () => {
    expect(() => NormalizedEventTypeSchema.parse('node.unknown')).toThrow();
  });

  it('拒绝越界 ReviewResult.score', () => {
    expect(() => ReviewResultSchema.parse({ verdict: 'PASS', score: 11, summary: 'x', issues: [] })).toThrow();
    expect(() => ReviewResultSchema.parse({ verdict: 'PASS', score: -1, summary: 'x', issues: [] })).toThrow();
  });

  it('拒绝 workerEngineIds 空数组', () => {
    expect(() =>
      MultiAgentConfigSchema.parse({
        bossEngineId: 'agy',
        workerEngineIds: [],
        reviewerEngineId: 'pi',
      }),
    ).toThrow();
  });

  it('拒绝 maxReviewRounds 越界（0 与 6）', () => {
    expect(() =>
      MultiAgentConfigSchema.parse({
        bossEngineId: 'agy',
        workerEngineIds: ['codex'],
        reviewerEngineId: 'pi',
        maxReviewRounds: 0,
      }),
    ).toThrow();
    expect(() =>
      MultiAgentConfigSchema.parse({
        bossEngineId: 'agy',
        workerEngineIds: ['codex'],
        reviewerEngineId: 'pi',
        maxReviewRounds: 6,
      }),
    ).toThrow();
  });

  it('拒绝 ApprovePlanRequest 非法 action', () => {
    expect(() => ApprovePlanRequestSchema.parse({ action: 'later' })).toThrow();
  });

  it('parseOrThrow 抛出 ProtocolValidationError 并包含上下文信息', () => {
    expect.assertions(3);
    try {
      parseOrThrow(CreateTaskRequestSchema, { title: '', targetDir: '', engineId: '' }, 'CreateTaskRequest');
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolValidationError);
      const typed = error as ProtocolValidationError;
      expect(typed.context).toBe('CreateTaskRequest');
      expect(typed.message).toContain('[CreateTaskRequest] 协议校验失败');
    }
  });
});
