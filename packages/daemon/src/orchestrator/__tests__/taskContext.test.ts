import { describe, expect, it } from 'vitest';

import { DiffSnapshotSchema, type Task, type TaskNode } from '@crewdesk/shared';

import { openDatabase } from '../../db/database.js';
import { CrewRepositories } from '../../db/repositories.js';
import { TaskEventBus } from '../../events/eventBus.js';
import { resolveTurnContext } from '../taskContext.js';

function seedTask(repos: CrewRepositories, mode: 'single' | 'multi' = 'single'): Task {
  const now = 1_700_000_000_000;
  return repos.createTask({
    id: 't-ctx',
    title: '上下文测试任务',
    targetDir: '/tmp/repo',
    isGitRepo: true,
    worktreePath: '/tmp/repo/.crewdesk/worktrees/t-ctx',
    branchName: 'cd/t-ctx',
    orchestrationMode: mode,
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
  });
}

function makeNode(
  repos: CrewRepositories,
  id: string,
  role: TaskNode['role'],
  engineId: string,
  sessionId: string | null,
  round: number,
): TaskNode {
  return repos.createNode({
    id,
    taskId: 't-ctx',
    role,
    title: engineId,
    engineId,
    model: null,
    sessionId,
    worktreePath: '/tmp/repo/.crewdesk/worktrees/t-ctx',
    status: sessionId ? 'done' : 'working',
    dependsOn: [],
    brief: '',
    round,
    bubble: 'done',
    startedAt: 1000 + round * 100,
    endedAt: sessionId ? 1050 + round * 100 : null,
  });
}

