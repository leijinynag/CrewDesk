import { randomUUID } from 'node:crypto';

import type {
  ApprovePlanRequest,
  BossPlan,
  EngineProfile,
  MultiAgentConfig,
  Task,
  TaskNode,
} from '@crewdesk/shared';

import type {
  AgentAdapter,
  AgentRunResult,
  NormalizedEventDraft,
} from '../adapters/base.js';
import type { ProcessManager } from '../adapters/processManager.js';
import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import {
  buildBossPlanPrompt,
  parseBossOutputWithMarkdown,
  PlanValidationError,
} from './planParser.js';
import { PlanManager } from './planManager.js';
import { getCrewDeskPiSessionDir, resolveTurnContext } from './taskContext.js';
import {
  AdapterNotAvailableError,
  EngineNotFoundError,
  TaskBusyError,
  TaskNotFoundError,
} from './singleRunner.js';

/** 任务不在 awaiting_approval 状态或 plan 为空时调用审批接口 -> HTTP 409。 */
export class InvalidPlanStateError extends Error {
  constructor(taskId: string) {
    super(`任务 ${taskId} 当前不在等待审批状态，或尚无可用规划`);
    this.name = 'InvalidPlanStateError';
  }
}

interface ActiveRun {
  nodeId: string;
  controller: AbortController;
}

export interface BossPlannerDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  processManager: ProcessManager;
  /** Slice 2.4 接入完整编排器时注入，用于在规划批准后启动 Worker 派发。 */
  onPlanApproved?: (taskId: string) => void;
  planManager?: PlanManager;
}

/**
 * 选择默认多 Agent 编队。
 *
 * 选择顺序：
 * - Boss：agy 在线优先，否则回退任务默认引擎；
 * - Worker：优先从 codex / pi 中挑选 available 的引擎，均不可用则回退任务默认引擎；
 * - Reviewer：claude 在线优先，其次 codex，最后回退任务默认引擎。
 */
export function buildDefaultMultiAgentConfig(task: Task, engines: EngineProfile[]): MultiAgentConfig {
  const availableIds = new Set(
    engines.filter((engine) => engine.status === 'available').map((engine) => engine.id),
  );

  const bossEngineId = availableIds.has('agy') ? 'agy' : task.defaultEngineId;

  const preferredWorkers = ['codex', 'pi'].filter((id) => availableIds.has(id));
  const workerEngineIds = preferredWorkers.length > 0 ? preferredWorkers : [task.defaultEngineId];

  const reviewerEngineId = availableIds.has('claude')
    ? 'claude'
    : availableIds.has('codex')
      ? 'codex'
      : task.defaultEngineId;

  return {
    bossEngineId,
    bossModel: null,
    workerEngineIds,
    reviewerEngineId,
    reviewerModel: null,
    maxReviewRounds: 2,
  };
}

/**
 * 按 subtaskId 覆盖子任务的 assignedRole。
 *
 * 纯函数：不修改入参 plan，返回新的 BossPlan。审批时允许人工把某个子任务改派到其他 Worker 引擎。
 */
export function applySubtaskAssignments(
  plan: BossPlan,
  assignments?: Record<string, { engineId: string; model?: string | null }>,
): BossPlan {
  if (assignments === undefined) return plan;

  return {
    ...plan,
    subtasks: plan.subtasks.map((subtask) => {
      const assignment = assignments[subtask.id];
      if (assignment === undefined) return subtask;
      return { ...subtask, assignedRole: assignment.engineId };
    }),
  };
}

/**
 * Boss 规划编排器。
 *
 * 负责驱动 Boss 引擎输出结构化 BossPlan：
 * - 解析 / DAG 校验失败时自动复用 sessionId 回喂错误重试，最多 2 次（共 3 次尝试）；
 * - 默认暂停在 awaiting_approval 等人工审批，支持任务级 autoApprovePlan 自动跳过；
 * - 单 Agent 升级多 Agent 时通过 priorSummary 继承历史对话上下文。
 */
export class BossPlanner {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly planManager: PlanManager;
  private onQuotaPaused: ((taskId: string, node: TaskNode, reason: string) => void) | undefined;

  constructor(private readonly deps: BossPlannerDeps) {
    this.planManager = deps.planManager ?? new PlanManager({ repos: deps.repos });
  }

  /** 由 MultiAgentOrchestrator 注入：Boss 限流暂停后触发自动备选链调度。 */
  setOnQuotaPaused(handler: (taskId: string, node: TaskNode, reason: string) => void): void {
    this.onQuotaPaused = handler;
  }

