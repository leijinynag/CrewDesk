import { randomUUID } from 'node:crypto';

import type {
  ApprovePlanRequest,
  BossPlan,
  EngineProfile,
  MultiAgentConfig,
  ReviewResult,
  Task,
  TaskNode,
  TaskStatus,
} from '@crewdesk/shared';

import type { AgentAdapter, AgentRunResult, NormalizedEventDraft } from '../adapters/base.js';
import type { ProcessManager } from '../adapters/processManager.js';
import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import { computeDiffSnapshot, type DiffWatcherManager } from '../git/diffWatcher.js';
import { BossPlanner } from './bossPlanner.js';
import { DagScheduler, resolveWorkerEngine, type WorkerExecutionSummary } from './dagScheduler.js';
import { PlanManager } from './planManager.js';
import { parseAndValidateBossPlan, PlanValidationError } from './planParser.js';
import { buildFixWorkerPrompt, parseReviewResult, ReviewRunner } from './reviewer.js';
import { getCrewDeskPiSessionDir } from './taskContext.js';
import { runVerifyGateForTask } from './verifyGate.js';
import {
  AdapterNotAvailableError,
  EngineNotFoundError,
  TaskBusyError,
  TaskNotFoundError,
} from './singleRunner.js';

export interface MultiAgentOrchestratorDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  processManager: ProcessManager;
  diffWatcher: DiffWatcherManager;
  bossPlanner?: BossPlanner;
  dagScheduler?: DagScheduler;
  reviewRunner?: ReviewRunner;
  planManager?: PlanManager;
}

/**
 * 统一多 Agent 编排器。
 *
 * 职责：串联 Boss 规划 -> Plan 审批门禁 -> DAG 并行编码与三方合并 -> Reviewer 独立审阅
 * 与最多 `maxReviewRounds` 轮定向自动返工，并支持任务级全并发停止。
 */
export class MultiAgentOrchestrator {
  private readonly activeTasks = new Map<string, AbortController>();
  private onQuotaPaused: ((taskId: string, node: TaskNode, reason: string) => void) | undefined;
  private onTaskCompleted: ((taskId: string) => void) | undefined;

  readonly bossPlanner: BossPlanner;
  readonly dagScheduler: DagScheduler;
  readonly reviewRunner: ReviewRunner;
  readonly planManager: PlanManager;

  constructor(private readonly deps: MultiAgentOrchestratorDeps) {
    const { repos, eventBus, registry, processManager, diffWatcher } = deps;
    this.planManager = deps.planManager ?? new PlanManager({ repos });

    // 是否由本编排器自行创建 BossPlanner。
    // 为什么需要这个判断：若外部测试显式注入了自定义 bossPlanner 并自己设置
    // onPlanApproved，我们绝不能覆盖其回调；只有默认创建路径才由本编排器接管闭环。
    const ownsBossPlanner = deps.bossPlanner === undefined;

    this.bossPlanner =
      deps.bossPlanner ??
      new BossPlanner({ repos, eventBus, registry, processManager, planManager: this.planManager });
    this.dagScheduler =
      deps.dagScheduler ??
      new DagScheduler({ repos, eventBus, registry, processManager, diffWatcher });
    this.reviewRunner =
      deps.reviewRunner ?? new ReviewRunner({ repos, eventBus, registry, processManager });

    if (ownsBossPlanner) {
      this.bossPlanner.setOnPlanApproved((taskId) => {
        void this.executeAfterApproval(taskId);
      });
    }
  }

  /** 由 HandoffService 注入：把限流回调同时透传给 Boss / DAG / Reviewer 三个子编排器。 */
  setOnQuotaPaused(handler: (taskId: string, node: TaskNode, reason: string) => void): void {
    this.onQuotaPaused = handler;
    this.bossPlanner.setOnQuotaPaused(handler);
    this.dagScheduler.setOnQuotaPaused(handler);
    this.reviewRunner.setOnQuotaPaused(handler);
  }

  /** 注册任务验收完成回调（如触发离线 HTML 报告生成）。 */
  setOnTaskCompleted(handler: (taskId: string) => void): void {
    this.onTaskCompleted = handler;
  }

