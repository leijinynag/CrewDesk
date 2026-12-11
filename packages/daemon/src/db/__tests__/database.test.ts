import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import {
  ProtocolValidationError,
  type HandoffBundle,
  type Task,
  type TaskNode,
} from '@crewdesk/shared';

import { CrewDatabase, openDatabase } from '../database.js';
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
    teamSubMode: 'workflow',
    autoApprovePlan: false,
    defaultEngineId: 'pi',
    defaultModel: null,
    status: 'idle',
    plan: null,
    multiAgentConfig: null,
    reviewResult: null,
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

  it('旧版 tasks 表缺少 config_json/review_json 时 initialize 幂等补齐并可读写两个新字段', () => {
    const raw = new DatabaseSync(':memory:');
    // 模拟旧版表结构：没有 config_json / review_json 两列。
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        target_dir TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL,
        worktree_path TEXT,
        branch_name TEXT,
        orchestration_mode TEXT NOT NULL,
        auto_approve_plan INTEGER NOT NULL,
        default_engine_id TEXT NOT NULL,
        default_model TEXT,
        status TEXT NOT NULL,
        plan_json TEXT,
        report_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const db = new CrewDatabase(raw, ':memory:');
    const repos = new CrewRepositories(db);
    try {
      db.initialize();

      const columns = raw
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((row) => String((row as { name: unknown }).name));
      expect(columns).toEqual(expect.arrayContaining(['config_json', 'review_json']));

      const multiAgentConfig = {
        bossEngineId: 'agy',
        bossModel: null,
        workerEngineIds: ['codex', 'claude'],
        reviewerEngineId: 'pi',
        reviewerModel: null,
        maxReviewRounds: 2,
      };
      const reviewResult = {
        verdict: 'PASS' as const,
        score: 9,
        summary: '验收通过',
        issues: [],
      };

      const task = makeTask({ multiAgentConfig, reviewResult });
      expect(repos.createTask(task)).toEqual(task);

      const loaded = repos.getTask(task.id);
      expect(loaded?.multiAgentConfig).toEqual(multiAgentConfig);
      expect(loaded?.reviewResult).toEqual(reviewResult);

      // 再初始化一次仍保持幂等，不重复执行 DDL、不丢数据。
      db.initialize();
      expect(repos.getTask(task.id)?.multiAgentConfig).toEqual(multiAgentConfig);
    } finally {
      db.close();
    }
  });

  it('旧版 projects/tasks 幂等升级多仓库与团队子模式列，且支持多份 task_plans 版本化 CRUD', () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        is_git_repo INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        worktree_hooks_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        target_dir TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL,
        worktree_path TEXT,
        branch_name TEXT,
        orchestration_mode TEXT NOT NULL,
        auto_approve_plan INTEGER NOT NULL,
        default_engine_id TEXT NOT NULL,
        default_model TEXT,
        status TEXT NOT NULL,
        plan_json TEXT,
        report_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const db = new CrewDatabase(raw, ':memory:');
    const repos = new CrewRepositories(db);
    try {
      db.initialize();
      const projectCols = raw
        .prepare('PRAGMA table_info(projects)')
        .all()
        .map((row) => String((row as { name: unknown }).name));
      expect(projectCols).toEqual(
        expect.arrayContaining(['secondary_repos_json', 'worktree_isolation_mode', 'role_templates_json']),
      );

      const proj = repos.ensureProject({ rootPath: '/tmp/main-repo', isGitRepo: true, name: 'main-repo' });
      const updatedProj = repos.updateProject(proj.id, {
        secondaryRepos: [{ id: 'sec-1', alias: 'frontend', rootPath: '/tmp/web-repo', isGitRepo: true }],
        worktreeIsolationMode: 'direct',
        roleTemplates: [
          {
            id: 'role-fe',
            handle: 'frontend',
            displayName: 'Frontend Dev',
            engineId: 'claude',
            model: null,
            repoAlias: 'frontend',
            writable: true,
            systemPrompt: '专注前端',
            skillPaths: [],
          },
        ],
      });
      expect(updatedProj?.secondaryRepos).toHaveLength(1);
      expect(updatedProj?.worktreeIsolationMode).toBe('direct');
      expect(updatedProj?.roleTemplates?.[0]?.handle).toBe('frontend');

      const task = repos.createTask(
        makeTask({ id: 'task-plans-1', projectId: proj.id, teamSubMode: 'workflow', activePlanId: null }),
      );
      expect(repos.nextTaskPlanSeq(task.id)).toBe(1);
      const p1 = repos.createTaskPlan({
        id: 'plan-1',
        taskId: task.id,
        seq: 1,
        title: '第一版设计方案',
        markdownPath: '/tmp/main-repo/.crewdesk/plans/task-plans-1/plan-01.md',
        markdownContent: '# 第一版设计方案\n\n详细设计',
        manifest: null,
        status: 'draft',
        createdByHandle: 'boss',
        createdAt: 10,
        updatedAt: 10,
      });
      expect(p1.seq).toBe(1);
      expect(repos.nextTaskPlanSeq(task.id)).toBe(2);
      const p2 = repos.createTaskPlan({
        id: 'plan-2',
        taskId: task.id,
        seq: 2,
        title: '第二版修订方案',
        markdownPath: '/tmp/main-repo/.crewdesk/plans/task-plans-1/plan-02.md',
        markdownContent: '# 第二版修订方案\n\n更新接口契约',
        manifest: {
          complexity: 'medium',
          skipReview: false,
          subtasks: [
            {
              id: 's1',
              title: '前端页面',
              ownerHandle: 'frontend',
              repoAlias: 'frontend',
              planSection: '## 前端',
              brief: '实现登录页',
              expectedFiles: ['src/Login.tsx'],
              dependsOn: [],
              verifyCommands: ['pnpm test'],
            },
          ],
          acceptanceCriteria: ['页面可登录'],
        },
        status: 'approved',
        createdByHandle: 'boss',
        createdAt: 20,
        updatedAt: 20,
      });
      expect(p2.manifest?.subtasks[0]?.repoAlias).toBe('frontend');
      expect(repos.listTaskPlans(task.id).map((p) => p.seq)).toEqual([1, 2]);
      expect(repos.updateTaskPlan('plan-1', { status: 'superseded' })?.status).toBe('superseded');

      repos.deleteTask(task.id);
      expect(repos.listTaskPlans(task.id)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('crew_members 与 team_messages 支持 CRUD、afterSeq 增量查询与级联删除', () => {
    const { db, repos } = setup();
    try {
      const task = repos.createTask(
        makeTask({ id: 'task-crew-1', orchestrationMode: 'multi', teamSubMode: 'group_chat' }),
      );
      const member = repos.createCrewMember({
        id: 'm-1',
        taskId: task.id,
        handle: 'backend',
        displayName: '后端工程师',
        engineId: 'codex',
        model: null,
        repoAlias: 'primary',
        writable: true,
        systemPrompt: '负责 REST 接口',
        skillPaths: ['.agent/skills/api/SKILL.md'],
        sessionId: null,
        lastReadMsgSeq: 0,
        status: 'waiting',
        createdAt: 100,
        updatedAt: 100,
      });
      expect(member.handle).toBe('backend');
      expect(repos.getCrewMemberByHandle(task.id, 'BackEnd')?.id).toBe('m-1');

      const updatedMember = repos.updateCrewMember('m-1', {
        status: 'working',
        sessionId: 'sess-be-1',
        lastReadMsgSeq: 2,
        updatedAt: 110,
      });
      expect(updatedMember?.status).toBe('working');
      expect(updatedMember?.sessionId).toBe('sess-be-1');
      expect(updatedMember?.lastReadMsgSeq).toBe(2);

      const m1 = repos.createTeamMessage({
        taskId: task.id,
        senderType: 'human',
        senderHandle: 'human',
        content: '@backend 请核对接口字段',
        mentions: ['backend'],
        planId: null,
        hopCount: 0,
      });
      const m2 = repos.createTeamMessage({
        taskId: task.id,
        senderType: 'member',
        senderHandle: 'backend',
        content: '收到，已补充字段 @human',
        mentions: ['human'],
        planId: null,
        hopCount: 1,
      });
      expect([m1.seq, m2.seq]).toEqual([1, 2]);
      expect(repos.listTeamMessages(task.id, 1).map((m) => m.seq)).toEqual([2]);

      repos.deleteTask(task.id);
      expect(repos.listCrewMembers(task.id)).toHaveLength(0);
      expect(repos.listTeamMessages(task.id)).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
