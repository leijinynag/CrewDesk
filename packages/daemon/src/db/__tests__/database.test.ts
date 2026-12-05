import { describe, expect, it } from 'vitest';

import {
  ProtocolValidationError,
  type HandoffBundle,
  type Task,
  type TaskNode,
} from '@crewdesk/shared';

import { openDatabase, type CrewDatabase } from '../database.js';
import { CrewRepositories } from '../repositories.js';

function makeTask(overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: 'task-1',
    title: '测试任务',
    targetDir: '/tmp/crewdesk-test',
    isGitRepo: false,
    worktreePath: null,
    branchName: null,
    orchestrationMode: 'single',
    autoApprovePlan: false,
    defaultEngineId: 'pi',
    defaultModel: null,
    status: 'idle',
    plan: null,
    reportPath: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeNode(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: 'node-1',
    taskId: 'task-1',
    role: 'single',
    title: '执行节点',
    engineId: 'pi',
    model: null,
    sessionId: null,
    worktreePath: null,
    status: 'pending',
    dependsOn: [],
    brief: '完成测试切片',
    round: 0,
    bubble: '',
    startedAt: null,
    endedAt: null,
    ...overrides,
  };
}

function makeHandoff(overrides: Partial<HandoffBundle> = {}): HandoffBundle {
  return {
    id: 'handoff-1',
    taskId: 'task-1',
    nodeId: 'node-1',
    fromEngineId: 'pi',
    toEngineId: 'claude',
    reason: 'quota exceeded',
    worktreePath: '/tmp/crewdesk-worktree',
    snapshotMarkdown: '快照',
    createdAt: Date.now(),
    ...overrides,
  };
}

function setup(): { db: CrewDatabase; repos: CrewRepositories } {
  const db = openDatabase(':memory:');
  const repos = new CrewRepositories(db);
  return { db, repos };
}

describe('CrewDatabase 与 CrewRepositories', () => {
  it('在 :memory: 上幂等建表并写入 4 个默认引擎种子', () => {
    const { db, repos } = setup();
    try {
      const engines = repos.listEngines();
      expect(engines.map((engine) => engine.id)).toEqual(['agy', 'claude', 'codex', 'pi']);
      expect(engines.every((engine) => engine.status === 'unknown')).toBe(true);

      // 再次初始化不应重复插入种子。
      db.initialize();
      expect(repos.listEngines()).toHaveLength(4);
    } finally {
      db.close();
    }
  });

  it('覆盖 5 张表的完整 CRUD 与任务级联删除', () => {
    const { db, repos } = setup();
    try {
      const task = makeTask();
      expect(repos.createTask(task)).toEqual(task);
      expect(repos.getTask(task.id)).toEqual(task);
      expect(repos.listTasks()).toHaveLength(1);

      const updated = repos.updateTask(task.id, { status: 'running' });
      expect(updated?.status).toBe('running');

      const node = makeNode();
      expect(repos.createNode(node)).toEqual(node);
      expect(repos.listNodes(task.id)).toHaveLength(1);
      expect(repos.updateNode(node.id, { status: 'working' })?.status).toBe('working');

      const handoff = makeHandoff();
      expect(repos.createHandoff(handoff)).toEqual(handoff);
      expect(repos.listHandoffs(task.id)).toHaveLength(1);

      const event = repos.appendEvent({
        taskId: task.id,
        nodeId: node.id,
        agentId: 'pi',
        type: 'node.started',
        summary: '启动',
      });
      expect(event.seq).toBe(1);
      expect(repos.listEventsAfter(task.id, 0)).toHaveLength(1);

      repos.deleteTask(task.id);
      expect(repos.getTask(task.id)).toBeUndefined();
      expect(repos.listNodes(task.id)).toHaveLength(0);
      expect(repos.listEventsAfter(task.id, 0)).toHaveLength(0);
      expect(repos.listHandoffs(task.id)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('appendEvent 对同一任务生成 1,2,3 单调递增 seq，不同任务各自独立', () => {
    const { db, repos } = setup();
    try {
      repos.createTask(makeTask({ id: 'task-a' }));
      repos.createTask(makeTask({ id: 'task-b' }));

      const seqsA = [1, 2, 3].map(() =>
        repos.appendEvent({
          taskId: 'task-a',
          nodeId: 'node-a',
          agentId: 'pi',
          type: 'node.step',
          summary: '步骤',
        }).seq,
      );
      expect(seqsA).toEqual([1, 2, 3]);

      const firstB = repos.appendEvent({
        taskId: 'task-b',
        nodeId: 'node-b',
        agentId: 'pi',
        type: 'node.started',
        summary: '启动',
      });
      expect(firstB.seq).toBe(1);

      const afterOne = repos.listEventsAfter('task-a', 1);
      expect(afterOne.map((event) => event.seq)).toEqual([2, 3]);
    } finally {
      db.close();
    }
  });

  it('事务内抛错自动回滚，不留脏数据', () => {
    const { db, repos } = setup();
    try {
      expect(() =>
        db.transaction(() => {
          repos.createTask(makeTask({ id: 'dirty-task' }));
          throw new Error('boom');
        }),
      ).toThrow('boom');

      expect(repos.getTask('dirty-task')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('向不存在的 taskId 写 node/event 触发外键约束报错', () => {
    const { db, repos } = setup();
    try {
      repos.createTask(makeTask());

      expect(() => repos.createNode(makeNode({ id: 'orphan-node', taskId: 'missing-task' }))).toThrow();
      expect(() =>
        repos.appendEvent({
          taskId: 'missing-task',
          nodeId: 'node-1',
          agentId: 'pi',
          type: 'node.started',
          summary: '孤儿事件',
        }),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('数据库内塞入协议损坏的 JSON 时 parseOrThrow 抛出 ProtocolValidationError', () => {
    const { db, repos } = setup();
    try {
      repos.createTask(makeTask({ id: 'corrupt-task' }));
      // 语法合法但不符合 BossPlanSchema，读取时必须走 parseOrThrow 并抛协议错误。
      db.raw.prepare('UPDATE tasks SET plan_json = ? WHERE id = ?').run('{"bad":true}', 'corrupt-task');

      expect(() => repos.getTask('corrupt-task')).toThrowError(ProtocolValidationError);
    } finally {
      db.close();
    }
  });
});