  /** 综合判断任务是否仍处于任一编排阶段（Boss / DAG / Review 返工）。 */
  isRunning(taskId: string): boolean {
    return (
      this.bossPlanner.isRunning(taskId) ||
      this.dagScheduler.isRunning(taskId) ||
      this.activeTasks.has(taskId)
    );
  }

  /** 启动 Boss 规划；若任务仍活跃则拒绝，避免状态机并发穿插。 */
  async startPlanning(
    taskId: string,
    options: { goal: string; revisionFeedback?: string; forceOrchestrate?: boolean },
  ): Promise<{ task: Task; node: TaskNode }> {
    if (this.isRunning(taskId)) throw new TaskBusyError(taskId);
    return this.bossPlanner.startPlanning(taskId, options);
  }

  /** 审批 Plan：委托 BossPlanner，批准后由 onPlanApproved 钩子进入 DAG 阶段。 */
  approvePlan(taskId: string, req: ApprovePlanRequest): Promise<{ task: Task; node?: TaskNode }> {
    return this.bossPlanner.approvePlan(taskId, req);
  }

  /**
   * 同 Worktree 无缝接管：为 Boss / Worker / Reviewer 节点创建接替节点并后台续跑。
   *
   * 不变量：接替节点继承 `role` / `dependsOn` / `round` / `worktreePath`，
   * 绝不复用前任 `sessionId`，全部上下文由 Handoff 快照 Markdown 承载。
   */
  async resumeNodeFromHandoff(
    taskId: string,
    options: {
      fromNode: TaskNode;
      toEngineId: string;
      toModel?: string | null;
      prompt: string;
      handoffId: string;
    },
  ): Promise<{ task: Task; node: TaskNode }> {
    const { repos, registry, diffWatcher } = this.deps;

    const task = repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);
    if (this.isRunning(taskId)) throw new TaskBusyError(taskId);

    const engine = repos.getEngine(options.toEngineId);
    if (engine === undefined) throw new EngineNotFoundError(options.toEngineId);
    const adapter = registry.get(engine.adapterType);
    if (adapter === undefined) throw new AdapterNotAvailableError(engine.adapterType);

    const worktreePath = options.fromNode.worktreePath ?? task.worktreePath ?? task.targetDir;
    const now = Date.now();
    const model =
      options.toModel !== undefined
        ? options.toModel
        : options.fromNode.model ?? engine.defaultModel;
    const node: TaskNode = {
      id: randomUUID(),
      taskId,
      role: options.fromNode.role,
      title: engine.displayName,
      engineId: engine.id,
      model,
      sessionId: null,
      worktreePath,
      status: 'working',
      dependsOn: options.fromNode.dependsOn,
      brief: options.fromNode.brief,
      round: options.fromNode.round,
      bubble: '正在接管并继续处理...',
      startedAt: now,
      endedAt: null,
    };
    repos.createNode(node);
    repos.updateTask(taskId, { status: 'running', updatedAt: now });

    const updatedTask = repos.getTask(taskId);
    if (updatedTask === undefined) throw new TaskNotFoundError(taskId);
    diffWatcher.watchTask(updatedTask);

    const controller = new AbortController();
    this.activeTasks.set(taskId, controller);