  isRunning(taskId: string): boolean {
    return this.activeRuns.has(taskId);
  }

  async stopTask(taskId: string): Promise<boolean> {
    const active = this.activeRuns.get(taskId);
    if (active === undefined) return false;

    active.controller.abort();
    await this.deps.processManager.abortTask(taskId);
    return true;
  }

  async stopAll(): Promise<void> {
    for (const active of this.activeRuns.values()) {
      active.controller.abort();
    }
    await this.deps.processManager.killAll();
  }

  setOnPlanApproved(cb: (taskId: string) => void): void {
    this.deps.onPlanApproved = cb;
  }

  async startPlanning(
    taskId: string,
    options: { goal: string; revisionFeedback?: string; forceOrchestrate?: boolean },
  ): Promise<{ task: Task; node: TaskNode }> {
    const { repos, eventBus, registry } = this.deps;

    let task = repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);
    if (this.activeRuns.has(taskId)) throw new TaskBusyError(taskId);

    // 单 Agent 升级多 Agent 时可能还没有编队配置，这里自动补齐并落库。
    if (task.multiAgentConfig === null) {
      const config = buildDefaultMultiAgentConfig(task, repos.listEngines());
      repos.updateTask(taskId, { multiAgentConfig: config, updatedAt: Date.now() });
      task = repos.getTask(taskId) ?? task;
    }

    const config = task.multiAgentConfig;
    if (config === null) {
      // 防御性保护：上面已补齐，正常流程不会走到这里。
      throw new Error(`任务 ${taskId} 缺少多 Agent 配置`);
    }

    const bossEngine = repos.getEngine(config.bossEngineId);
    if (bossEngine === undefined) throw new EngineNotFoundError(config.bossEngineId);

    const adapter = registry.get(bossEngine.adapterType);
    if (adapter === undefined) throw new AdapterNotAvailableError(bossEngine.adapterType);

    const now = Date.now();
    const node: TaskNode = {
      id: randomUUID(),
      taskId,
      role: 'boss',
      title: bossEngine.displayName,
      engineId: bossEngine.id,
      model: config.bossModel ?? bossEngine.defaultModel,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'working',
      dependsOn: [],
      brief: options.goal,
      round: repos.listNodes(taskId).length + 1,
      bubble: options.revisionFeedback
        ? '正在根据反馈修订方案...'
        : '正在调研并研判任务...',
      startedAt: now,
      endedAt: null,
    };

    repos.createNode(node);

    if (!options.revisionFeedback) {
      eventBus.publish({
        taskId,
        nodeId: node.id,
        agentId: bossEngine.id,
        type: 'user.message',
        summary: options.goal.slice(0, 120),
        payload: { content: options.goal, forceOrchestrate: options.forceOrchestrate === true },
      });
    }

    repos.updateTask(taskId, { status: 'planning', updatedAt: Date.now() });
    eventBus.publish({
      taskId,
      nodeId: node.id,
      agentId: bossEngine.id,
      type: 'task.status_changed',
      summary: '任务进入规划阶段',
      payload: { status: 'planning' },
    });

    const updatedTask = repos.getTask(taskId);
    if (updatedTask === undefined) throw new TaskNotFoundError(taskId);

    const controller = new AbortController();
    this.activeRuns.set(taskId, { nodeId: node.id, controller });

    void this.runBossWithRetries(updatedTask, node, bossEngine, adapter, config, options, controller);

