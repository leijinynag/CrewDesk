import { randomUUID } from 'node:crypto';

import type {
  EngineProfile,
  QuotaReasonCategory,
  SendMessageRequest,
  Task,
  TaskNode,
} from '@crewdesk/shared';

import type { AgentAdapter, NormalizedEventDraft } from '../adapters/base.js';
import type { ProcessManager } from '../adapters/processManager.js';
import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import type { DiffWatcherManager } from '../git/diffWatcher.js';
import { getCrewDeskPiSessionDir, resolveTurnContext } from './taskContext.js';

/** 任务不存在 -> HTTP 404。 */
export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`任务 ${taskId} 不存在`);
    this.name = 'TaskNotFoundError';
  }
}

/** 任务正在运行 -> HTTP 409。 */
export class TaskBusyError extends Error {
  constructor(taskId: string) {
    super(`任务 ${taskId} 正在运行，请先停止或等待完成`);
    this.name = 'TaskBusyError';
  }
}

/** 引擎不存在 -> HTTP 400。 */
export class EngineNotFoundError extends Error {
  constructor(engineId: string) {
    super(`引擎 ${engineId} 不存在`);
    this.name = 'EngineNotFoundError';
  }
}

/** 适配器不可用 -> HTTP 400。 */
export class AdapterNotAvailableError extends Error {
  constructor(adapterType: string) {
    super(`引擎适配器不可用: ${adapterType}`);
    this.name = 'AdapterNotAvailableError';
  }
}

interface ActiveRun {
  nodeId: string;
  controller: AbortController;
}

interface SingleRunnerDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  processManager: ProcessManager;
  diffWatcher: DiffWatcherManager;
}

interface RunFinalizeInput {
  result: AgentRunResultLike;
  quotaEventEmitted: boolean;
  engineId: string;
}

/** 与适配器运行结果结构一致的最小视图，避免跨层耦合。 */
interface AgentRunResultLike {
  finalText: string;
  sessionId?: string;
  exitCode: number;
  aborted: boolean;
  quotaExceeded: boolean;
  errorMessage?: string;
  quotaCategory?: QuotaReasonCategory;
  quotaReason?: string;
}

/**
 * 单 Agent 直连编排器。
 *
 * 为什么单 Agent 完成后要把任务状态回写到 `idle` 而不是 `completed`：
 * - 单 Agent 模式天然支持多轮对话：用户第一轮让 Agent 改 A，第二轮继续让它改 B；
 * - 每一轮结束后任务应回到“可继续对话”的 idle 态，只有用户显式停止 / 出错 / 限流才进入终止态。
 *
 * 为什么跨轮必须复用 `sessionId`：
 * - Codex / Claude / Pi 等 CLI 都以 session 为续接上下文的最小单元；
 * - 第二轮如果不传上一轮写回的 `sessionId`，Agent 会丢失前一轮文件改动与对话记忆，
 *   多轮协作退化成“每次都从零开始”。因此发送前要取最近一次 single 节点的 sessionId。
 */
export class SingleAgentRunner {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private onQuotaPaused: ((taskId: string, node: TaskNode, reason: string) => void) | undefined;

  constructor(private readonly deps: SingleRunnerDeps) {}

  /** 由 HandoffService 注入：单 Agent 限流暂停后触发自动备选链调度。 */
  setOnQuotaPaused(handler: (taskId: string, node: TaskNode, reason: string) => void): void {
    this.onQuotaPaused = handler;
  }

  async sendMessage(
    taskId: string,
    req: SendMessageRequest,
  ): Promise<{ task: Task; node: TaskNode }> {
    const { repos, eventBus, registry, diffWatcher } = this.deps;

    const task = repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);

    if (this.activeRuns.has(taskId)) throw new TaskBusyError(taskId);

    const engineId = req.engineId ?? task.defaultEngineId;
    const engine = repos.getEngine(engineId);
    if (engine === undefined) throw new EngineNotFoundError(engineId);

    const adapter = registry.get(engine.adapterType);
    if (adapter === undefined) throw new AdapterNotAvailableError(engine.adapterType);

    const prevNodes = repos.listNodes(taskId);
    const round = prevNodes.length + 1;
    const now = Date.now();
    const node: TaskNode = {
      id: randomUUID(),
      taskId,
      role: 'single',
      title: engine.displayName,
      engineId: engine.id,
      model: req.model ?? task.defaultModel ?? engine.defaultModel,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'working',
      dependsOn: [],
      brief: '',
      round,
      bubble: '正在处理指令...',
      startedAt: now,
      endedAt: null,
    };

    repos.createNode(node);

