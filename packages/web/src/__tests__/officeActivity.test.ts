import type { CrewMember, MultiAgentConfig, NormalizedEvent, Task, TaskNode, TeamMessage } from '@crewdesk/shared';
import { describe, expect, it } from 'vitest';

import {
  computeOfficeLayout,
  deriveAgentActivity,
  deriveCrewLiveBubble,
  deriveCrewMemberActivity,
  deriveLiveBubble,
} from '../utils/officeActivity';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    title: 'Demo',
    targetDir: '/tmp/repo',
    isGitRepo: true,
    worktreePath: '/tmp/repo/.crewdesk/worktrees/t1',
    branchName: 'cd/t1',
    orchestrationMode: 'multi',
    autoApprovePlan: false,
    defaultEngineId: 'pi',
    defaultModel: null,
    status: 'running',
    plan: null,
    multiAgentConfig: null,
    reviewResult: null,
    reportPath: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeNode(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: 'n1',
    taskId: 't1',
    role: 'worker',
    title: 'Pi',
    engineId: 'pi',
    model: null,
    sessionId: null,
    worktreePath: null,
    status: 'working',
    dependsOn: [],
    brief: '实现 add 函数',
    round: 1,
    bubble: '',
    startedAt: 1000,
    endedAt: null,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    seq: 1,
    taskId: 't1',
    nodeId: 'n1',
    agentId: 'pi',
    type: 'node.started',
    summary: '启动',
    timestamp: 2000,
    ...overrides,
  };
}

