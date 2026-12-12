import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  AgentSayRequestSchema,
  ApprovePlanRequestSchema,
  CreateCrewMemberRequestSchema,
  CreateTaskPlanRequestSchema,
  CreateTaskRequestSchema,
  DispatchPlanToWorkflowRequestSchema,
  GenerateReportRequestSchema,
  HandoffNodeRequestSchema,
  LandTaskRequestSchema,
  PostBoardMessageRequestSchema,
  SendMessageRequestSchema,
  UpdateCrewMemberRequestSchema,
  UpdateModeRequestSchema,
  UpdateTaskConfigRequestSchema,
  UpdateTaskPlanRequestSchema,
  parseOrThrow,
  type Task,
} from '@crewdesk/shared';
import type { Hono } from 'hono';

import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import { landTaskChanges } from '../git/codeLanding.js';
import {
  captureNonGitBaseline,
  cleanupNonGitBaseline,
  computeDiffSnapshot,
  type DiffWatcherManager,
} from '../git/diffWatcher.js';
import { cleanupTaskWorktree, prepareTaskWorkspace } from '../git/worktreeManager.js';
import { buildDefaultMultiAgentConfig } from '../orchestrator/bossPlanner.js';
import type { HandoffService } from '../orchestrator/handoffService.js';
import type { MultiAgentOrchestrator } from '../orchestrator/multiOrchestrator.js';
import type { SingleAgentRunner } from '../orchestrator/singleRunner.js';
import type { TeamBoardRouter } from '../orchestrator/teamBoardRouter.js';
import type { ReportGenerator } from '../report/reportGenerator.js';

export interface TaskRouteDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  diffWatcher: DiffWatcherManager;
  singleRunner: SingleAgentRunner;
  multiOrchestrator: MultiAgentOrchestrator;
  teamBoardRouter?: TeamBoardRouter;
  handoffService: HandoffService;
  reportGenerator: ReportGenerator;
  patchesDir?: string;
}

