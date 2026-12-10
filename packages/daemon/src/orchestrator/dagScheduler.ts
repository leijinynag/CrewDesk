import { randomUUID } from 'node:crypto';

import type {
  BossPlan,
  BossPlanSubtask,
  EngineProfile,
  MultiAgentConfig,
  Project,
  Task,
  TaskNode,
  TaskPlan,
  TaskStatus,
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
import type { DiffWatcherManager } from '../git/diffWatcher.js';
import { resolveRepoTarget, shouldIsolateWaveWorkers } from '../git/repoConcurrency.js';
import {
  captureSubWorktreeDelta,
  cleanupSubWorktree,
  createWorkerSubWorktree,
  findFilesWithConflictMarkers,
  mergeWorkerDeltasIntoTask,
  type SubWorktreeHandle,
  type WorkerDelta,
} from '../git/subWorktreeManager.js';
import { extractSectionFromMarkdown, type PlanManager } from './planManager.js';
import { PlanValidationError } from './planParser.js';
import { AdapterNotAvailableError, EngineNotFoundError, TaskNotFoundError } from './singleRunner.js';
import { collectChangedFilesStat } from './verifyGate.js';

/**
 * DAG 拓扑波次调度器。
 *
 * 为什么按 Kahn 分层而不是直接一次性并发：
 * - `dependsOn` 表达的依赖必须先生成前置 Wave 的产出，后续 Wave 才能基于最新代码继续工作；
 * - 同层子任务之间零依赖，可以安全并发；层间串行保证依赖顺序。
 */

export interface WorkerExecutionSummary {
  subtaskId: string;
  title: string;
  engineId: string;
  nodeId: string;
  finalText: string;
  repoAlias?: string;
  changedFilesStat?: string[];
}

export interface DagExecutionResult {
  status: 'completed' | 'paused_quota' | 'awaiting_human' | 'failed' | 'stopped';
  workerSummaries: WorkerExecutionSummary[];
  conflictedFiles?: string[];
  errorMessage?: string;
}

export interface DagSchedulerDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  processManager: ProcessManager;
  diffWatcher: DiffWatcherManager;
  planManager?: PlanManager;
  maxConcurrency?: number;
}

const DEFAULT_MAX_CONCURRENCY = 3;

interface WorkerWaveResult {
  subtask: BossPlanSubtask;
  mergeTargetDir: string;
  summary: WorkerExecutionSummary | null;
  delta: WorkerDelta | null;
  aborted: boolean;
  quotaExceeded: boolean;
  failed: boolean;
  errorMessage?: string;
}

interface ConflictResolutionResult {
  ok: boolean;
  remaining: string[];
  aborted: boolean;
}

/**
 * 按 Kahn 拓扑排序把子任务划分为顺序波次。
 *
 * 不变量：
 * - 每个波次内的子任务之间不存在依赖，可安全并发；
 * - 波次顺序保持确定性：同层子任务按原始输入顺序排列；
 * - 若依赖关系存在环，无法排完所有子任务，抛出 PlanValidationError。
 */