describe('resolveTurnContext', () => {
  it('同引擎同角色连续对话且中间无插队时，复用原生 session 且不重复注入上下文', async () => {
    const db = openDatabase(':memory:');
    const repos = new CrewRepositories(db);
    const bus = new TaskEventBus(repos);
    const task = seedTask(repos);

    makeNode(repos, 'n1', 'single', 'pi', 'sess-pi-1', 1);
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'user.message',
      summary: '记住口令',
      payload: { content: '记住口令 CREW-9527' },
    });
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.completed',
      summary: '已记住',
      payload: { finalText: '已记住口令 CREW-9527', sessionId: 'sess-pi-1' },
    });

    makeNode(repos, 'n2', 'single', 'pi', null, 2);
    bus.publish({
      taskId: task.id,
      nodeId: 'n2',
      agentId: 'pi',
      type: 'user.message',
      summary: '追问口令',
      payload: { content: '我刚才给你的口令是什么？' },
    });

    const ctx = await resolveTurnContext({
      repos,
      task,
      role: 'single',
      engineId: 'pi',
      userPrompt: '我刚才给你的口令是什么？',
      currentNodeId: 'n2',
      diffOverride: DiffSnapshotSchema.parse({
        taskId: task.id,
        isGitRepo: true,
        generatedAt: 2000,
        totalAdditions: 0,
        totalDeletions: 0,
        files: [],
      }),
    });

    expect(ctx.inheritedSessionId).toBe('sess-pi-1');
    expect(ctx.prompt).toBe('我刚才给你的口令是什么？');
    db.close();
  });

  it('跨引擎切换绝不串用旧 sessionId，并提取高信噪比改动、工具实录与审阅结论', async () => {
    const db = openDatabase(':memory:');
    const repos = new CrewRepositories(db);
    const bus = new TaskEventBus(repos);
    let task = seedTask(repos);

    makeNode(repos, 'n1', 'single', 'pi', 'sess-pi-1', 1);
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'user.message',
      summary: '实现 auth',
      payload: { content: '新增 src/auth.ts 并跑通测试' },
    });
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.tool_call',
      summary: '写入 src/auth.ts',
      payload: { tool: 'write_file', toolCallId: 'w1', path: 'src/auth.ts' },
    });
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.tool_call',
      summary: '运行 pnpm test',
      payload: { tool: 'bash', toolCallId: 'b1', command: 'pnpm test' },
    });
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.tool_result',
      summary: '完成',
      payload: { tool: 'bash', toolCallId: 'b1', isError: false, output: 'ok' },
    });
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.completed',
      summary: '完成',
      payload: { finalText: '```ts\nconst longCode = 1;\n```\n已完成 refreshToken 实现并通过测试。' },
    });

    task =
      repos.updateTask(task.id, {
        reviewResult: {
          verdict: 'CHANGES_REQUESTED',
          score: 7.5,
          summary: '缺少空 token 检查',
          issues: [{ path: 'src/auth.ts', severity: 'error', message: '空字符串未抛异常' }],
        },
      }) ?? task;

    makeNode(repos, 'n2', 'single', 'claude', null, 2);
    bus.publish({
      taskId: task.id,
      nodeId: 'n2',
      agentId: 'claude',
      type: 'user.message',
      summary: '修复审阅问题',
      payload: { content: '修一下空 token 问题' },
    });

    const ctx = await resolveTurnContext({
      repos,
      task,
      role: 'single',
      engineId: 'claude',
      userPrompt: '修一下空 token 问题',
      currentNodeId: 'n2',
      diffOverride: DiffSnapshotSchema.parse({
        taskId: task.id,
        isGitRepo: true,
        generatedAt: 2000,
        totalAdditions: 12,
        totalDeletions: 0,
        files: [
          { path: 'src/auth.ts', status: 'untracked', additions: 12, deletions: 0, unifiedDiff: '+...' },
        ],
      }),
    });

    expect(ctx.inheritedSessionId).toBeUndefined();
    expect(ctx.prompt).toContain('<crewdesk_context');
    expect(ctx.prompt).toContain('src/auth.ts (+12/-0) [untracked]');
    expect(ctx.prompt).toContain('CHANGES_REQUESTED 7.5/10');
    expect(ctx.prompt).toContain('空字符串未抛异常');
    expect(ctx.prompt).toContain('改动 src/auth.ts');
    expect(ctx.prompt).toContain('pnpm test(通过)');
    expect(ctx.prompt).not.toContain('const longCode = 1');
    db.close();
  });

  it('切回曾用引擎时既保留其原生 sessionId，又只注入中间新增的团队协作增量上下文', async () => {
    const db = openDatabase(':memory:');
    const repos = new CrewRepositories(db);
    const bus = new TaskEventBus(repos);
    const task = seedTask(repos);

    // R1: 单人 pi
    makeNode(repos, 'n1', 'single', 'pi', 'sess-pi-origin', 1);
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'user.message',
      summary: '初始化项目',
      payload: { content: '初始化结构' },
    });
    bus.publish({
      taskId: task.id,
      nodeId: 'n1',
      agentId: 'pi',
      type: 'node.completed',
      summary: '完成',
      payload: { finalText: '初始化完成' },
    });

    // R2: 团队直答 Boss agy
    makeNode(repos, 'n2', 'boss', 'agy', 'sess-agy-1', 2);
    bus.publish({
      taskId: task.id,
      nodeId: 'n2',
      agentId: 'agy',
      type: 'user.message',
      summary: '问一下架构',
      payload: { content: '需要拆几个模块？' },
    });
    bus.publish({
      taskId: task.id,
      nodeId: 'n2',
      agentId: 'agy',
      type: 'node.completed',
      summary: '直接回复',
      payload: { directReply: true, finalText: '建议拆为 math 与 string 两个模块。' },
    });

    // R3: 切回单人 pi
    makeNode(repos, 'n3', 'single', 'pi', null, 3);
    bus.publish({
      taskId: task.id,
      nodeId: 'n3',
      agentId: 'pi',
      type: 'user.message',
      summary: '按建议实现',
      payload: { content: '按刚才团队讨论的模块开写吧' },
    });

    const ctx = await resolveTurnContext({
      repos,
      task,
      role: 'single',
      engineId: 'pi',
      userPrompt: '按刚才团队讨论的模块开写吧',
      currentNodeId: 'n3',
      diffOverride: DiffSnapshotSchema.parse({
        taskId: task.id,
        isGitRepo: true,
        generatedAt: 3000,
        totalAdditions: 0,
        totalDeletions: 0,
        files: [],
      }),
    });

    expect(ctx.inheritedSessionId).toBe('sess-pi-origin');
    expect(ctx.prompt).toContain('<crewdesk_context');
    expect(ctx.prompt).toContain('团队直答·Boss/agy');
    expect(ctx.prompt).toContain('建议拆为 math 与 string 两个模块');
    // 不应重复注入自己 R1 已经知道的初始化信息
    expect(ctx.prompt).not.toContain('单人·pi');
    db.close();
  });
});
