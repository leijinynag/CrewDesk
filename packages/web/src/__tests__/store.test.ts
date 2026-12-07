import {
  BossPlanSchema,
  DiffSnapshotSchema,
  ReviewResultSchema,
  type NormalizedEvent,
  type NormalizedEventType,
  type Task,
  type TaskNode,
} from '@crewdesk/shared';
import { describe, expect, it } from 'vitest';

import { loadUiPrefs, reduceTaskEvent, useCrewStore, type CrewDataState } from '../stores/useCrewStore';

const baseTask: Task = {
  id: 'task-1',
  title: '测试任务',
  targetDir: '/tmp/test-repo',
  isGitRepo: true,
  worktreePath: '/tmp/test-repo/wt',
  branchName: 'wt/test',
  orchestrationMode: 'single',
  autoApprovePlan: false,
  defaultEngineId: 'pi-main',
  defaultModel: null,
  status: 'running',
  plan: null,
  multiAgentConfig: null,
  reviewResult: null,
  reportPath: null,
  createdAt: 1,
  updatedAt: 1,
};

const baseNode: TaskNode = {
  id: 'node-1',
  taskId: 'task-1',
  role: 'single',
  title: 'Pi',
  engineId: 'pi-main',
  model: 'deepseek-test',
  sessionId: null,
  worktreePath: '/tmp/test-repo/wt',
  status: 'working',
  dependsOn: [],
  brief: '',
  round: 1,
  bubble: '正在处理指令...',
  startedAt: 1,
  endedAt: null,
};

const multiTask: Task = {
  ...baseTask,
  id: 'task-multi',
  orchestrationMode: 'multi',
  status: 'planning',
  multiAgentConfig: {
    bossEngineId: 'agy',
    bossModel: null,
    workerEngineIds: ['codex'],
    reviewerEngineId: 'claude',
    reviewerModel: null,
    maxReviewRounds: 2,
  },
};

const multiWorkerNode: TaskNode = {
  ...baseNode,
  id: 'worker-1',
  taskId: 'task-multi',
  role: 'worker',
  engineId: 'codex',
  title: 'Worker w1',
  round: 2,
};

function makeState(overrides: Partial<CrewDataState> = {}): CrewDataState {
  return {
    engines: [],
    tasks: [baseTask],
    activeTaskId: 'task-1',
    nodesByTask: { 'task-1': [baseNode] },
    eventsByTask: {},
    diffByTask: {},
    sseStatus: 'disconnected',
    probing: false,
    creatingTask: false,
    sending: false,
    errorBanner: null,
    newTaskModalOpen: false,
    openChatNodeIdsByTask: {},
    maximizedChatNodeId: null,
    diffDrawerOpen: false,
    diffDrawerWidth: 480,
    diffUnseenByTask: {},
    officeHeight: 240,
    officeCollapsed: false,
    sidebarCollapsed: false,
    teamConfigModalOpen: false,
    contextSwitchModal: null,
    approvingPlan: false,
    savingConfig: false,
    ...overrides,
  };
}

function makeEvent(
  seq: number,
  type: NormalizedEventType,
  payload?: Record<string, unknown>,
  overrides: Partial<NormalizedEvent> = {},
): NormalizedEvent {
  return {
    seq,
    taskId: 'task-1',
    nodeId: 'node-1',
    agentId: 'pi-main',
    type,
    timestamp: seq,
    summary: `事件 ${seq}`,
    ...(payload === undefined ? {} : { payload }),
    ...overrides,
  };
}