export function computeDagLayers(subtasks: BossPlanSubtask[]): BossPlanSubtask[][] {
  if (subtasks.length === 0) return [];

  const byId = new Map(subtasks.map((subtask) => [subtask.id, subtask]));
  const inputOrder = new Map(subtasks.map((subtask, index) => [subtask.id, index]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const subtask of subtasks) {
    indegree.set(subtask.id, subtask.dependsOn.length);
    for (const dependencyId of subtask.dependsOn) {
      if (!byId.has(dependencyId)) {
        throw new PlanValidationError(`子任务 ${subtask.id} 引用了不存在的依赖 ${dependencyId}`);
      }
      const list = dependents.get(dependencyId) ?? [];
      list.push(subtask.id);
      dependents.set(dependencyId, list);
    }
  }

  let wave = subtasks
    .filter((subtask) => subtask.dependsOn.length === 0)
    .sort((a, b) => (inputOrder.get(a.id) ?? 0) - (inputOrder.get(b.id) ?? 0));

  const layers: BossPlanSubtask[][] = [];
  let processedCount = 0;

  while (wave.length > 0) {
    layers.push(wave);
    processedCount += wave.length;

    const nextIds: string[] = [];
    for (const subtask of wave) {
      for (const dependentId of dependents.get(subtask.id) ?? []) {
        const nextIndegree = (indegree.get(dependentId) ?? 0) - 1;
        indegree.set(dependentId, nextIndegree);
        if (nextIndegree === 0) {
          nextIds.push(dependentId);
        }
      }
    }

    wave = nextIds
      .sort((a, b) => (inputOrder.get(a) ?? 0) - (inputOrder.get(b) ?? 0))
      .map((id) => byId.get(id)!);
  }

  if (processedCount !== subtasks.length) {
    const remaining = subtasks
      .filter((subtask) => (indegree.get(subtask.id) ?? 0) > 0)
      .map((subtask) => subtask.id);
    throw new PlanValidationError(`检测到依赖环: ${remaining.join(' -> ')}`);
  }

  return layers;
}

/**
 * 为单个 Worker 解析执行引擎。
 *
 * 解析顺序：
 * 1. `subtask.assignedRole` 若命中真实引擎 ID，则优先使用（Boss 的显式指派）；
 * 2. 否则从 `workerEngineIds` 按 index 轮询选取；
 * 3. 仍不可用则回退任务默认引擎。
 */
export function resolveWorkerEngine(
  subtask: BossPlanSubtask,
  config: MultiAgentConfig,
  repos: CrewRepositories,
  task: Task,
  index: number,
): EngineProfile {
  const assigned = repos.getEngine(subtask.assignedRole);
  if (assigned !== undefined) return assigned;

  const roundRobinId = config.workerEngineIds[index % config.workerEngineIds.length];
  const roundRobin = roundRobinId === undefined ? undefined : repos.getEngine(roundRobinId);
  if (roundRobin !== undefined) return roundRobin;

  const fallback = repos.getEngine(task.defaultEngineId);
  if (fallback !== undefined) return fallback;

  throw new EngineNotFoundError(task.defaultEngineId);
}

function buildWorkerPrompt(
  subtask: BossPlanSubtask,
  task: Task,
  context?: {
    plan?: BossPlan;
    planRecord?: TaskPlan;
    siblingSubtasks?: readonly BossPlanSubtask[];
    priorSummaries?: readonly WorkerExecutionSummary[];
    repoAlias?: string;
    targetRepoCwd?: string;
  },
): string {
  const planSectionBody =
    context?.planRecord !== undefined
      ? extractSectionFromMarkdown(
          context.planRecord.markdownContent,
          subtask.planSection,
          subtask.id,
        )
      : null;

  const lines: string[] = [
    '你是一名多 Agent 开发团队的 Worker，负责完成一个开发切片。',
    '',
    `子任务 ID: ${subtask.id}`,
    `子任务标题: ${subtask.title}`,
    `目标仓库别名: ${context?.repoAlias ?? subtask.repoAlias ?? 'primary'}`,
    `工作说明: ${subtask.brief}`,
    `预期产出文件: ${subtask.expectedFiles.length > 0 ? subtask.expectedFiles.join(', ') : '（未指定）'}`,
    `验证命令: ${subtask.verifyCommands.length > 0 ? subtask.verifyCommands.join(' && ') : '（未指定）'}`,
  ];

  if (context?.plan !== undefined) {
    lines.push('', '【全局目标与架构契约】', `总目标：${context.plan.goalSummary}`);
    if (context.plan.architectureNotes.trim().length > 0) {
      lines.push(`架构要点：${context.plan.architectureNotes.trim()}`);
    }
  }

  if (context?.planRecord !== undefined) {
    lines.push(
      `完整设计文档（需要上下文时可直接读取）: ${context.planRecord.markdownPath}`,
    );
    if (planSectionBody !== null) {
      lines.push('', '【本切片详细设计章节（来自 PLAN.md）】', planSectionBody);
    }
  }

  const siblings = (context?.siblingSubtasks ?? []).filter((item) => item.id !== subtask.id);
  if (siblings.length > 0) {
    lines.push('', '【同波次其他并发队友与文件边界（严禁修改队友负责的文件）】');
    for (const sib of siblings) {
      lines.push(
        `- ${sib.id} (${sib.title}): [${sib.expectedFiles.join(', ') || '未指定'}]`,
      );
    }
  }

  const prior = context?.priorSummaries ?? [];
  if (prior.length > 0) {
    lines.push('', '【前置波次上游产出摘要（当前工作区已合入以下改动）】');
    for (const prev of prior) {
      const filesText =
        prev.changedFilesStat !== undefined && prev.changedFilesStat.length > 0
          ? `；变更文件: ${prev.changedFilesStat.join(', ')}`
          : '';
      const snippet = prev.finalText.trim().slice(0, 260) || '已完成';
      lines.push(`- ${prev.subtaskId} (${prev.title} / ${prev.engineId}): ${snippet}${filesText}`);
    }
  }

  lines.push(
    '',
    `工作目录: ${context?.targetRepoCwd ?? task.targetDir}`,
    '请直接在当前工作目录中修改或新增文件。',
    '严格禁止执行 git commit 或 git push；所有改动只保留在工作区中。',
  );
  return lines.join('\n');
}

/** 受控并发池：保证每波次同时运行的 Worker 数量不超过 maxConcurrency。 */
async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  workerFn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const safeLimit = Math.max(1, limit);
  const results: R[] = new Array<R>(items.length);
  let cursor = 0;

  const runner = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await workerFn(items[idx]!, idx);
    }
  };

  const poolSize = Math.min(safeLimit, items.length);
  await Promise.all(Array.from({ length: poolSize }, () => runner()));
  return results;
}