    return { task: updatedTask, node };
  }

  async approvePlan(
    taskId: string,
    req: ApprovePlanRequest,
  ): Promise<{ task: Task; node?: TaskNode }> {
    const { repos, eventBus } = this.deps;

    const task = repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);
    if (task.plan === null || task.status !== 'awaiting_approval') {
      throw new InvalidPlanStateError(taskId);
    }

    if (req.autoApprovePlan !== undefined) {
      repos.updateTask(taskId, { autoApprovePlan: req.autoApprovePlan, updatedAt: Date.now() });
    }

    // 审批事件需要归属到最近的 Boss 节点，保持 SSE 时间线上的 nodeId / agentId 可读。
    const nodes = repos.listNodes(taskId);
    let latestBossNode: TaskNode | undefined;
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const candidate = nodes[index];
      if (candidate !== undefined && candidate.role === 'boss') {
        latestBossNode = candidate;
        break;
      }
    }
    const eventNodeId = latestBossNode?.id ?? taskId;
    const eventAgentId =
      latestBossNode?.engineId ?? task.multiAgentConfig?.bossEngineId ?? task.defaultEngineId;

    if (req.action === 'revise') {
      const feedback = req.feedback?.trim() || '请重新审视并优化执行方案';
      eventBus.publish({
        taskId,
        nodeId: eventNodeId,
        agentId: eventAgentId,
        type: 'plan.rejected',
        summary: '执行方案已打回修订',
        payload: { feedback },
      });

      return this.startPlanning(taskId, {
        goal: task.plan.goalSummary,
        revisionFeedback: feedback,
        forceOrchestrate: true,
      });
    }

    // approve 分支：先校验改派目标引擎真实存在，再落库生成最终执行方案。
    if (req.subtaskAssignments !== undefined) {
      for (const assignment of Object.values(req.subtaskAssignments)) {
        if (repos.getEngine(assignment.engineId) === undefined) {
          throw new EngineNotFoundError(assignment.engineId);
        }
      }
    }

    const updatedPlan = applySubtaskAssignments(task.plan, req.subtaskAssignments);
    repos.updateTask(taskId, { plan: updatedPlan, status: 'running', updatedAt: Date.now() });
    this.planManager.syncActivePlanStatus(taskId, 'approved', updatedPlan);

    const updatedTask = repos.getTask(taskId);
    if (updatedTask === undefined) throw new TaskNotFoundError(taskId);

    eventBus.publish({
      taskId,
      nodeId: eventNodeId,
      agentId: eventAgentId,
      type: 'plan.approved',
      summary: '执行方案已批准',
      payload: { plan: updatedPlan, autoApproved: false },
    });
    eventBus.publish({
      taskId,
      nodeId: eventNodeId,
      agentId: eventAgentId,
      type: 'task.status_changed',
      summary: '任务开始执行',
      payload: { status: 'running' },
    });

    this.deps.onPlanApproved?.(taskId);
    return { task: updatedTask };
  }

  /**
   * 驱动 Boss 引擎并处理自动纠错重试。
   *
   * 不变量：
   * - 首次 + 最多 2 次自动回喂纠错 = 最多 3 次尝试；
   * - 解析 / DAG 校验失败时复用上一轮返回的 sessionId 续接，避免 Boss 丢失已调研的上下文；
   * - 无论成功 / 失败 / 取消，finally 中必须清理 activeRuns，防止任务永久处于“运行中”。
   */
  private async runBossWithRetries(
    task: Task,
    node: TaskNode,
    bossEngine: EngineProfile,
    adapter: AgentAdapter,
    config: MultiAgentConfig,
    options: { goal: string; revisionFeedback?: string; forceOrchestrate?: boolean },
    controller: AbortController,
  ): Promise<void> {
    const { repos, eventBus } = this.deps;
    const maxAttempts = 3;
    let quotaEventEmitted = false;
    let lastError = '';

    const onEvent = (event: NormalizedEventDraft): void => {
      eventBus.publish(event);

      if (
        event.type === 'node.step' ||
        event.type === 'node.tool_call' ||
        event.type === 'node.quota_exceeded'
      ) {
        repos.updateNode(node.id, { bubble: event.summary });
      }
      if (event.type === 'node.quota_exceeded') {
        quotaEventEmitted = true;
      }
    };

    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: bossEngine.id,
      type: 'node.started',
      summary: options.forceOrchestrate ? '强制拆解执行方案' : '开始调研并研判任务',
    });

    try {
      const turnContext = await resolveTurnContext({
        repos,
        task,
        role: 'boss',
        engineId: bossEngine.id,
        userPrompt: options.goal,
        currentNodeId: node.id,
      });

      const project =
        task.projectId !== undefined && task.projectId !== null
          ? repos.getProject(task.projectId)
          : repos.getProjectByRootPath(task.targetDir);

      let sessionId: string | undefined = turnContext.inheritedSessionId;
      const basePrompt = buildBossPlanPrompt({
        goal: turnContext.prompt,
        task,
        project,
        availableEngines: repos.listEngines(),
        revisionFeedback: options.revisionFeedback,
        forceOrchestrate: options.forceOrchestrate,
      });

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const prompt =
          attempt === 1
            ? basePrompt
            : `${basePrompt}\n\n【上一轮输出校验失败，请严格修正后重新输出】\n${lastError}`;

        let result: AgentRunResult;
        try {
          result = await adapter.run({
            taskId: task.id,
            nodeId: node.id,
            agentId: bossEngine.id,
            cwd: task.worktreePath ?? task.targetDir,
            prompt,
            binaryPath: bossEngine.binaryPath,
            model: config.bossModel ?? bossEngine.defaultModel,
            sessionId,
            sessionDir: bossEngine.adapterType === 'pi' ? getCrewDeskPiSessionDir() : undefined,
            ephemeralSession: false,
            extraArgs: bossEngine.extraArgs,
            executionMode: 'plan',
            signal: controller.signal,
            onEvent,
          });
        } catch (error) {
          result = {
            finalText: '',
            exitCode: 1,
            aborted: controller.signal.aborted,
            quotaExceeded: false,
            errorMessage: error instanceof Error ? error.message : String(error),
          };
        }

        if (result.sessionId !== undefined && result.sessionId !== '') {
          sessionId = result.sessionId;
        }

        if (result.aborted) {
          this.finishStopped(task.id, node.id, bossEngine.id);
          return;
        }

        if (result.quotaExceeded) {
          this.finishQuota(task.id, node.id, bossEngine.id, quotaEventEmitted, result);
          return;
        }

        if (result.exitCode !== 0) {
          this.finishFailed(
            task.id,
            node.id,
            bossEngine.id,
            result.errorMessage ?? `Boss 进程退出码 ${result.exitCode}`,
          );
          return;
        }

        try {
          const parsedOutput = parseBossOutputWithMarkdown(result.finalText, {
            forceOrchestrate: options.forceOrchestrate === true || Boolean(options.revisionFeedback),
          });
          const parsedPlan = parsedOutput.plan;

          if (
            parsedPlan.intent === 'direct_reply' &&
            !options.forceOrchestrate &&
            !options.revisionFeedback
          ) {
            this.completeDirectReply(task, node, bossEngine, parsedPlan.directReply ?? parsedPlan.goalSummary, sessionId);
            return;
          }

          const finalPlan = options.forceOrchestrate ? { ...parsedPlan, skipReview: false } : parsedPlan;
          this.completePlanning(task, node, bossEngine, finalPlan, parsedOutput.markdownContent, sessionId);
          return;
        } catch (error) {
          if (!(error instanceof PlanValidationError)) throw error;

          lastError = error.message;
          if (attempt < maxAttempts) {
            eventBus.publish({
              taskId: task.id,
              nodeId: node.id,
              agentId: bossEngine.id,
              type: 'node.step',
              summary: `Plan 校验失败，正在自动回喂错误重试 (第 ${attempt}/2 次)`,
              payload: { message: error.message },
            });
            continue;
          }

          this.finishFailed(task.id, node.id, bossEngine.id, error.message);
          return;
        }
      }
    } catch (error) {
      // 兜底：意外异常也必须落为任务 failed，绝不能以 unhandled rejection 打崩 Daemon。
      this.finishFailed(
        task.id,
        node.id,
        bossEngine.id,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.activeRuns.delete(task.id);
    }
  }

  /** 简单问题直答快车道：跳过审批、Worker 与 Reviewer，直接回到 idle 态继续对话。 */
  private completeDirectReply(
    task: Task,
    node: TaskNode,
    bossEngine: EngineProfile,
    replyText: string,
    sessionId: string | undefined,
  ): void {
    const { repos, eventBus } = this.deps;
    const endedAt = Date.now();
    const cleanReply = replyText.trim();

    this.restoreEngineIfRateLimited(bossEngine.id);

    repos.updateNode(node.id, {
      status: 'done',
      sessionId: sessionId ?? null,
      endedAt,
      bubble: cleanReply.slice(0, 120),
    });

    repos.updateTask(task.id, { status: 'idle', updatedAt: endedAt });

    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: bossEngine.id,
      type: 'node.completed',
      summary: '已直接回复',
      payload: { finalText: cleanReply, directReply: true, sessionId },
    });
    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: bossEngine.id,
      type: 'task.status_changed',
      summary: 'Boss 已直接回复，等待继续输入',
      payload: { status: 'idle' },
    });
  }

  private completePlanning(
    task: Task,
    node: TaskNode,
    bossEngine: EngineProfile,
    plan: BossPlan,
    markdownContent: string,
    sessionId: string | undefined,
  ): void {
    const { repos, eventBus } = this.deps;
    const endedAt = Date.now();

    this.restoreEngineIfRateLimited(bossEngine.id);

    const planRecord = this.planManager.createFromBossPlan(task, plan, markdownContent, {
      createdByHandle: bossEngine.id,
      status: task.autoApprovePlan ? 'approved' : 'draft',
      setActive: true,
    });

    repos.updateTask(task.id, { plan, activePlanId: planRecord.id, updatedAt: endedAt });
    repos.updateNode(node.id, {
      status: 'done',
      sessionId: sessionId ?? null,
      endedAt,
      bubble: plan.goalSummary.slice(0, 120),
    });

    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: bossEngine.id,
      type: 'node.completed',
      summary: '规划完成',
      payload: { plan, planId: planRecord.id, sessionId },
    });
    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: bossEngine.id,
      type: 'plan.ready',
      summary: `执行方案 #${planRecord.seq} 已就绪`,
      payload: { plan, planRecord },
    });

    if (task.autoApprovePlan) {
      repos.updateTask(task.id, { status: 'running', updatedAt: Date.now() });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: bossEngine.id,
        type: 'plan.approved',
        summary: '已自动批准执行方案',
        payload: { plan, autoApproved: true },
      });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: bossEngine.id,
        type: 'task.status_changed',
        summary: '任务开始执行',
        payload: { status: 'running' },
      });
      this.deps.onPlanApproved?.(task.id);
      return;
    }

    repos.updateTask(task.id, { status: 'awaiting_approval', updatedAt: Date.now() });
    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: bossEngine.id,
      type: 'task.status_changed',
      summary: '等待人工审批执行方案',
      payload: { status: 'awaiting_approval' },
    });
  }

  private finishStopped(taskId: string, nodeId: string, agentId: string): void {
    const endedAt = Date.now();
    this.deps.repos.updateNode(nodeId, { status: 'stopped', endedAt });
    this.deps.repos.updateTask(taskId, { status: 'stopped', updatedAt: endedAt });

    this.deps.eventBus.publish({
      taskId,
      nodeId,
      agentId,
      type: 'node.stopped',
      summary: '任务已停止',
    });
    this.deps.eventBus.publish({
      taskId,
      nodeId,
      agentId,
      type: 'task.status_changed',
      summary: '任务已停止',
      payload: { status: 'stopped' },
    });
  }

  private finishQuota(
    taskId: string,
    nodeId: string,
    agentId: string,
    quotaEventEmitted: boolean,
    result: AgentRunResult,
  ): void {
    const endedAt = Date.now();
    const bubble = result.quotaReason ?? '检测到限流，需要切换引擎或稍后重试';
    this.deps.repos.updateNode(nodeId, { status: 'paused_quota', endedAt, bubble });
    this.deps.repos.updateTask(taskId, { status: 'paused_quota', updatedAt: endedAt });

    if (!quotaEventEmitted) {
      this.deps.eventBus.publish({
        taskId,
        nodeId,
        agentId,
        type: 'node.quota_exceeded',
        summary: bubble,
        payload: {
          category: result.quotaCategory,
          reason: result.quotaReason,
          message: result.errorMessage,
        },
      });
    }

    if (result.quotaCategory === 'rate_limit' && this.deps.repos.getEngine(agentId) !== undefined) {
      this.deps.repos.updateEngineProbe(agentId, 'rate_limited');
    }

    this.deps.eventBus.publish({
      taskId,
      nodeId,
      agentId,
      type: 'task.status_changed',
      summary: '任务因限流暂停',
      payload: { status: 'paused_quota' },
    });

    const pausedNode = this.deps.repos.getNode(nodeId);
    if (pausedNode !== undefined) {
      this.onQuotaPaused?.(taskId, pausedNode, bubble);
    }
  }

  private restoreEngineIfRateLimited(engineId: string): void {
    const engine = this.deps.repos.getEngine(engineId);
    if (engine !== undefined && engine.status === 'rate_limited') {
      this.deps.repos.updateEngineProbe(engineId, 'available');
    }
  }

  private finishFailed(taskId: string, nodeId: string, agentId: string, message: string): void {
    const endedAt = Date.now();
    this.deps.repos.updateNode(nodeId, { status: 'failed', endedAt });
    this.deps.repos.updateTask(taskId, { status: 'failed', updatedAt: endedAt });

    this.deps.eventBus.publish({
      taskId,
      nodeId,
      agentId,
      type: 'node.failed',
      summary: '规划失败',
      payload: { errorMessage: message },
    });
    this.deps.eventBus.publish({
      taskId,
      nodeId,
      agentId,
      type: 'task.status_changed',
      summary: '任务失败',
      payload: { status: 'failed' },
    });
  }
}