describe('officeActivity', () => {
  it('derives Boss, Worker, and Reviewer activities accurately', () => {
    const boss = makeNode({ id: 'b1', role: 'boss', status: 'working' });
    expect(deriveAgentActivity(makeTask({ status: 'planning' }), boss, [], 5000)).toBe('planning');

    const bossDone = makeNode({ id: 'b1', role: 'boss', status: 'done' });
    expect(deriveAgentActivity(makeTask({ status: 'awaiting_approval' }), bossDone, [], 5000)).toBe(
      'awaiting_approval',
    );
    expect(
      deriveAgentActivity(
        makeTask({ status: 'running' }),
        bossDone,
        [makeEvent({ type: 'plan.approved', nodeId: 'system', timestamp: 4500 })],
        5000,
      ),
    ).toBe('dispatching');
    expect(deriveAgentActivity(makeTask({ status: 'merging' }), bossDone, [], 9000)).toBe('merging');

    const worker = makeNode({ id: 'w1', role: 'worker', status: 'working' });
    expect(
      deriveAgentActivity(
        makeTask({ status: 'running' }),
        worker,
        [makeEvent({ nodeId: 'w1', type: 'node.tool_call', payload: { tool: 'bash', command: 'pnpm test' } })],
        5000,
      ),
    ).toBe('running_cmd');
    expect(
      deriveAgentActivity(
        makeTask({ status: 'running' }),
        worker,
        [makeEvent({ nodeId: 'w1', type: 'node.thinking', summary: '思考' })],
        5000,
      ),
    ).toBe('thinking');
    expect(deriveAgentActivity(makeTask({ status: 'running' }), worker, [], 5000)).toBe('typing');

    const reviewer = makeNode({ id: 'r1', role: 'reviewer', status: 'done' });
    expect(
      deriveAgentActivity(
        makeTask({
          status: 'completed',
          reviewResult: { verdict: 'PASS', score: 10, summary: 'ok', issues: [] },
        }),
        reviewer,
        [],
        5000,
      ),
    ).toBe('stamp_pass');
    expect(
      deriveAgentActivity(
        makeTask({
          status: 'awaiting_human',
          reviewResult: { verdict: 'CHANGES_REQUESTED', score: 6, summary: 'fix', issues: [] },
        }),
        reviewer,
        [],
        5000,
      ),
    ).toBe('stamp_reject');
  });

  it('derives live bubble with priority, markdown stripping, and truncation', () => {
    expect(deriveLiveBubble([], 'n1')).toBeNull();

    const cmdBubble = deriveLiveBubble(
      [
        makeEvent({ seq: 1, type: 'node.thinking', summary: '思考' }),
        makeEvent({
          seq: 2,
          type: 'node.tool_call',
          summary: '运行命令',
          payload: { tool: 'bash', command: 'pnpm --filter @crewdesk/web test --run --reporter=verbose' },
        }),
      ],
      'n1',
    );
    expect(cmdBubble?.kind).toBe('cmd');
    expect(cmdBubble?.text.length).toBeLessThanOrEqual(40);

    const sayBubble = deriveLiveBubble(
      [
        makeEvent({ seq: 1, type: 'node.text_delta', summary: '', payload: { delta: '**实现** `add()` ' } }),
        makeEvent({ seq: 2, type: 'node.text_delta', summary: '', payload: { delta: '并补充单元测试' } }),
      ],
      'n1',
    );
    expect(sayBubble?.kind).toBe('say');
    expect(sayBubble?.text).toBe('实现 add() 并补充单元测试');

    const errBubble = deriveLiveBubble(
      [
        makeEvent({ seq: 1, type: 'node.text_delta', summary: 'ok', payload: { delta: 'ok' } }),
        makeEvent({ seq: 2, type: 'node.failed', summary: '进程退出', payload: { errorMessage: 'Exit code 1' } }),
      ],
      'n1',
    );
    expect(errBubble?.kind).toBe('error');
    expect(errBubble?.text).toBe('Exit code 1');
  });

  it('computes non-overlapping office layout for standby, 2 workers, and 5 workers', () => {
    const config: MultiAgentConfig = {
      bossEngineId: 'agy',
      bossModel: null,
      workerEngineIds: ['pi', 'codex'],
      reviewerEngineId: 'claude',
      reviewerModel: null,
      maxReviewRounds: 2,
    };

    const standby = computeOfficeLayout([], config);
    expect(standby).toHaveLength(4);
    expect(standby[0]?.role).toBe('boss');
    expect(standby[standby.length - 1]?.role).toBe('reviewer');

    const fiveWorkers = [
      makeNode({ id: 'b', role: 'boss' }),
      makeNode({ id: 'w1', role: 'worker', startedAt: 1 }),
      makeNode({ id: 'w2', role: 'worker', startedAt: 2 }),
      makeNode({ id: 'w3', role: 'worker', startedAt: 3 }),
      makeNode({ id: 'w4', role: 'worker', startedAt: 4 }),
      makeNode({ id: 'w5', role: 'worker', startedAt: 5 }),
      makeNode({ id: 'r', role: 'reviewer' }),
    ];
    const slots = computeOfficeLayout(fiveWorkers, config);
    expect(slots).toHaveLength(7);
    const coords = new Set(slots.map((s) => `${s.xPct}:${s.yPct}`));
    expect(coords.size).toBe(7);
  });

  it('derives crew member desk activity and live speech bubbles in group_chat mode', () => {
    const member: CrewMember = {
      id: 'm-fe',
      taskId: 't1',
      handle: 'frontend',
      displayName: '前端',
      engineId: 'pi',
      model: null,
      repoAlias: 'primary',
      writable: true,
      systemPrompt: '',
      skillPaths: [],
      sessionId: null,
      status: 'working',
      lastReadMsgSeq: 0,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const node = makeNode({ id: 'crew:m-fe', status: 'working' });
    const now = 20_000;

    expect(
      deriveCrewMemberActivity(
        makeTask({ teamSubMode: 'group_chat' }),
        member,
        node,
        [makeEvent({ nodeId: 'crew:m-fe', type: 'node.tool_call', payload: { tool: 'bash', command: 'pnpm test' }, timestamp: now - 1000 })],
        now,
      ),
    ).toBe('running_cmd');

    expect(
      deriveCrewMemberActivity(
        makeTask({ teamSubMode: 'group_chat' }),
        { ...member, status: 'waiting' },
        node,
        [],
        now,
      ),
    ).toBe('idle');

    expect(
      deriveCrewMemberActivity(
        makeTask({ teamSubMode: 'group_chat' }),
        { ...member, status: 'stopped' },
        node,
        [],
        now,
      ),
    ).toBe('stopped');

    const messages: TeamMessage[] = [
      {
        id: 'msg-1',
        seq: 1,
        taskId: 't1',
        senderType: 'member',
        senderHandle: 'frontend',
        content: '**接口确认** 字段是 `userId`，准备修改表单。',
        mentions: ['backend'],
        planId: null,
        hopCount: 1,
        createdAt: now - 5_000,
      },
    ];

    const speechBubble = deriveCrewLiveBubble(
      { ...member, status: 'waiting' },
      node,
      [],
      messages,
      now,
    );
    expect(speechBubble?.kind).toBe('say');
    expect(speechBubble?.text).toContain('接口确认');

    const cmdBubble = deriveCrewLiveBubble(
      member,
      node,
      [makeEvent({ nodeId: 'crew:m-fe', type: 'node.tool_call', summary: '运行 tests', payload: { tool: 'bash', command: 'pnpm test' }, timestamp: now - 1000 })],
      messages,
      now,
    );
    expect(cmdBubble?.kind).toBe('cmd');
  });
});
