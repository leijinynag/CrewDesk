import { randomUUID } from 'node:crypto';

import {
  CreateTaskRequestSchema,
  SendMessageRequestSchema,
  UpdateModeRequestSchema,
  parseOrThrow,
  type Task,
} from '@crewdesk/shared';
import type { Hono } from 'hono';

import type { CrewRepositories } from '../db/repositories.js';
import { computeDiffSnapshot, type DiffWatcherManager } from '../git/diffWatcher.js';
import { cleanupTaskWorktree, prepareTaskWorkspace } from '../git/worktreeManager.js';
import type { SingleAgentRunner } from '../orchestrator/singleRunner.js';

export interface TaskRouteDeps {
  repos: CrewRepositories;
  diffWatcher: DiffWatcherManager;
  singleRunner: SingleAgentRunner;
}

/** 任务 CRUD / 消息 / 停止 / diff 路由。 */
export function registerTaskRoutes(app: Hono, deps: TaskRouteDeps): void {
  const { repos, diffWatcher, singleRunner } = deps;

  app.get('/api/tasks', (c) => {
    return c.json({ tasks: repos.listTasks() });
  });

  app.post('/api/tasks', async (c) => {
    const req = parseOrThrow(CreateTaskRequestSchema, await c.req.json(), 'CreateTaskRequest');

    if (repos.getEngine(req.engineId) === undefined) {
      return c.json({ error: 'engine_not_found', message: `引擎 ${req.engineId} 不存在` }, 400);
    }

    const taskId = randomUUID();
    const prepared = await prepareTaskWorkspace(taskId, req.targetDir);
    const now = Date.now();

    const task: Task = {
      id: taskId,
      title: req.title,
      targetDir: req.targetDir,
      isGitRepo: prepared.isGitRepo,
      worktreePath: prepared.worktreePath,
      branchName: prepared.branchName,
      orchestrationMode: req.orchestrationMode,
      autoApprovePlan: req.autoApprovePlan,
      defaultEngineId: req.engineId,
      defaultModel: req.model ?? null,
      status: 'idle',
      plan: null,
      reportPath: null,
      createdAt: now,
      updatedAt: now,
    };

    repos.createTask(task);
    diffWatcher.watchTask(task);

    return c.json({ task }, 201);
  });

  app.get('/api/tasks/:id', async (c) => {
    const taskId = c.req.param('id');
    const task = repos.getTask(taskId);
    if (task === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    const nodes = repos.listNodes(taskId);
    const events = repos.listEventsAfter(taskId, 0);
    const diff = await computeDiffSnapshot(task);

    return c.json({ task, nodes, events, diff });
  });

  app.patch('/api/tasks/:id/mode', async (c) => {
    const taskId = c.req.param('id');
    const task = repos.getTask(taskId);
    if (task === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    const req = parseOrThrow(UpdateModeRequestSchema, await c.req.json(), 'UpdateModeRequest');
    const updated = repos.updateTask(taskId, {
      orchestrationMode: req.orchestrationMode,
      updatedAt: Date.now(),
    });

    return c.json({ task: updated ?? task });
  });

  app.post('/api/tasks/:id/messages', async (c) => {
    const taskId = c.req.param('id');
    const req = parseOrThrow(SendMessageRequestSchema, await c.req.json(), 'SendMessageRequest');

    const result = await singleRunner.sendMessage(taskId, req);
    return c.json(result, 202);
  });

  app.post('/api/tasks/:id/stop', async (c) => {
    const taskId = c.req.param('id');
    if (repos.getTask(taskId) === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    const stopped = await singleRunner.stopTask(taskId);
    return c.json({ ok: true, stopped });
  });

  app.get('/api/tasks/:id/diff', async (c) => {
    const taskId = c.req.param('id');
    const task = repos.getTask(taskId);
    if (task === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    const diff = await computeDiffSnapshot(task);
    return c.json({ diff });
  });

  app.delete('/api/tasks/:id', async (c) => {
    const taskId = c.req.param('id');
    const task = repos.getTask(taskId);
    if (task === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    await singleRunner.stopTask(taskId);
    diffWatcher.unwatchTask(taskId);

    const cleanupWorktree = c.req.query('cleanupWorktree') ?? 'true';
    if (cleanupWorktree === 'true') {
      await cleanupTaskWorktree(task);
    }

    repos.deleteTask(taskId);
    return c.json({ ok: true });
  });
}