function buildConflictResolutionPrompt(conflictedFiles: string[]): string {
  const lines = [
    '你是多 Agent 开发团队的 Boss，负责消解并行 Worker 合并产生的冲突。',
    '',
    '以下文件当前包含标准三方冲突标记（<<<<<<< / ======= / >>>>>>>）：',
    ...conflictedFiles.map((file) => `- ${file}`),
    '',
    '请逐个读取这些文件，消解其中的冲突标记，保留正确、一致的实现。',
    '完成后必须确保文件中不再残留任何以 <<<<<<<、=======、>>>>>>> 开头的标记行。',
    '严格禁止执行 git commit 或 git push；只修改工作区文件。',
  ];
  return lines.join('\n');
}

/**
 * DAG 波次调度器。
 *
 * 并发取消不变量：
 * - 每个任务维护一组 AbortController，`stopTask` / `stopAll` 会一次性 abort 该任务下所有
 *   Worker 与 Boss 子进程，并通过 ProcessManager 回收整组进程，不留孤儿。
 */
export class DagScheduler {
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private onQuotaPaused: ((taskId: string, node: TaskNode, reason: string) => void) | undefined;

  constructor(private readonly deps: DagSchedulerDeps) {}

  /** 由 MultiAgentOrchestrator 注入：Worker 限流暂停后触发自动备选链调度。 */
  setOnQuotaPaused(handler: (taskId: string, node: TaskNode, reason: string) => void): void {
    this.onQuotaPaused = handler;
  }

  isRunning(taskId: string): boolean {
    return (this.activeControllers.get(taskId)?.size ?? 0) > 0;
  }

  async stopTask(taskId: string): Promise<boolean> {
    const controllers = this.activeControllers.get(taskId);
    if (controllers === undefined || controllers.size === 0) return false;

    for (const controller of controllers) {
      controller.abort();
    }
    await this.deps.processManager.abortTask(taskId);
    return true;
  }