/** 任务 CRUD / 消息 / 停止 / diff 路由。 */
export function registerTaskRoutes(app: Hono, deps: TaskRouteDeps): void {
  const {
    repos,
    eventBus,
    diffWatcher,
    singleRunner,
    multiOrchestrator,
    teamBoardRouter,
    handoffService,
    reportGenerator,
  } = deps;

  app.get('/api/tasks', (c) => {
    return c.json({ tasks: repos.listTasks() });
  });

  app.post('/api/tasks', async (c) => {
    const req = parseOrThrow(CreateTaskRequestSchema, await c.req.json(), 'CreateTaskRequest');

    if (repos.getEngine(req.engineId) === undefined) {
      return c.json({ error: 'engine_not_found', message: `引擎 ${req.engineId} 不存在` }, 400);
    }

    let resolvedTargetDir: string;
    let existingProject = undefined;
    if (req.projectId !== undefined) {
      const project = repos.getProject(req.projectId);
      if (project === undefined) {
        return c.json({ error: 'project_not_found', message: `项目 ${req.projectId} 不存在` }, 404);
      }
      resolvedTargetDir = project.rootPath;
      existingProject = project;
    } else {
      resolvedTargetDir = path.resolve(req.targetDir!);
      existingProject = repos.getProjectByRootPath(resolvedTargetDir);
    }

    const taskId = randomUUID();
    const isolationMode = existingProject?.worktreeIsolationMode ?? 'worktree';
    const prepared = await prepareTaskWorkspace(taskId, resolvedTargetDir, {
      dbHooks: existingProject?.worktreeHooks,
      isolationMode,
    });
    const project = repos.ensureProject({
      rootPath: resolvedTargetDir,
      isGitRepo: prepared.isGitRepo,
    });
    const now = Date.now();

    const task: Task = {
      id: taskId,
      projectId: project.id,
      title: req.title,
      targetDir: resolvedTargetDir,
      isGitRepo: prepared.isGitRepo,
      worktreePath: prepared.worktreePath,
      branchName: prepared.branchName,
      orchestrationMode: req.orchestrationMode,
      teamSubMode: 'workflow',
      autoApprovePlan: req.autoApprovePlan,
      defaultEngineId: req.engineId,
      defaultModel: req.model ?? null,
      status: 'idle',
      plan: null,
      multiAgentConfig: null,
      reviewResult: null,
      reportPath: null,
      fallbackChain: [],
      createdAt: now,
      updatedAt: now,
    };

    repos.createTask(task);
    repos.updateProject(project.id, { updatedAt: now });
    if (prepared.hooksResult?.executed) {
      const hr = prepared.hooksResult;
      const parts: string[] = [];
      if (hr.copiedFiles.length > 0) parts.push(`拷贝 ${hr.copiedFiles.length} 个文件`);
      if (hr.symlinkedDirs.length > 0) parts.push(`软链 ${hr.symlinkedDirs.length} 个目录`);
      if (hr.commandsRun.length > 0) parts.push(`执行 ${hr.commandsRun.length} 条 setup 命令`);
      if (hr.warnings.length > 0) parts.push(`${hr.warnings.length} 条告警`);
      eventBus.publish({
        taskId: task.id,
        nodeId: 'system',
        agentId: 'worktree-hooks',
        type: 'node.step',
        summary: `Worktree 钩子已执行：${parts.join('，') || '完成'}`,
        payload: { ...hr },
      });
    }
    if (!task.isGitRepo) {
      captureNonGitBaseline(task.id, task.targetDir);
    }
    diffWatcher.watchTask(task);

    return c.json({ task, project }, 201);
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
    const handoffs = repos.listHandoffs(taskId);
    const plans = repos.listTaskPlans(taskId);
    const crewMembers = repos.listCrewMembers(taskId);
    const boardMessages = repos.listTeamMessages(taskId, 0);

    return c.json({ task, nodes, events, diff, handoffs, plans, crewMembers, boardMessages });
  });

  app.get('/api/tasks/:id/plans', (c) => {
    const taskId = c.req.param('id');
    if (repos.getTask(taskId) === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }
    return c.json({ plans: repos.listTaskPlans(taskId) });
  });

  app.post('/api/tasks/:id/plans', async (c) => {
    const taskId = c.req.param('id');
    const req = parseOrThrow(CreateTaskPlanRequestSchema, await c.req.json(), 'CreateTaskPlanRequest');
    const plan = multiOrchestrator.planManager.createManualPlan(taskId, req);
    return c.json({ plan }, 201);
  });

  app.patch('/api/tasks/:id/plans/:planId', async (c) => {
    const taskId = c.req.param('id');
    const planId = c.req.param('planId');
    const req = parseOrThrow(UpdateTaskPlanRequestSchema, await c.req.json(), 'UpdateTaskPlanRequest');
    const plan = multiOrchestrator.planManager.updatePlan(taskId, planId, req);
    return c.json({ plan });
  });

  app.post('/api/tasks/:id/plans/:planId/dispatch-workflow', async (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    const planId = c.req.param('planId');
    const rawBody = await c.req.text();
    const parsedInput: unknown = rawBody.trim().length === 0 ? {} : (JSON.parse(rawBody) as unknown);
    const req = parseOrThrow(
      DispatchPlanToWorkflowRequestSchema,
      parsedInput,
      'DispatchPlanToWorkflowRequest',
    );
    const result = await teamBoardRouter.dispatchPlanToWorkflow(taskId, planId, req);
    return c.json(result);
  });

  app.get('/api/tasks/:id/board/messages', (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    const afterSeqRaw = c.req.query('afterSeq') ?? '0';
    if (!/^\d+$/.test(afterSeqRaw)) {
      return c.json({ error: 'invalid_after_seq', message: 'afterSeq 必须为非负整数' }, 400);
    }
    const afterSeq = Number(afterSeqRaw);
    return c.json({ messages: teamBoardRouter.listMessages(taskId, afterSeq) });
  });

  app.post('/api/tasks/:id/board/messages', async (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    const req = parseOrThrow(PostBoardMessageRequestSchema, await c.req.json(), 'PostBoardMessageRequest');
    const message = teamBoardRouter.postHumanMessage(taskId, req);
    return c.json({ message }, 201);
  });

  app.post('/api/tasks/:id/board/agent-say', async (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    teamBoardRouter.verifyBoardToken(taskId, c.req.header('x-crewdesk-board-token'));
    const req = parseOrThrow(AgentSayRequestSchema, await c.req.json(), 'AgentSayRequest');
    const result = teamBoardRouter.handleAgentSay(taskId, req);
    return c.json(result, 201);
  });

  app.get('/api/tasks/:id/board/wait-reply', async (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    teamBoardRouter.verifyBoardToken(taskId, c.req.header('x-crewdesk-board-token'));
    const afterSeqRaw = c.req.query('afterSeq') ?? '0';
    if (!/^\d+$/.test(afterSeqRaw)) {
      return c.json({ error: 'invalid_after_seq', message: 'afterSeq 必须为非负整数' }, 400);
    }
    const forHandle = (c.req.query('forHandle') ?? '').trim();
    if (forHandle.length === 0) {
      return c.json({ error: 'bad_request', message: 'wait-reply 必须提供 forHandle' }, 400);
    }
    const fromHandlesRaw = c.req.query('fromHandles') ?? '';
    const fromHandles = fromHandlesRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const timeoutRaw = Number(c.req.query('timeoutMs') ?? '90000');
    const timeoutMs = Number.isFinite(timeoutRaw) ? timeoutRaw : 90_000;

    const ac = new AbortController();
    const onAbort = (): void => ac.abort();
    c.req.raw.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const outcome = await teamBoardRouter.waitForReply(
        taskId,
        {
          afterSeq: Number(afterSeqRaw),
          forHandle,
          fromHandles,
          timeoutMs,
        },
        ac.signal,
      );
      return c.json(outcome);
    } finally {
      c.req.raw.signal?.removeEventListener('abort', onAbort);
    }
  });

  app.post('/api/tasks/:id/board/pause-all', async (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    if (repos.getTask(taskId) === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }
    const result = await teamBoardRouter.pauseAll(taskId);
    return c.json({ ok: true as const, ...result });
  });

  app.get('/api/tasks/:id/crew', (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    return c.json({ members: teamBoardRouter.listCrew(taskId) });
  });

  app.post('/api/tasks/:id/crew', async (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    const req = parseOrThrow(CreateCrewMemberRequestSchema, await c.req.json(), 'CreateCrewMemberRequest');
    const member = teamBoardRouter.addMember(taskId, req);
    return c.json({ member }, 201);
  });

  app.patch('/api/tasks/:id/crew/:memberId', async (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    const memberId = c.req.param('memberId');
    const req = parseOrThrow(UpdateCrewMemberRequestSchema, await c.req.json(), 'UpdateCrewMemberRequest');
    const member = teamBoardRouter.updateMember(taskId, memberId, req);
    return c.json({ member });
  });

  app.delete('/api/tasks/:id/crew/:memberId', (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    const memberId = c.req.param('memberId');
    teamBoardRouter.removeMember(taskId, memberId);
    return c.json({ ok: true });
  });

  app.post('/api/tasks/:id/crew/:memberId/stop', (c) => {
    if (teamBoardRouter === undefined) {
      return c.json({ error: 'internal_server_error', message: 'TeamBoardRouter 未初始化' }, 500);
    }
    const taskId = c.req.param('id');
    const memberId = c.req.param('memberId');
    const stopped = teamBoardRouter.stopMember(taskId, memberId);
    return c.json({ ok: true, stopped });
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
      ...(req.teamSubMode === undefined ? {} : { teamSubMode: req.teamSubMode }),
      ...(defaultConfig === undefined ? {} : { multiAgentConfig: defaultConfig }),
      updatedAt: Date.now(),
    });

    if (
      (updated?.orchestrationMode ?? req.orchestrationMode) === 'multi' &&
      (updated?.teamSubMode ?? req.teamSubMode) === 'group_chat' &&
      teamBoardRouter !== undefined
    ) {
      teamBoardRouter.ensureCrewInitialized(taskId);
    }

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

    // 备选链中的每个引擎也必须真实存在，否则限流时无法完成无人值守切换。
    if (req.fallbackChain !== undefined) {
      for (const engineId of req.fallbackChain) {
        if (repos.getEngine(engineId) === undefined) {
          return c.json({ error: 'bad_request', message: `引擎 ${engineId} 不存在` }, 400);
        }
      }
    }

    const updated = repos.updateTask(taskId, {
      ...(req.title === undefined ? {} : { title: req.title.trim() }),
      ...(req.defaultEngineId === undefined ? {} : { defaultEngineId: req.defaultEngineId }),
      ...(req.defaultModel === undefined ? {} : { defaultModel: req.defaultModel }),
      ...(req.multiAgentConfig === undefined ? {} : { multiAgentConfig: req.multiAgentConfig }),
      ...(req.autoApprovePlan === undefined ? {} : { autoApprovePlan: req.autoApprovePlan }),
      ...(req.fallbackChain === undefined ? {} : { fallbackChain: req.fallbackChain }),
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

  app.get('/api/tasks/:id/handoffs', (c) => {
    const taskId = c.req.param('id');
    if (repos.getTask(taskId) === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    return c.json({ handoffs: repos.listHandoffs(taskId) });
  });

  app.post('/api/tasks/:id/nodes/:nodeId/handoff', async (c) => {
    const taskId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const req = parseOrThrow(HandoffNodeRequestSchema, await c.req.json(), 'HandoffNodeRequest');

    const result = await handoffService.handoffNode(taskId, nodeId, req);
    return c.json(result, req.mode === 'snapshot_only' ? 201 : 202);
  });

  app.post('/api/tasks/:id/stop', async (c) => {
    const taskId = c.req.param('id');
    if (repos.getTask(taskId) === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    handoffService.cancelPendingFallback(taskId);
    const [singleStopped, multiStopped, boardPause] = await Promise.all([
      singleRunner.stopTask(taskId),
      multiOrchestrator.stopTask(taskId),
      teamBoardRouter?.pauseAll(taskId) ?? Promise.resolve({ stoppedCount: 0, releasedWaiters: 0 }),
    ]);
    const boardStopped = boardPause.stoppedCount > 0 || boardPause.releasedWaiters > 0;
    return c.json({ ok: true, stopped: singleStopped || multiStopped || boardStopped });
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

  app.get('/api/tasks/:id/report', async (c) => {
    const taskId = c.req.param('id');
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const download = c.req.query('download') === '1' || c.req.query('download') === 'true';

    const report = await reportGenerator.readOrGenerateHtml(taskId, {
      refresh,
      enhanceWithAi: false,
    });

    const headers: Record<string, string> = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    };
    if (download) {
      headers['Content-Disposition'] = `attachment; filename="${report.fileName}"`;
    }
    return new Response(report.html, { status: 200, headers });
  });

  app.post('/api/tasks/:id/report', async (c) => {
    const taskId = c.req.param('id');
    const rawBody = await c.req.text();
    const parsedInput: unknown = rawBody.trim().length === 0 ? {} : (JSON.parse(rawBody) as unknown);
    const req = parseOrThrow(GenerateReportRequestSchema, parsedInput, 'GenerateReportRequest');

    const result = await reportGenerator.generateReport(taskId, req);
    return c.json(result);
  });

  app.post('/api/tasks/:id/land', async (c) => {
    const taskId = c.req.param('id');
    const req = parseOrThrow(LandTaskRequestSchema, await c.req.json(), 'LandTaskRequest');

    const result = await landTaskChanges(
      {
        repos,
        eventBus,
        diffWatcher,
        singleRunner,
        multiOrchestrator,
        patchesDir: deps.patchesDir,
      },
      taskId,
      req,
    );
    return c.json(result);
  });

  app.delete('/api/tasks/:id', async (c) => {
    const taskId = c.req.param('id');
    const task = repos.getTask(taskId);
    if (task === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    await singleRunner.stopTask(taskId);
    await multiOrchestrator.stopTask(taskId);
    await teamBoardRouter?.pauseAll(taskId);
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