    eventBus.publish({
      taskId,
      nodeId: node.id,
      agentId: engine.id,
      type: 'user.message',
      summary: req.content.slice(0, 120),
      payload: { content: req.content },
    });

    repos.updateTask(taskId, { status: 'running', updatedAt: Date.now() });
    const updatedTask = repos.getTask(taskId);
    if (updatedTask === undefined) throw new TaskNotFoundError(taskId);

    diffWatcher.watchTask(updatedTask);

    const controller = new AbortController();
    this.activeRuns.set(taskId, { nodeId: node.id, controller });

    // 后台执行，HTTP 立即返回 202，不阻塞用户后续操作。
    void this.runNodeInBackground(updatedTask, node, engine, adapter, req, controller);

    return { task: updatedTask, node };
  }

  /**
   * 同 Worktree 无缝接管：用新引擎新建 single 节点并继续执行 Handoff 提示词。
   *
   * 不变量：绝不复用前任引擎的 sessionId（跨引擎会话格式不互通），
   * 上下文完全由 `HandoffBundle.snapshotMarkdown` 承载。
   */
  async resumeFromHandoff(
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
    if (this.activeRuns.has(taskId)) throw new TaskBusyError(taskId);

    const engine = repos.getEngine(options.toEngineId);
    if (engine === undefined) throw new EngineNotFoundError(options.toEngineId);
    const adapter = registry.get(engine.adapterType);
    if (adapter === undefined) throw new AdapterNotAvailableError(engine.adapterType);

    const worktreePath = options.fromNode.worktreePath ?? task.worktreePath ?? task.targetDir;
    const now = Date.now();
    const model = options.toModel !== undefined ? options.toModel : task.defaultModel ?? engine.defaultModel;
    const node: TaskNode = {
      id: randomUUID(),
      taskId,
      role: 'single',
      title: engine.displayName,
      engineId: engine.id,
      model,
      sessionId: null,
      worktreePath,
      status: 'working',
      dependsOn: [],
      brief: options.prompt.slice(0, 200),
      round: repos.listNodes(taskId).length + 1,
      bubble: '正在接管并继续处理...',
      startedAt: now,
      endedAt: null,
    };

    repos.createNode(node);
    repos.updateTask(taskId, {
      defaultEngineId: engine.id,
      ...(options.toModel === undefined ? {} : { defaultModel: options.toModel }),
      status: 'running',
      updatedAt: now,
    });

    const updatedTask = repos.getTask(taskId);
    if (updatedTask === undefined) throw new TaskNotFoundError(taskId);

    diffWatcher.watchTask(updatedTask);

    const controller = new AbortController();
    this.activeRuns.set(taskId, { nodeId: node.id, controller });

    void this.runHandoffInBackground(updatedTask, node, engine, adapter, options.prompt, model, controller);
    return { task: updatedTask, node };
  }

  /** 若任务活跃则中止其子进程，返回是否真的执行了中止。 */
  async stopTask(taskId: string): Promise<boolean> {
    const active = this.activeRuns.get(taskId);
    if (active === undefined) return false;

    active.controller.abort();
    await this.deps.processManager.abortTask(taskId);
    return true;
  }

  /** 中止所有活跃任务（退出清理钩子使用）。 */
  async stopAll(): Promise<void> {
    for (const active of this.activeRuns.values()) {
      active.controller.abort();
    }
    await this.deps.processManager.killAll();
  }

  private async runNodeInBackground(
    task: Task,
    node: TaskNode,
    engine: EngineProfile,
    adapter: AgentAdapter,
    req: SendMessageRequest,
    controller: AbortController,
  ): Promise<void> {
    const { eventBus, repos, diffWatcher } = this.deps;

    let quotaEventEmitted = false;

    const onEvent = (event: NormalizedEventDraft): void => {
      eventBus.publish(event);

      // 关键事件同步推进节点气泡，前端无需拉全量即可看到实时状态。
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
      summary: '开始处理指令',
    });

    let result: AgentRunResultLike;
    try {
      const turnContext = await resolveTurnContext({
        repos,
        task,
        role: 'single',
        engineId: engine.id,
        userPrompt: req.content,
        currentNodeId: node.id,
      });

      result = await adapter.run({
        taskId: task.id,
        nodeId: node.id,
        agentId: engine.id,
        cwd: task.worktreePath ?? task.targetDir,
        prompt: turnContext.prompt,
        binaryPath: engine.binaryPath,
        model: req.model ?? task.defaultModel ?? engine.defaultModel,
        sessionId: turnContext.inheritedSessionId,
        sessionDir: engine.adapterType === 'pi' ? getCrewDeskPiSessionDir() : undefined,
        ephemeralSession: false,
        extraArgs: engine.extraArgs,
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
    } finally {
      // 无论成功 / 失败 / 取消，都保证活跃表被清理，并触发一次最终 diff 刷新。
      this.activeRuns.delete(task.id);
      try {
        await diffWatcher.refreshNow(task);
      } catch (error) {
        console.error(`[singleRunner] 任务 ${task.id} 最终 diff 刷新失败:`, error);
      }
    }

    await this.finalizeRun(task, node, { result, quotaEventEmitted, engineId: engine.id });
  }

  private async runHandoffInBackground(
    task: Task,
    node: TaskNode,
    engine: EngineProfile,
    adapter: AgentAdapter,
    prompt: string,
    model: string | null,
    controller: AbortController,
  ): Promise<void> {
    const { eventBus, repos, diffWatcher } = this.deps;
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

    let result: AgentRunResultLike;
    try {
      result = await adapter.run({
        taskId: task.id,
        nodeId: node.id,
        agentId: engine.id,
        cwd: node.worktreePath ?? task.worktreePath ?? task.targetDir,
        prompt,
        binaryPath: engine.binaryPath,
        model: model ?? undefined,
        sessionId: undefined,
        sessionDir: engine.adapterType === 'pi' ? getCrewDeskPiSessionDir() : undefined,
        ephemeralSession: false,
        extraArgs: engine.extraArgs,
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
    } finally {
      this.activeRuns.delete(task.id);
      try {
        await diffWatcher.refreshNow(task);
      } catch (error) {
        console.error(`[singleRunner] 任务 ${task.id} 接管后 diff 刷新失败:`, error);
      }
    }

    await this.finalizeRun(task, node, { result, quotaEventEmitted, engineId: engine.id });
  }

  private async finalizeRun(
    task: Task,
    node: TaskNode,
    input: RunFinalizeInput,
  ): Promise<void> {
    const { repos, eventBus } = this.deps;
    const { result, quotaEventEmitted, engineId } = input;
    const endedAt = Date.now();

    if (result.aborted) {
      repos.updateNode(node.id, { status: 'stopped', endedAt });
      repos.updateTask(task.id, { status: 'stopped', updatedAt: endedAt });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: engineId,
        type: 'node.stopped',
        summary: '任务已停止',
      });
      return;
    }

    if (result.quotaExceeded) {
      const bubble = result.quotaReason ?? '检测到限流，需要切换引擎或稍后重试';
      repos.updateNode(node.id, { status: 'paused_quota', endedAt, bubble });
      repos.updateTask(task.id, { status: 'paused_quota', updatedAt: endedAt });

      // 适配器解析层若已经发出 quota_exceeded，这里不重复推送，保证事件流唯一。
      if (!quotaEventEmitted) {
        eventBus.publish({
          taskId: task.id,
          nodeId: node.id,
          agentId: engineId,
          type: 'node.quota_exceeded',
          summary: bubble,
          payload: {
            category: result.quotaCategory,
            reason: result.quotaReason,
            message: result.errorMessage,
          },
        });
      }

      // 限流命中后把引擎健康状态标记为 rate_limited，待下次成功执行时自动恢复 available。
      if (result.quotaCategory === 'rate_limit' && repos.getEngine(engineId) !== undefined) {
        repos.updateEngineProbe(engineId, 'rate_limited');
      }

      // 落库完成后才通知 HandoffService，保证自动切换读取到最新的 paused_quota 节点。
      const pausedNode = repos.getNode(node.id) ?? node;
      this.onQuotaPaused?.(task.id, pausedNode, bubble);
      return;
    }

    if (result.exitCode === 0) {
      // 成功执行后自动把曾被限流的引擎恢复为 available，避免用户永远卡在 rate_limited。
      const engine = repos.getEngine(engineId);
      if (engine !== undefined && engine.status === 'rate_limited') {
        repos.updateEngineProbe(engineId, 'available');
      }

      repos.updateNode(node.id, { status: 'done', sessionId: result.sessionId ?? null, endedAt });
      // 单 Agent 完成后回到 idle，支持用户继续发下一轮消息（见类注释）。
      repos.updateTask(task.id, { status: 'idle', updatedAt: endedAt });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: engineId,
        type: 'node.completed',
        summary: '处理完成',
        payload: { finalText: result.finalText, sessionId: result.sessionId },
      });
      return;
    }

    repos.updateNode(node.id, { status: 'failed', endedAt });
    repos.updateTask(task.id, { status: 'failed', updatedAt: endedAt });
    eventBus.publish({
      taskId: task.id,
      nodeId: node.id,
      agentId: engineId,
      type: 'node.failed',
      summary: '执行失败',
      payload: { errorMessage: result.errorMessage ?? `进程退出码 ${result.exitCode}` },
    });
  }
}