  async stopAll(): Promise<void> {
    for (const controllers of this.activeControllers.values()) {
      for (const controller of controllers) {
        controller.abort();
      }
    }
    await this.deps.processManager.killAll();
  }

  async executePlan(
    taskId: string,
    plan: BossPlan,
    config: MultiAgentConfig,
  ): Promise<DagExecutionResult> {
    const { repos, eventBus, diffWatcher } = this.deps;

    const task = repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);

    const project =
      task.projectId !== undefined && task.projectId !== null
        ? repos.getProject(task.projectId)
        : repos.getProjectByRootPath(task.targetDir);
    const activePlanRecord =
      task.activePlanId !== undefined && task.activePlanId !== null
        ? repos.getTaskPlan(task.activePlanId)
        : undefined;
    const maxConcurrency = this.deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

    const layers = computeDagLayers(plan.subtasks);
    const workerSummaries: WorkerExecutionSummary[] = [];
    const controllers = new Set<AbortController>();
    this.activeControllers.set(taskId, controllers);

    try {
      for (let waveIndex = 0; waveIndex < layers.length; waveIndex += 1) {
        const wave = layers[waveIndex]!;
        const priorSnapshots = [...workerSummaries];

        // 解析每个子任务所属的仓库，并仅对同波次中在同一 Git 仓库出现 >=2 次的子任务启用子 Worktree。
        const waveTargets = wave.map((subtask) => {
          const repoAlias = subtask.repoAlias ?? 'primary';
          if (repoAlias === 'primary' && task.worktreePath !== null) {
            return {
              subtaskId: subtask.id,
              repoAlias,
              baseDir: task.worktreePath,
              isGitRepo: task.isGitRepo,
              isPrimaryTaskWorktree: true,
            };
          }
          const resolved = resolveRepoTarget(project, task.targetDir, repoAlias);
          return {
            subtaskId: subtask.id,
            repoAlias: resolved.alias,
            baseDir: resolved.rootPath,
            isGitRepo: resolved.isGitRepo,
            isPrimaryTaskWorktree: false,
          };
        });

        const isolationMap = shouldIsolateWaveWorkers(
          waveTargets.map((t) => ({ key: t.subtaskId, repoRoot: t.baseDir, isGitRepo: t.isGitRepo })),
        );

        const waveResults = await runWithConcurrencyLimit(wave, maxConcurrency, (subtask, index) => {
          const targetInfo = waveTargets[index]!;
          const useSubWorktree = isolationMap.get(subtask.id) === true;
          return this.runWorker(task, subtask, config, index, controllers, {
            useSubWorktree,
            targetInfo,
            project,
            plan,
            planRecord: activePlanRecord,
            siblingSubtasks: wave,
            priorSummaries: priorSnapshots,
          });
        });

        const aborted = waveResults.find((result) => result.aborted);
        if (aborted !== undefined) {
          repos.updateTask(taskId, { status: 'stopped', updatedAt: Date.now() });
          this.publishStatus(taskId, 'stopped', '任务已停止');
          return { status: 'stopped', workerSummaries };
        }

        const quotaExceeded = waveResults.find((result) => result.quotaExceeded);
        if (quotaExceeded !== undefined) {
          repos.updateTask(taskId, { status: 'paused_quota', updatedAt: Date.now() });
          this.publishStatus(taskId, 'paused_quota', '任务因限流暂停');
          return { status: 'paused_quota', workerSummaries };
        }

        const failed = waveResults.find((result) => result.failed);
        if (failed !== undefined) {
          const errorMessage = failed.errorMessage ?? `Worker ${failed.subtask.id} 执行失败`;
          repos.updateTask(taskId, { status: 'failed', updatedAt: Date.now() });
          this.publishStatus(taskId, 'failed', '任务失败');
          return { status: 'failed', workerSummaries, errorMessage };
        }

        for (const result of waveResults) {
          if (result.summary !== null) {
            workerSummaries.push(result.summary);
          }
        }

        // 按目标仓库分组执行增量合并（仅存在 delta 的隔离仓库才会进入三方合并）。
        const deltasByDir = new Map<string, WorkerDelta[]>();
        for (const result of waveResults) {
          if (result.delta !== null) {
            const list = deltasByDir.get(result.mergeTargetDir) ?? [];
            list.push(result.delta);
            deltasByDir.set(result.mergeTargetDir, list);
          }
        }

        if (deltasByDir.size > 0) {
          repos.updateTask(taskId, { status: 'merging', updatedAt: Date.now() });
          this.publishStatus(taskId, 'merging', '正在合并并行 Worker 产出');
          eventBus.publish({
            taskId,
            nodeId: 'system',
            agentId: 'dag-scheduler',
            type: 'merge.started',
            summary: '开始合并并行 Worker 产出',
            payload: { waveIndex, subtaskIds: wave.map((subtask) => subtask.id) },
          });

          const allMergedFiles: string[] = [];
          for (const [mergeDir, deltas] of deltasByDir.entries()) {
            const mergeResult = await mergeWorkerDeltasIntoTask(task, deltas, mergeDir);
            allMergedFiles.push(...mergeResult.mergedFiles);

            if (!mergeResult.ok) {
              eventBus.publish({
                taskId,
                nodeId: 'system',
                agentId: 'dag-scheduler',
                type: 'merge.conflict',
                summary: '并行 Worker 产出发生冲突',
                payload: { conflictedFiles: mergeResult.conflictedFiles, mergeDir },
              });

              const bossResult = await this.resolveConflictWithBoss(
                task,
                config,
                mergeResult.conflictedFiles,
                controllers,
                mergeDir,
              );

              if (bossResult.aborted) {
                repos.updateTask(taskId, { status: 'stopped', updatedAt: Date.now() });
                this.publishStatus(taskId, 'stopped', '任务已停止');
                return { status: 'stopped', workerSummaries };
              }

              if (!bossResult.ok) {
                repos.updateTask(taskId, { status: 'awaiting_human', updatedAt: Date.now() });
                this.publishStatus(taskId, 'awaiting_human', '合并冲突无法自动消解，等待人工处理');
                return { status: 'awaiting_human', workerSummaries, conflictedFiles: bossResult.remaining };
              }
            }
          }

          eventBus.publish({
            taskId,
            nodeId: 'system',
            agentId: 'dag-scheduler',
            type: 'merge.completed',
            summary: '并行 Worker 产出合并完成',
            payload: { mergedFiles: allMergedFiles },
          });
          await diffWatcher.refreshNow(task);
          repos.updateTask(taskId, { status: 'running', updatedAt: Date.now() });
          this.publishStatus(taskId, 'running', '合并完成，继续执行');
          continue;
        }

        await diffWatcher.refreshNow(task);
      }

      repos.updateTask(taskId, { status: 'completed', updatedAt: Date.now() });
      this.publishStatus(taskId, 'completed', '所有 Worker 波次执行完成');
      return { status: 'completed', workerSummaries };
    } finally {
      this.activeControllers.delete(taskId);
    }
  }

  private async runWorker(
    task: Task,
    subtask: BossPlanSubtask,
    config: MultiAgentConfig,
    index: number,
    controllers: Set<AbortController>,
    ctx: {
      useSubWorktree: boolean;
      targetInfo: { repoAlias: string; baseDir: string; isGitRepo: boolean; isPrimaryTaskWorktree: boolean };
      project: Project | undefined;
      plan: BossPlan;
      planRecord: TaskPlan | undefined;
      siblingSubtasks: readonly BossPlanSubtask[];
      priorSummaries: readonly WorkerExecutionSummary[];
    },
  ): Promise<WorkerWaveResult> {
    const { repos, eventBus, registry } = this.deps;
    let handle: SubWorktreeHandle | null = null;
    let nodeId: string | null = null;

    try {
      const engine = resolveWorkerEngine(subtask, config, repos, task, index);
      const adapter = registry.get(engine.adapterType);
      if (adapter === undefined) {
        throw new AdapterNotAvailableError(engine.adapterType);
      }

      const controller = new AbortController();
      controllers.add(controller);

      let cwd = ctx.targetInfo.baseDir;
      if (ctx.useSubWorktree) {
        handle = await createWorkerSubWorktree(task, subtask.id, {
          dbHooks: ctx.project?.worktreeHooks,
          targetRepoDir: ctx.targetInfo.isPrimaryTaskWorktree ? undefined : ctx.targetInfo.baseDir,
        });
        cwd = handle.worktreePath;
      }

      nodeId = randomUUID();
      const now = Date.now();
      const node: TaskNode = {
        id: nodeId,
        taskId: task.id,
        role: 'worker',
        title: engine.displayName,
        engineId: engine.id,
        model: engine.defaultModel,
        sessionId: null,
        worktreePath: cwd,
        status: 'working',
        dependsOn: subtask.dependsOn,
        brief: subtask.brief,
        round: repos.listNodes(task.id).length + 1,
        bubble: `正在执行: ${subtask.title}`,
        startedAt: now,
        endedAt: null,
      };
      repos.createNode(node);

      const quotaEventEmitted = { value: false };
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
          quotaEventEmitted.value = true;
        }
      };

      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: engine.id,
        type: 'node.started',
        summary: `开始执行: ${subtask.title}`,
      });

      const workerPrompt = buildWorkerPrompt(subtask, task, {
        plan: ctx.plan,
        planRecord: ctx.planRecord,
        siblingSubtasks: ctx.siblingSubtasks,
        priorSummaries: ctx.priorSummaries,
        repoAlias: ctx.targetInfo.repoAlias,
        targetRepoCwd: cwd,
      });

      let result: AgentRunResult;
      try {
        result = await adapter.run({
          taskId: task.id,
          nodeId: node.id,
          agentId: engine.id,
          cwd,
          prompt: workerPrompt,
          binaryPath: engine.binaryPath,
          model: engine.defaultModel,
          ephemeralSession: true,
          extraArgs: engine.extraArgs,
          executionMode: 'edit',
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

      let delta: WorkerDelta | null = null;
      if (handle !== null && !result.aborted && !result.quotaExceeded && result.exitCode === 0) {
        try {
          delta = await captureSubWorktreeDelta(handle);
        } catch (error) {
          result = {
            finalText: '',
            exitCode: 1,
            aborted: false,
            quotaExceeded: false,
            errorMessage: `提取 Worker 增量失败: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }

      const endedAt = Date.now();
      if (result.aborted) {
        repos.updateNode(node.id, { status: 'stopped', endedAt });
        eventBus.publish({
          taskId: task.id,
          nodeId: node.id,
          agentId: engine.id,
          type: 'node.stopped',
          summary: 'Worker 已停止',
        });
        return {
          subtask,
          mergeTargetDir: ctx.targetInfo.baseDir,
          summary: null,
          delta: null,
          aborted: true,
          quotaExceeded: false,
          failed: false,
        };
      }

      if (result.quotaExceeded) {
        const bubble = result.quotaReason ?? '检测到限流，需要切换引擎或稍后重试';
        repos.updateNode(node.id, { status: 'paused_quota', endedAt, bubble });
        if (!quotaEventEmitted.value) {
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

        const pausedNode = repos.getNode(node.id) ?? node;
        this.onQuotaPaused?.(task.id, pausedNode, bubble);
        return {
          subtask,
          mergeTargetDir: ctx.targetInfo.baseDir,
          summary: null,
          delta: null,
          aborted: false,
          quotaExceeded: true,
          failed: false,
        };
      }

      if (result.exitCode === 0) {
        const engineProfile = repos.getEngine(engine.id);
        if (engineProfile !== undefined && engineProfile.status === 'rate_limited') {
          repos.updateEngineProbe(engine.id, 'available');
        }

        const changedFilesStat =
          delta !== null
            ? [
                ...delta.trackedFiles,
                ...delta.addedFiles.map((f) => `+${f.path}`),
                ...delta.deletedFiles.map((f) => `-${f}`),
              ]
            : await collectChangedFilesStat(cwd);

        repos.updateNode(node.id, { status: 'done', sessionId: result.sessionId ?? null, endedAt });
        eventBus.publish({
          taskId: task.id,
          nodeId: node.id,
          agentId: engine.id,
          type: 'node.completed',
          summary: 'Worker 执行完成',
          payload: { finalText: result.finalText, sessionId: result.sessionId },
        });
        return {
          subtask,
          mergeTargetDir: ctx.targetInfo.baseDir,
          summary: {
            subtaskId: subtask.id,
            title: subtask.title,
            engineId: engine.id,
            nodeId: node.id,
            finalText: result.finalText,
            repoAlias: ctx.targetInfo.repoAlias,
            changedFilesStat,
          },
          delta,
          aborted: false,
          quotaExceeded: false,
          failed: false,
        };
      }

      const errorMessage = result.errorMessage ?? `进程退出码 ${result.exitCode}`;
      repos.updateNode(node.id, { status: 'failed', endedAt });
      eventBus.publish({
        taskId: task.id,
        nodeId: node.id,
        agentId: engine.id,
        type: 'node.failed',
        summary: 'Worker 执行失败',
        payload: { errorMessage },
      });
      return {
        subtask,
        mergeTargetDir: ctx.targetInfo.baseDir,
        summary: null,
        delta: null,
        aborted: false,
        quotaExceeded: false,
        failed: true,
        errorMessage,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (nodeId !== null) {
        repos.updateNode(nodeId, { status: 'failed', endedAt: Date.now() });
        eventBus.publish({
          taskId: task.id,
          nodeId,
          agentId: 'dag-scheduler',
          type: 'node.failed',
          summary: 'Worker 执行失败',
          payload: { errorMessage: message },
        });
      }
      return {
        subtask,
        mergeTargetDir: ctx.targetInfo.baseDir,
        summary: null,
        delta: null,
        aborted: false,
        quotaExceeded: false,
        failed: true,
        errorMessage: message,
      };
    } finally {
      // 无论成功 / 失败 / 取消，都必须清理 sub-worktree，绝不泄漏临时目录。
      if (handle !== null) {
        try {
          await cleanupSubWorktree(handle);
        } catch (error) {
          console.warn(`[dagScheduler] 清理子 Worktree 失败: ${handle.worktreePath}`, error);
        }
      }
    }
  }

  /**
   * 定向唤醒 Boss 在任务主 worktree 消解冲突。
   *
   * 为什么 Boss 结束后必须独立扫描冲突标记：
   * - Boss 进程退出码为 0 只能说明它“跑完了”，不能证明文件里的 `<<<<<<<` 已被清干净；
   * - 只有重新逐文件扫描，才能拦截“Boss 没改对 / 没改完”的情况并转 awaiting_human。
   */
  private async resolveConflictWithBoss(
    task: Task,
    config: MultiAgentConfig,
    conflictedFiles: string[],
    controllers: Set<AbortController>,
    mergeDirOverride?: string,
  ): Promise<ConflictResolutionResult> {
    const { repos, eventBus, registry } = this.deps;

    const bossEngine = repos.getEngine(config.bossEngineId);
    if (bossEngine === undefined) throw new EngineNotFoundError(config.bossEngineId);

    const adapter = registry.get(bossEngine.adapterType);
    if (adapter === undefined) throw new AdapterNotAvailableError(bossEngine.adapterType);

    const controller = new AbortController();
    controllers.add(controller);

    const nodeId = randomUUID();
    const now = Date.now();
    const node: TaskNode = {
      id: nodeId,
      taskId: task.id,
      role: 'boss',
      title: bossEngine.displayName,
      engineId: bossEngine.id,
      model: config.bossModel ?? bossEngine.defaultModel,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'working',
      dependsOn: [],
      brief: '消解 Worker 合并冲突',
      round: repos.listNodes(task.id).length + 1,
      bubble: '正在消解合并冲突...',
      startedAt: now,
      endedAt: null,
    };
    repos.createNode(node);

    const quotaEventEmitted = { value: false };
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
        quotaEventEmitted.value = true;
      }
    };

    eventBus.publish({
      taskId: task.id,
      nodeId,
      agentId: bossEngine.id,
      type: 'node.started',
      summary: '开始消解合并冲突',
    });

    let result: AgentRunResult;
    try {
      result = await adapter.run({
        taskId: task.id,
        nodeId,
        agentId: bossEngine.id,
        cwd: mergeDirOverride ?? task.worktreePath ?? task.targetDir,
        prompt: buildConflictResolutionPrompt(conflictedFiles),
        binaryPath: bossEngine.binaryPath,
        model: config.bossModel ?? bossEngine.defaultModel,
        ephemeralSession: true,
        extraArgs: bossEngine.extraArgs,
        executionMode: 'edit',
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
    const remaining = await findFilesWithConflictMarkers(
      mergeDirOverride ?? task.worktreePath ?? task.targetDir,
      conflictedFiles,
    );

    if (result.aborted) {
      repos.updateNode(node.id, { status: 'stopped', endedAt });
      eventBus.publish({
        taskId: task.id,
        nodeId,
        agentId: bossEngine.id,
        type: 'node.stopped',
        summary: '冲突消解已停止',
      });
      return { ok: false, remaining: remaining.length > 0 ? remaining : conflictedFiles, aborted: true };
    }

    const success = !result.quotaExceeded && result.exitCode === 0 && remaining.length === 0;
    if (success) {
      const engineProfile = repos.getEngine(bossEngine.id);
      if (engineProfile !== undefined && engineProfile.status === 'rate_limited') {
        repos.updateEngineProbe(bossEngine.id, 'available');
      }

      repos.updateNode(node.id, { status: 'done', sessionId: result.sessionId ?? null, endedAt, bubble: '冲突已消解' });
      eventBus.publish({
        taskId: task.id,
        nodeId,
        agentId: bossEngine.id,
        type: 'node.completed',
        summary: '冲突消解完成',
        payload: { finalText: result.finalText, sessionId: result.sessionId },
      });
      return { ok: true, remaining: [], aborted: false };
    }

    const bubble = result.quotaExceeded
      ? (result.quotaReason ?? '检测到限流，需要切换引擎或稍后重试')
      : '冲突消解未完成';
    repos.updateNode(node.id, { status: 'failed', endedAt, bubble });

    if (result.quotaExceeded) {
      if (!quotaEventEmitted.value) {
        eventBus.publish({
          taskId: task.id,
          nodeId,
          agentId: bossEngine.id,
          type: 'node.quota_exceeded',
          summary: bubble,
          payload: {
            category: result.quotaCategory,
            reason: result.quotaReason,
            message: result.errorMessage,
          },
        });
      }
      if (result.quotaCategory === 'rate_limit' && repos.getEngine(bossEngine.id) !== undefined) {
        repos.updateEngineProbe(bossEngine.id, 'rate_limited');
      }
    } else {
      eventBus.publish({
        taskId: task.id,
        nodeId,
        agentId: bossEngine.id,
        type: 'node.failed',
        summary: '冲突消解未完成',
        payload: { errorMessage: result.errorMessage ?? `进程退出码 ${result.exitCode}` },
      });
    }

    return { ok: false, remaining: remaining.length > 0 ? remaining : conflictedFiles, aborted: false };
  }

  private publishStatus(taskId: string, status: TaskStatus, summary: string): void {
    this.deps.eventBus.publish({
      taskId,
      nodeId: 'system',
      agentId: 'dag-scheduler',
      type: 'task.status_changed',
      summary,
      payload: { status },
    });
  }
}