    void this.runHandoffNodeInBackground(updatedTask, node, engine, adapter, options, model, controller);
    return { task: updatedTask, node };
  }

  /**
   * 批准后执行完整闭环（DAG 编码合并 -> Reviewer 审阅 -> 定向返工）。
   *
   * 并发防重入保护：
   * - `activeTasks` 在入口处检查并立即登记，保证同一任务多次批准回调只执行一次；
   * - `finally` 中必清理，防止任务永久占据 activeTasks 导致后续无法再次启动。
   */
  async executeAfterApproval(taskId: string): Promise<void> {
    // 幂等并发保护：已进入闭环的任务直接返回，绝不重入。
    if (this.activeTasks.has(taskId)) return;

    const initialTask = this.deps.repos.getTask(taskId);
    if (initialTask === undefined) {
      console.error(`[multiOrchestrator] 任务 ${taskId} 不存在，无法启动执行闭环`);
      return;
    }

    const plan = initialTask.plan;
    const config = initialTask.multiAgentConfig;
    if (plan === null || config === null) {
      console.error(`[multiOrchestrator] 任务 ${taskId} 缺少 Plan 或 MultiAgentConfig，无法启动执行闭环`);
      return;
    }

    this.deps.diffWatcher.watchTask(initialTask);

    const controller = new AbortController();
    this.activeTasks.set(taskId, controller);

    try {
      this.planManager.syncActivePlanStatus(taskId, 'executing');

      // 阶段 1 —— DAG 并行编码与三方合并。
      const dagResult = await this.dagScheduler.executePlan(taskId, plan, config);
      if (dagResult.status !== 'completed') {
        // DAG 调度器已经把 stopped / paused_quota / awaiting_human / failed 落库并发布事件，
        // 这里只需收敛退出，避免继续进入 Review 阶段。
        return;
      }

      if (plan.skipReview) {
        this.planManager.syncActivePlanStatus(taskId, 'completed');
        this.updateTaskStatus(taskId, 'completed', '执行完成（已跳过独立审阅）');
        return;
      }

      const maxRounds = config.maxReviewRounds;

      for (let round = 1; round <= maxRounds; round += 1) {
        if (controller.signal.aborted) {
          this.updateTaskStatus(taskId, 'stopped', '任务已停止');
          return;
        }

        const task = this.deps.repos.getTask(taskId) ?? initialTask;
        const project =
          task.projectId !== undefined && task.projectId !== null
            ? this.deps.repos.getProject(task.projectId)
            : this.deps.repos.getProjectByRootPath(task.targetDir);

        this.updateTaskStatus(taskId, 'reviewing', `执行验证门禁并进入 Reviewer 审阅（第 ${round}/${maxRounds} 轮）`);

        const verifyOutcome = await runVerifyGateForTask(
          { repos: this.deps.repos, eventBus: this.deps.eventBus },
          task,
          project,
          plan,
          controller.signal,
        );
        if (verifyOutcome.aborted || controller.signal.aborted) {
          this.updateTaskStatus(taskId, 'stopped', '任务已停止');
          return;
        }

        const diff = await computeDiffSnapshot(task);
        const reviewOutcome = await this.reviewRunner.runReview(taskId, {
          plan,
          config,
          diff,
          workerSummaries: dagResult.workerSummaries,
          verifyResults: verifyOutcome.results,
          round,
          signal: controller.signal,
        });

        if (reviewOutcome.outcome === 'aborted') {
          this.updateTaskStatus(taskId, 'stopped', '任务已停止');
          return;
        }
        if (reviewOutcome.outcome === 'paused_quota') {
          this.updateTaskStatus(taskId, 'paused_quota', '任务因限流暂停');
          return;
        }
        if (reviewOutcome.outcome === 'failed') {
          this.updateTaskStatus(taskId, 'failed', '任务失败', { errorMessage: reviewOutcome.message });
          return;
        }

        const review = reviewOutcome.result;

        if (review.verdict === 'PASS') {
          this.planManager.syncActivePlanStatus(taskId, 'completed');
          this.deps.repos.updateTask(taskId, { status: 'completed', updatedAt: Date.now() });
          this.publishStatus(taskId, 'completed', 'Reviewer 验收通过', {
            status: 'completed',
            verdict: 'PASS',
            score: review.score,
          });
          return;
        }

        // CHANGES_REQUESTED 分支：必须严格控制循环上限，防止 Review 与返工无限打转。
        if (round >= maxRounds) {
          this.deps.repos.updateTask(taskId, { status: 'awaiting_human', updatedAt: Date.now() });
          this.deps.eventBus.publish({
            taskId,
            nodeId: 'system',
            agentId: 'multi-orchestrator',
            type: 'node.step',
            summary: `已达到最大自动返工轮次 (${maxRounds} 轮)，转为人工介入`,
          });
          this.publishStatus(taskId, 'awaiting_human', '自动返工达到上限，转为人工介入', {
            status: 'awaiting_human',
            reason: 'max_review_rounds_reached',
          });
          return;
        }

        // 还有剩余轮次：回到 running，执行定向返工，下一轮继续 Review。
        this.updateTaskStatus(taskId, 'running', `Reviewer 提出修改意见，开始第 ${round} 轮自动返工`);

        const fixOutcome = await this.runFixWorker(
          taskId,
          task,
          plan,
          config,
          review,
          round + 1,
          controller.signal,
        );
        if (fixOutcome !== 'ok') {
          return;
        }
      }
    } catch (error) {
      // 兜底：任何未预期异常都必须收敛为任务 failed，绝不把 unhandled rejection 打到上层。
      console.error(`[multiOrchestrator] 任务 ${taskId} 执行闭环异常:`, error);
      const message = error instanceof Error ? error.message : String(error);
      this.deps.repos.updateTask(taskId, { status: 'failed', updatedAt: Date.now() });
      this.publishStatus(taskId, 'failed', '任务执行异常', { errorMessage: message });
    } finally {
      this.activeTasks.delete(taskId);
    }
  }

  /**
   * 后台执行多 Agent 接管节点，并据角色收尾到确定状态。
   *
   * 为什么必须把异常 catch 收敛为 failed：
   * - 该方法由 `void` 触发，若未捕获异常会变成 unhandled rejection，打崩 Daemon；
   * - 因此每个分支都显式落库并发布事件，绝不向上抛。
   */
  private async runHandoffNodeInBackground(
    task: Task,
    node: TaskNode,
    engine: EngineProfile,
    adapter: AgentAdapter,
    options: {
      fromNode: TaskNode;
      toEngineId: string;
      toModel?: string | null;
      prompt: string;
      handoffId: string;
    },
    model: string | null,
    controller: AbortController,
  ): Promise<void> {
    const { repos, eventBus, diffWatcher } = this.deps;
    let quotaEventEmitted = false;

    const onEvent = (event: NormalizedEventDraft): void => {
      eventBus.publish(event);
      if (event.type === 'node.step' || event.type === 'node.tool_call' || event.type === 'node.quota_exceeded') {
        repos.updateNode(node.id, { bubble: event.summary });
      }
      if (event.type === 'node.quota_exceeded') {
        quotaEventEmitted = true;
      }
    };

    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: engine.id,
      type: 'node.started',
      summary: '接管并继续执行',
    });

    try {
      const executionMode = node.role === 'worker' ? 'edit' : 'plan';
      let result: AgentRunResult;
      try {
        result = await adapter.run({
          taskId: task.id,
          nodeId: node.id,
          agentId: engine.id,
          cwd: node.worktreePath ?? task.worktreePath ?? task.targetDir,
          prompt: options.prompt,
          binaryPath: engine.binaryPath,
          model: model ?? undefined,
          sessionId: undefined,
          sessionDir: engine.adapterType === 'pi' ? getCrewDeskPiSessionDir() : undefined,
          ephemeralSession: node.role !== 'boss',
          extraArgs: engine.extraArgs,
          executionMode,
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

      const endedAt = Date.now();
      if (result.aborted) {
        repos.updateNode(node.id, { status: 'stopped', endedAt });
        eventBus.publish({
          taskId: task.id,
          nodeId: node.id,
          agentId: engine.id,
          type: 'node.stopped',
          summary: '接管节点已停止',
        });
        this.updateTaskStatus(task.id, 'stopped', '任务已停止');
        return;
      }

      if (result.quotaExceeded) {
        const bubble = result.quotaReason ?? '检测到限流，需要切换引擎或稍后重试';
        repos.updateNode(node.id, { status: 'paused_quota', endedAt, bubble });
        if (!quotaEventEmitted) {
          eventBus.publish({
            taskId: task.id,
            nodeId: node.id,
            agentId: engine.id,
            type: 'node.quota_exceeded',
            summary: bubble,
            payload: {
              category: result.quotaCategory,
              reason: result.quotaReason,
              message: result.errorMessage,
            },
          });
        }
        if (result.quotaCategory === 'rate_limit' && repos.getEngine(engine.id) !== undefined) {
          repos.updateEngineProbe(engine.id, 'rate_limited');
        }
        this.updateTaskStatus(task.id, 'paused_quota', '任务因限流暂停');

        const pausedNode = repos.getNode(node.id) ?? node;
        this.onQuotaPaused?.(task.id, pausedNode, bubble);
        return;
      }

      if (result.exitCode !== 0) {
        const message = result.errorMessage ?? `接管节点进程退出码 ${result.exitCode}`;
        repos.updateNode(node.id, { status: 'failed', endedAt, bubble: '接管执行失败' });
        eventBus.publish({
          taskId: task.id,
          nodeId: node.id,
          agentId: engine.id,
          type: 'node.failed',
          summary: '接管执行失败',
          payload: { errorMessage: message },
        });
        this.updateTaskStatus(task.id, 'failed', '任务失败', { errorMessage: message });
        return;
      }

      this.restoreEngineIfAvailable(engine.id);
      repos.updateNode(node.id, { status: 'done', sessionId: result.sessionId ?? null, endedAt });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: engine.id,
        type: 'node.completed',
        summary: '接管执行完成',
        payload: { finalText: result.finalText, sessionId: result.sessionId },
      });

      await this.finishHandoffByRole(task, node, result.finalText, controller);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      repos.updateNode(node.id, { status: 'failed', endedAt: Date.now(), bubble: '接管执行异常' });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: engine.id,
        type: 'node.failed',
        summary: '接管执行异常',
        payload: { errorMessage: message },
      });
      this.updateTaskStatus(task.id, 'failed', '任务失败', { errorMessage: message });
    } finally {
      this.activeTasks.delete(task.id);
      try {
        await diffWatcher.refreshNow(task);
      } catch (error) {
        console.error(`[multiOrchestrator] 任务 ${task.id} 接管后 diff 刷新失败:`, error);
      }
    }
  }

  /** 根据接管节点角色推进到确定的收尾状态。 */
  private async finishHandoffByRole(
    task: Task,
    node: TaskNode,
    finalText: string,
    controller: AbortController,
  ): Promise<void> {
    const { repos, eventBus } = this.deps;

    if (node.role === 'worker') {
      await this.finishWorkerHandoff(task, node, controller);
      return;
    }

    if (node.role === 'reviewer') {
      this.finishReviewerHandoff(task, node, finalText);
      return;
    }

    if (node.role === 'boss') {
      this.finishBossHandoff(task, node, finalText);
      return;
    }

    // 理论上不会出现其它角色；若出现则收敛为 awaiting_human，避免卡在 running。
    repos.updateTask(task.id, { status: 'awaiting_human', updatedAt: Date.now() });
    this.publishStatus(task.id, 'awaiting_human', '接管节点角色未知，等待人工处理');
  }

  /** Worker 接管成功后刷新 diff 并进入收尾 / Review 闭环。 */
  private async finishWorkerHandoff(
    task: Task,
    node: TaskNode,
    controller: AbortController,
  ): Promise<void> {
    const { repos, diffWatcher } = this.deps;
    await diffWatcher.refreshNow(task);

    const current = repos.getTask(task.id);
    if (current === undefined) return;

    const plan = current.plan;
    const config = current.multiAgentConfig;
    if (plan === null || config === null) {
      repos.updateTask(task.id, { status: 'completed', updatedAt: Date.now() });
      this.publishStatus(task.id, 'completed', 'Worker 接管完成');
      return;
    }

    if (plan.skipReview) {
      repos.updateTask(task.id, { status: 'completed', updatedAt: Date.now() });
      this.publishStatus(task.id, 'completed', 'Worker 接管完成（已跳过独立审阅）');
      return;
    }

    const summaries = this.collectWorkerSummaries(task.id, node.id);
    const diff = await computeDiffSnapshot(current);
    const reviewOutcome = await this.reviewRunner.runReview(task.id, {
      plan,
      config,
      diff,
      workerSummaries: summaries,
      round: 1,
      signal: controller.signal,
    });

    if (reviewOutcome.outcome === 'reviewed') {
      if (reviewOutcome.result.verdict === 'PASS') {
        repos.updateTask(task.id, { status: 'completed', updatedAt: Date.now() });
        this.publishStatus(task.id, 'completed', 'Reviewer 验收通过', {
          status: 'completed',
          verdict: 'PASS',
          score: reviewOutcome.result.score,
        });
        return;
      }

      repos.updateTask(task.id, { status: 'awaiting_human', updatedAt: Date.now() });
      this.publishStatus(task.id, 'awaiting_human', 'Worker 接管后 Reviewer 提出修改意见，转为人工介入');
      return;
    }

    if (reviewOutcome.outcome === 'paused_quota') {
      this.updateTaskStatus(task.id, 'paused_quota', '任务因限流暂停');
      return;
    }
    if (reviewOutcome.outcome === 'failed') {
      this.updateTaskStatus(task.id, 'failed', '任务失败', { errorMessage: reviewOutcome.message });
      return;
    }

    this.updateTaskStatus(task.id, 'stopped', '任务已停止');
  }

  /** Reviewer 接管成功后解析 ReviewResult 并推进至 completed / awaiting_human。 */
  private finishReviewerHandoff(task: Task, node: TaskNode, finalText: string): void {
    const { repos, eventBus } = this.deps;

    try {
      const review = parseReviewResult(finalText);
      repos.updateTask(task.id, { reviewResult: review, updatedAt: Date.now() });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: node.engineId,
        type: 'review.completed',
        summary: `接管审阅结果: ${review.verdict}`,
        payload: { reviewResult: review },
      });

      if (review.verdict === 'PASS') {
        repos.updateTask(task.id, { status: 'completed', updatedAt: Date.now() });
        this.publishStatus(task.id, 'completed', '接管 Reviewer 验收通过', {
          verdict: 'PASS',
          score: review.score,
        });
      } else {
        repos.updateTask(task.id, { status: 'awaiting_human', updatedAt: Date.now() });
        this.publishStatus(task.id, 'awaiting_human', '接管 Reviewer 提出修改意见，等待人工介入');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      repos.updateNode(node.id, { status: 'failed', endedAt: Date.now(), bubble: '接管审阅解析失败' });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: node.engineId,
        type: 'node.failed',
        summary: '接管审阅解析失败',
        payload: { errorMessage: message },
      });
      this.updateTaskStatus(task.id, 'failed', '任务失败', { errorMessage: message });
    }
  }

  /** Boss 接管成功后解析 Plan 并推进至 awaiting_approval / completed。 */
  private finishBossHandoff(task: Task, node: TaskNode, finalText: string): void {
    const { repos, eventBus } = this.deps;

    try {
      const plan = parseAndValidateBossPlan(finalText, { forceOrchestrate: true });

      if (plan.intent === 'direct_reply') {
        repos.updateTask(task.id, { status: 'idle', updatedAt: Date.now() });
        eventBus.publish({
          taskId: task.id,
          nodeId: node.id,
          agentId: node.engineId,
          type: 'node.completed',
          summary: '已直接回复',
          payload: { finalText: plan.directReply ?? plan.goalSummary, directReply: true },
        });
        this.publishStatus(task.id, 'idle', 'Boss 已直接回复，等待继续输入');
        return;
      }

      repos.updateTask(task.id, { plan, updatedAt: Date.now() });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: node.engineId,
        type: 'plan.ready',
        summary: '接管 Boss 已完成规划',
        payload: { plan },
      });

      if (task.autoApprovePlan) {
        repos.updateTask(task.id, { status: 'running', updatedAt: Date.now() });
        eventBus.publish({
          taskId: task.id,
          nodeId: node.id,
          agentId: node.engineId,
          type: 'plan.approved',
          summary: '已自动批准接管 Boss 的执行方案',
          payload: { plan, autoApproved: true },
        });
        this.publishStatus(task.id, 'running', '任务开始执行');
        return;
      }

      repos.updateTask(task.id, { status: 'awaiting_approval', updatedAt: Date.now() });
      this.publishStatus(task.id, 'awaiting_approval', '等待人工审批执行方案');
    } catch (error) {
      if (!(error instanceof PlanValidationError)) throw error;
      const message = error.message;
      repos.updateNode(node.id, { status: 'failed', endedAt: Date.now(), bubble: '接管 Boss 规划解析失败' });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: node.engineId,
        type: 'node.failed',
        summary: '接管 Boss 规划解析失败',
        payload: { errorMessage: message },
      });
      this.updateTaskStatus(task.id, 'failed', '任务失败', { errorMessage: message });
    }
  }

  /** 从已完成的 Worker 节点提取 Reviewer 所需摘要。 */
  private collectWorkerSummaries(taskId: string, excludeNodeId: string): WorkerExecutionSummary[] {
    const workers = this.deps.repos
      .listNodes(taskId)
      .filter((node) => node.role === 'worker' && node.id !== excludeNodeId && node.status === 'done');

    return workers.map((node) => ({
      subtaskId: node.id,
      title: node.title,
      engineId: node.engineId,
      nodeId: node.id,
      finalText: node.bubble,
    }));
  }

  /** 若引擎此前被标记为限流，成功接管后恢复为可用。 */
  private restoreEngineIfAvailable(engineId: string): void {
    const engine = this.deps.repos.getEngine(engineId);
    if (engine !== undefined && engine.status === 'rate_limited') {
      this.deps.repos.updateEngineProbe(engineId, 'available');
    }
  }

  /** 定向返工 Worker；返回 'ok' 表示修复完成可进入下一轮 Review。 */
  private async runFixWorker(
    taskId: string,
    task: Task,
    plan: BossPlan,
    config: MultiAgentConfig,
    review: ReviewResult,
    round: number,
    signal: AbortSignal,
  ): Promise<'ok' | 'aborted' | 'paused_quota' | 'failed'> {
    const { repos, eventBus, registry, diffWatcher } = this.deps;

    const fixEngine = this.resolveFixEngine(task, plan, config, review);
    const adapter = registry.get(fixEngine.adapterType);
    if (adapter === undefined) throw new AdapterNotAvailableError(fixEngine.adapterType);

    const now = Date.now();
    const node: TaskNode = {
      id: randomUUID(),
      taskId,
      role: 'worker',
      title: fixEngine.displayName,
      engineId: fixEngine.id,
      model: fixEngine.defaultModel,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'working',
      dependsOn: [],
      brief: buildFixWorkerPrompt({ task, plan, review, round }),
      round,
      bubble: '根据 Reviewer 意见返工修复中...',
      startedAt: now,
      endedAt: null,
    };
    repos.createNode(node);

    let quotaEventEmitted = false;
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
      taskId,
      nodeId: node.id,
      agentId: fixEngine.id,
      type: 'node.started',
      summary: '开始根据 Reviewer 意见返工修复',
    });

    let result: AgentRunResult;
    try {
      result = await adapter.run({
        taskId,
        nodeId: node.id,
        agentId: fixEngine.id,
        cwd: task.worktreePath ?? task.targetDir,
        prompt: node.brief,
        binaryPath: fixEngine.binaryPath,
        model: fixEngine.defaultModel,
        ephemeralSession: true,
        extraArgs: fixEngine.extraArgs,
        executionMode: 'edit',
        signal,
        onEvent,
      });
    } catch (error) {
      result = {
        finalText: '',
        exitCode: 1,
        aborted: signal.aborted,
        quotaExceeded: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }

    // 返工结束后立即刷新一次真实 diff，供下一轮 Reviewer 看到最新改动。
    try {
      await diffWatcher.refreshNow(task);
    } catch (error) {
      console.error(`[multiOrchestrator] 任务 ${taskId} 返工后 diff 刷新失败:`, error);
    }

    const endedAt = Date.now();

    if (result.aborted) {
      repos.updateNode(node.id, { status: 'stopped', endedAt });
      eventBus.publish({
        taskId,
        nodeId: node.id,
        agentId: fixEngine.id,
        type: 'node.stopped',
        summary: '返工 Worker 已停止',
      });
      this.updateTaskStatus(taskId, 'stopped', '任务已停止');
      return 'aborted';
    }

    if (result.quotaExceeded) {
      const bubble = result.quotaReason ?? '检测到限流，需要切换引擎或稍后重试';
      repos.updateNode(node.id, { status: 'paused_quota', endedAt, bubble });
      if (!quotaEventEmitted) {
        eventBus.publish({
          taskId,
          nodeId: node.id,
          agentId: fixEngine.id,
          type: 'node.quota_exceeded',
          summary: bubble,
          payload: {
            category: result.quotaCategory,
            reason: result.quotaReason,
            message: result.errorMessage,
          },
        });
      }
      if (result.quotaCategory === 'rate_limit' && repos.getEngine(fixEngine.id) !== undefined) {
        repos.updateEngineProbe(fixEngine.id, 'rate_limited');
      }
      this.updateTaskStatus(taskId, 'paused_quota', '任务因限流暂停');

      const pausedNode = repos.getNode(node.id) ?? node;
      this.onQuotaPaused?.(taskId, pausedNode, bubble);
      return 'paused_quota';
    }

    if (result.exitCode !== 0) {
      const message = result.errorMessage ?? `返工 Worker 进程退出码 ${result.exitCode}`;
      repos.updateNode(node.id, { status: 'failed', endedAt, bubble: '返工失败' });
      eventBus.publish({
        taskId,
        nodeId: node.id,
        agentId: fixEngine.id,
        type: 'node.failed',
        summary: '返工 Worker 执行失败',
        payload: { errorMessage: message },
      });
      this.updateTaskStatus(taskId, 'failed', '任务失败', { errorMessage: message });
      return 'failed';
    }

    const engineProfile = repos.getEngine(fixEngine.id);
    if (engineProfile !== undefined && engineProfile.status === 'rate_limited') {
      repos.updateEngineProbe(fixEngine.id, 'available');
    }

    repos.updateNode(node.id, {
      status: 'done',
      sessionId: result.sessionId ?? null,
      endedAt,
      bubble: '返工修复完成',
    });
    eventBus.publish({
      taskId,
      nodeId: node.id,
      agentId: fixEngine.id,
      type: 'node.completed',
      summary: '返工 Worker 执行完成',
      payload: { finalText: result.finalText, sessionId: result.sessionId },
    });
    return 'ok';
  }

  /**
   * 选择定向返工引擎。
   *
   * 优先级：
   * 1. 用 Reviewer 第一条 issue 的 path 命中 plan.subtasks 的 expectedFiles，复用该子任务的
   *    resolveWorkerEngine 结果（保留 Boss / 人工审批时的引擎指派）；
   * 2. 未命中则回退到 `config.workerEngineIds[0]`。
   */
  private resolveFixEngine(
    task: Task,
    plan: BossPlan,
    config: MultiAgentConfig,
    review: ReviewResult,
  ): EngineProfile {
    const firstIssuePath = review.issues[0]?.path;
    const matchedSubtask =
      firstIssuePath === undefined
        ? undefined
        : plan.subtasks.find((subtask) => subtask.expectedFiles.includes(firstIssuePath));

    if (matchedSubtask !== undefined) {
      return resolveWorkerEngine(matchedSubtask, config, this.deps.repos, task, 0);
    }

    const fallbackId = config.workerEngineIds[0];
    if (fallbackId === undefined) throw new EngineNotFoundError('workerEngineIds 为空');
    const fallback = this.deps.repos.getEngine(fallbackId);
    if (fallback === undefined) throw new EngineNotFoundError(fallbackId);
    return fallback;
  }

  /**
   * 停止指定任务的所有活跃执行。
   *
   * 为什么必须同时触发多个控制器：一个多 Agent 任务可能同时存在 Boss、DAG Worker 与
   * Review/返工阶段的 AbortController，只停一个会留下仍在写文件的子进程。
   */
  async stopTask(taskId: string): Promise<boolean> {
    const taskController = this.activeTasks.get(taskId);
    if (taskController !== undefined) {
      taskController.abort();
    }

    const [bossStopped, dagStopped] = await Promise.all([
      this.bossPlanner.stopTask(taskId),
      this.dagScheduler.stopTask(taskId),
    ]);
    await this.deps.processManager.abortTask(taskId);

    return taskController !== undefined || bossStopped || dagStopped;
  }

  /** 中止全部活跃多 Agent 任务（退出清理钩子使用）。 */
  async stopAll(): Promise<void> {
    for (const controller of this.activeTasks.values()) {
      controller.abort();
    }
    await this.bossPlanner.stopAll();
    await this.dagScheduler.stopAll();
    await this.deps.processManager.killAll();
  }

  private updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    summary: string,
    payload?: Record<string, unknown>,
  ): void {
    this.deps.repos.updateTask(taskId, { status, updatedAt: Date.now() });
    this.publishStatus(taskId, status, summary, payload);
  }

  private publishStatus(
    taskId: string,
    status: TaskStatus,
    summary: string,
    payload?: Record<string, unknown>,
  ): void {
    this.deps.eventBus.publish({
      taskId,
      nodeId: 'system',
      agentId: 'multi-orchestrator',
      type: 'task.status_changed',
      summary,
      payload: payload ?? { status },
    });
    if (status === 'completed') {
      this.onTaskCompleted?.(taskId);
    }
  }
}
