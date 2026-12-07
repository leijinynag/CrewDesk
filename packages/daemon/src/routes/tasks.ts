import { randomUUID } from 'node:crypto';

import {
  ApprovePlanRequestSchema,
  CreateTaskRequestSchema,
  SendMessageRequestSchema,
  UpdateModeRequestSchema,
  UpdateTaskConfigRequestSchema,
  parseOrThrow,
  type Task,
} from '@crewdesk/shared';
import type { Hono } from 'hono';

import type { CrewRepositories } from '../db/repositories.js';
import {
  captureNonGitBaseline,
  cleanupNonGitBaseline,
  computeDiffSnapshot,
  type DiffWatcherManager,
} from '../git/diffWatcher.js';
import { cleanupTaskWorktree, prepareTaskWorkspace } from '../git/worktreeManager.js';
import { buildDefaultMultiAgentConfig } from '../orchestrator/bossPlanner.js';
import type { MultiAgentOrchestrator } from '../orchestrator/multiOrchestrator.js';
import type { SingleAgentRunner } from '../orchestrator/singleRunner.js';

export interface TaskRouteDeps {
  repos: CrewRepositories;
  diffWatcher: DiffWatcherManager;
  singleRunner: SingleAgentRunner;
  multiOrchestrator: MultiAgentOrchestrator;
}

/** 任务 CRUD / 消息 / 停止 / diff 路由。 */
export function registerTaskRoutes(app: Hono, deps: TaskRouteDeps): void {
  const { repos, diffWatcher, singleRunner, multiOrchestrator } = deps;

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
      multiAgentConfig: null,
      reviewResult: null,
      reportPath: null,
      createdAt: now,
      updatedAt: now,
    };

    repos.createTask(task);
    if (!task.isGitRepo) {
      captureNonGitBaseline(task.id, task.targetDir);
    }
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

    // 切到 multi 且尚未配置编队时自动补齐合理默认值，避免 Boss 启动时才报缺配置。
    const defaultConfig =
      req.orchestrationMode === 'multi' && task.multiAgentConfig === null
        ? buildDefaultMultiAgentConfig(task, repos.listEngines())
        : undefined;

    const updated = repos.updateTask(taskId, {
      orchestrationMode: req.orchestrationMode,
      ...(defaultConfig === undefined ? {} : { multiAgentConfig: defaultConfig }),
      updatedAt: Date.now(),
    });

    return c.json({ task: updated ?? task });
  });

  app.patch('/api/tasks/:id/config', async (c) => {
    const taskId = c.req.param('id');
    const task = repos.getTask(taskId);
    if (task === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    const req = parseOrThrow(UpdateTaskConfigRequestSchema, await c.req.json(), 'UpdateTaskConfigRequest');

    // 编队配置或任务默认引擎引用的引擎必须真实存在，否则后续派发会 400；这里提前校验并返回可读错误。
    if (req.defaultEngineId !== undefined && repos.getEngine(req.defaultEngineId) === undefined) {
      return c.json({ error: 'bad_request', message: `引擎 ${req.defaultEngineId} 不存在` }, 400);
    }

    if (req.multiAgentConfig !== undefined) {
      const engineIds = [
        req.multiAgentConfig.bossEngineId,
        req.multiAgentConfig.reviewerEngineId,
        ...req.multiAgentConfig.workerEngineIds,
      ];
      for (const engineId of engineIds) {
        if (repos.getEngine(engineId) === undefined) {
          return c.json({ error: 'bad_request', message: `引擎 ${engineId} 不存在` }, 400);
        }
      }
    }

    const updated = repos.updateTask(taskId, {
      ...(req.defaultEngineId === undefined ? {} : { defaultEngineId: req.defaultEngineId }),
      ...(req.defaultModel === undefined ? {} : { defaultModel: req.defaultModel }),
      ...(req.multiAgentConfig === undefined ? {} : { multiAgentConfig: req.multiAgentConfig }),
      ...(req.autoApprovePlan === undefined ? {} : { autoApprovePlan: req.autoApprovePlan }),
      updatedAt: Date.now(),
    });

    return c.json({ task: updated ?? task });
  });

  app.post('/api/tasks/:id/plan/approve', async (c) => {
    const taskId = c.req.param('id');
    const req = parseOrThrow(ApprovePlanRequestSchema, await c.req.json(), 'ApprovePlanRequest');

    const result = await multiOrchestrator.approvePlan(taskId, req);
    return c.json(
      { task: result.task, ...(result.node === undefined ? {} : { node: result.node }) },
      202,
    );
  });

  app.post('/api/tasks/:id/messages', async (c) => {
    const taskId = c.req.param('id');
    const req = parseOrThrow(SendMessageRequestSchema, await c.req.json(), 'SendMessageRequest');

    // 多 Agent 模式下消息即规划目标，路由到 Boss 规划编排器；单 Agent 仍走直连执行。
    const task = repos.getTask(taskId);
    if (task?.orchestrationMode === 'multi') {
      const result = await multiOrchestrator.startPlanning(taskId, {
        goal: req.content,
        forceOrchestrate: req.forceOrchestrate,
      });
      return c.json(result, 202);
    }

    const result = await singleRunner.sendMessage(taskId, req);
    return c.json(result, 202);
  });

  app.post('/api/tasks/:id/stop', async (c) => {
    const taskId = c.req.param('id');
    if (repos.getTask(taskId) === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    const [singleStopped, multiStopped] = await Promise.all([
      singleRunner.stopTask(taskId),
      multiOrchestrator.stopTask(taskId),
    ]);
    return c.json({ ok: true, stopped: singleStopped || multiStopped });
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
    await multiOrchestrator.stopTask(taskId);
    diffWatcher.unwatchTask(taskId);

    const cleanupWorktree = c.req.query('cleanupWorktree') ?? 'true';
    if (cleanupWorktree === 'true') {
      await cleanupTaskWorktree(task);
    }
    if (!task.isGitRepo) {
      cleanupNonGitBaseline(task.id);
    }

    repos.deleteTask(taskId);
    return c.json({ ok: true });
  });
}
