import {
  DiffSnapshotSchema,
  type NormalizedEvent,
  type NormalizedEventType,
  type Task,
  type TaskNode,
} from '@crewdesk/shared';
import { describe, expect, it } from 'vitest';

import { reduceTaskEvent, type CrewDataState } from '../stores/useCrewStore';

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
  reportPath: null,
  createdAt: 1,
  updatedAt: 1,
};

const baseNode: TaskNode = {
  id: 'node-1',
  taskId: 'task-1',
  role: 'single',
  title: '单 Agent 执行 · 第 1 轮',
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
    ...overrides,
  };
}

function makeEvent(seq: number, type: NormalizedEventType, payload?: Record<string, unknown>): NormalizedEvent {
  return {
    seq,
    taskId: 'task-1',
    nodeId: 'node-1',
    agentId: 'pi-main',
    type,
    timestamp: seq,
    summary: `事件 ${seq}`,
    ...(payload === undefined ? {} : { payload }),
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

  it('diff.updated 实时更新 diffByTask', () => {
    const diff = DiffSnapshotSchema.parse({
      taskId: 'task-1',
      isGitRepo: true,
      generatedAt: 10,
      totalAdditions: 3,
      totalDeletions: 1,
      files: [],
    });

    const next = reduceTaskEvent(makeState(), makeEvent(5, 'diff.updated', { diff }));

    expect(next.diffByTask['task-1']).toEqual(diff);
  });

  it('node.completed 将任务状态回置 idle、节点状态置 done', () => {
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
});