describe('reduceTaskEvent', () => {
  it('按 seq 幂等去重：重复投递同 seq 不重复插入', () => {
    const event = makeEvent(1, 'node.step');
    const first = reduceTaskEvent(makeState(), event);
    const second = reduceTaskEvent(first, event);

    expect(first.eventsByTask['task-1']).toHaveLength(1);
    expect(second.eventsByTask['task-1']).toHaveLength(1);
    expect(second).toBe(first);
  });

  it('diff.updated 实时更新 diffByTask，且抽屉收起时置未读红点、展开时不置红点', () => {
    const diff = DiffSnapshotSchema.parse({
      taskId: 'task-1',
      isGitRepo: true,
      generatedAt: 10,
      totalAdditions: 3,
      totalDeletions: 1,
      files: [],
    });

    const closedNext = reduceTaskEvent(makeState({ diffDrawerOpen: false }), makeEvent(5, 'diff.updated', { diff }));
    expect(closedNext.diffByTask['task-1']).toEqual(diff);
    expect(closedNext.diffUnseenByTask['task-1']).toBe(true);

    const openNext = reduceTaskEvent(makeState({ diffDrawerOpen: true }), makeEvent(6, 'diff.updated', { diff }));
    expect(openNext.diffUnseenByTask['task-1']).toBeUndefined();
  });

  it('node.completed 将单 Agent 任务回置 idle、节点置 done', () => {
    const next = reduceTaskEvent(makeState(), makeEvent(10, 'node.completed', { finalText: '处理完成' }));

    expect(next.tasks[0]?.status).toBe('idle');
    expect(next.nodesByTask['task-1']?.[0]?.status).toBe('done');
  });

  it('node.quota_exceeded 将任务与节点置为 paused_quota', () => {
    const next = reduceTaskEvent(makeState(), makeEvent(11, 'node.quota_exceeded', { message: '429 rate limit' }));

    expect(next.tasks[0]?.status).toBe('paused_quota');
    expect(next.nodesByTask['task-1']?.[0]?.status).toBe('paused_quota');
  });

  it('多个 node.text_delta 顺序保留，节点 bubble 随 node.step 更新', () => {
    let state = reduceTaskEvent(makeState(), makeEvent(3, 'node.text_delta', { delta: '你' }));
    state = reduceTaskEvent(state, makeEvent(4, 'node.text_delta', { delta: '好' }));
    state = reduceTaskEvent(state, makeEvent(5, 'node.step', { collapsedCount: 2 }));

    expect(state.eventsByTask['task-1']?.map((event) => event.seq)).toEqual([3, 4, 5]);
    expect(state.nodesByTask['task-1']?.[0]?.bubble).toBe('事件 5');
  });

  it('task.status_changed 实时更新多 Agent 任务状态', () => {
    const multiState = makeState({
      tasks: [multiTask],
      activeTaskId: 'task-multi',
      nodesByTask: { 'task-multi': [multiWorkerNode] },
    });

    let state = reduceTaskEvent(
      multiState,
      makeEvent(1, 'task.status_changed', { status: 'awaiting_approval' }, { taskId: 'task-multi', nodeId: 'system', agentId: 'multi' }),
    );
    expect(state.tasks[0]?.status).toBe('awaiting_approval');

    state = reduceTaskEvent(
      state,
      makeEvent(2, 'task.status_changed', { status: 'reviewing' }, { taskId: 'task-multi', nodeId: 'system', agentId: 'multi' }),
    );
    expect(state.tasks[0]?.status).toBe('reviewing');

    state = reduceTaskEvent(
      state,
      makeEvent(3, 'task.status_changed', { status: 'completed' }, { taskId: 'task-multi', nodeId: 'system', agentId: 'multi' }),
    );
    expect(state.tasks[0]?.status).toBe('completed');
  });

  it('plan.ready 与 review.completed 分别写入 task.plan 与 task.reviewResult', () => {
    const plan = BossPlanSchema.parse({
      goalSummary: '实现登录页',
      complexity: 'medium',
      architectureNotes: '拆分表单与校验',
      subtasks: [
        {
          id: 'w1',
          title: '登录页 UI',
          assignedRole: 'codex',
          brief: '实现登录页',
          expectedFiles: ['src/Login.tsx'],
          dependsOn: [],
          verifyCommands: ['pnpm typecheck'],
        },
      ],
      acceptanceCriteria: ['可登录'],
    });

    const reviewResult = ReviewResultSchema.parse({
      verdict: 'CHANGES_REQUESTED',
      score: 7,
      summary: '需补充错误处理',
      issues: [{ path: 'src/Login.tsx', severity: 'warning', message: '缺少错误提示' }],
    });

    const state = makeState({ tasks: [multiTask], activeTaskId: 'task-multi' });
    const afterPlan = reduceTaskEvent(
      state,
      makeEvent(10, 'plan.ready', { plan }, { taskId: 'task-multi', nodeId: 'boss-1', agentId: 'agy' }),
    );
    expect(afterPlan.tasks[0]?.plan).toEqual(plan);

    const afterReview = reduceTaskEvent(
      afterPlan,
      makeEvent(12, 'review.completed', { reviewResult }, { taskId: 'task-multi', nodeId: 'reviewer-1', agentId: 'claude' }),
    );
    expect(afterReview.tasks[0]?.reviewResult).toEqual(reviewResult);
  });

  it('multi 模式下单个 Worker node.completed 绝不把任务重置回 idle', () => {
    const state = makeState({
      tasks: [multiTask],
      activeTaskId: 'task-multi',
      nodesByTask: { 'task-multi': [multiWorkerNode] },
    });

    const next = reduceTaskEvent(
      state,
      makeEvent(20, 'node.completed', { finalText: 'w1 完成' }, { taskId: 'task-multi', nodeId: 'worker-1', agentId: 'codex' }),
    );

    expect(next.tasks[0]?.status).toBe('planning');
    expect(next.nodesByTask['task-multi']?.[0]?.status).toBe('done');
  });

  it('多窗口打开/关闭/去重与 Diff 抽屉未读清零', () => {
    useCrewStore.setState({
      activeTaskId: 'task-multi',
      openChatNodeIdsByTask: {},
      maximizedChatNodeId: null,
      diffDrawerOpen: false,
      diffUnseenByTask: { 'task-multi': true },
    });

    const store = useCrewStore.getState();
    store.openChatWindow('task-multi', 'w1');
    store.openChatWindow('task-multi', 'w1');
    store.toggleChatWindow('task-multi', 'w2');
    expect(useCrewStore.getState().openChatNodeIdsByTask['task-multi']).toEqual(['w1', 'w2']);

    store.toggleMaximizeChatWindow('w1');
    expect(useCrewStore.getState().maximizedChatNodeId).toBe('w1');

    store.closeChatWindow('task-multi', 'w1');
    expect(useCrewStore.getState().openChatNodeIdsByTask['task-multi']).toEqual(['w2']);
    expect(useCrewStore.getState().maximizedChatNodeId).toBeNull();

    store.toggleDiffDrawer();
    expect(useCrewStore.getState().diffDrawerOpen).toBe(true);
    expect(useCrewStore.getState().diffUnseenByTask['task-multi']).toBe(false);
  });

  it('loadUiPrefs 遇到损坏的 localStorage 数据时安全回退默认值', () => {
    const broken = { getItem: () => '{bad json' };
    expect(loadUiPrefs(broken)).toEqual({
      diffDrawerOpen: false,
      diffDrawerWidth: 480,
      officeHeight: 240,
      officeCollapsed: false,
      sidebarCollapsed: false,
    });

    const outOfRange = { getItem: () => JSON.stringify({ officeHeight: 99999 }) };
    expect(loadUiPrefs(outOfRange).officeHeight).toBe(240);
  });

  it('有历史时切换模式或引擎弹出 ContextSwitchModal', () => {
    useCrewStore.setState({
      tasks: [baseTask, multiTask],
      activeTaskId: 'task-1',
      nodesByTask: { 'task-1': [baseNode], 'task-multi': [] },
      eventsByTask: { 'task-1': [], 'task-multi': [] },
      contextSwitchModal: null,
    });

    useCrewStore.getState().requestSwitchMode('multi');
    expect(useCrewStore.getState().contextSwitchModal).toEqual({
      kind: 'mode',
      targetMode: 'multi',
    });

    useCrewStore.getState().requestSwitchEngine('claude');
    expect(useCrewStore.getState().contextSwitchModal).toEqual({
      kind: 'engine',
      targetEngineId: 'claude',
    });

    useCrewStore.getState().closeContextSwitchModal();
    expect(useCrewStore.getState().contextSwitchModal).toBeNull();
  });
});
