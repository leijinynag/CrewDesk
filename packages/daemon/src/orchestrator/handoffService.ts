import { randomUUID } from 'node:crypto';

import type {
  DiffSnapshot,
  EngineProfile,
  HandoffBundle,
  HandoffNodeRequest,
  HandoffNodeResponse,
  NormalizedEvent,
  Task,
  TaskNode,
} from '@crewdesk/shared';

import type { ProcessManager } from '../adapters/processManager.js';
import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import { computeDiffSnapshot } from '../git/diffWatcher.js';
import type { MultiAgentOrchestrator } from './multiOrchestrator.js';
import {
  AdapterNotAvailableError,
  EngineNotFoundError,
  TaskNotFoundError,
  type SingleAgentRunner,
} from './singleRunner.js';

/** 节点不存在或不属于指定任务 -> HTTP 404。 */
export class NodeNotFoundError extends Error {
  constructor(nodeId: string) {
    super(`节点 ${nodeId} 不存在或不属于指定任务`);
    this.name = 'NodeNotFoundError';
  }
}

export interface HandoffServiceDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  processManager: ProcessManager;
  singleRunner: SingleAgentRunner;
  multiOrchestrator: MultiAgentOrchestrator;
  fallbackDelayMs?: number;
}

export interface SnapshotBuilderDeps {
  repos: CrewRepositories;
}

export interface BuildHandoffSnapshotOptions {
  task: Task;
  node: TaskNode;
  reason: string;
  toEngineId: string | null;
}

/** 将事件 payload 中的字符串安全取为可读摘要。 */
function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** 从节点事件流提取任务目标：优先用户原始消息，其次计划目标，最后回退任务标题。 */
function extractGoal(events: NormalizedEvent[], task: Task): string {
  for (const event of events) {
    if (event.type !== 'user.message') continue;
    const content = asString(event.payload?.content) ?? event.summary;
    if (content.trim().length > 0) return content.trim();
  }

  const planGoal = task.plan?.goalSummary;
  if (planGoal !== undefined && planGoal.trim().length > 0) return planGoal.trim();

  return task.title;
}

/** 提取最近 N 条工具调用 / 步骤里程碑，作为“前任已完成进展”的确定性证据。 */
function extractMilestones(events: NormalizedEvent[], limit = 10): string[] {
  return events
    .filter((event) => event.type === 'node.tool_call' || event.type === 'node.step')
    .sort((a, b) => a.seq - b.seq)
    .slice(-limit)
    .map((event) => `- ${event.summary}`);
}

/** 判断 tool_result 是否为失败 / 非零退出记录。 */
function isFailedToolResult(event: NormalizedEvent): boolean {
  if (event.type !== 'node.tool_result') return false;
  if (event.payload?.isError === true) return true;
  if (event.summary.includes('失败') || event.summary.includes('错误')) return true;
  return false;
}

/** 提取已踩坑 / 报错记录，避免新引擎重蹈覆辙。 */
function extractPitfalls(events: NormalizedEvent[], limit = 8): string[] {
  return events
    .filter(
      (event) =>
        event.type === 'node.quota_exceeded' ||
        event.type === 'node.failed' ||
        isFailedToolResult(event),
    )
    .sort((a, b) => a.seq - b.seq)
    .slice(-limit)
    .map((event) => {
      const detail = asString(event.payload?.message) ?? asString(event.payload?.errorMessage);
      return detail !== undefined && detail.trim().length > 0
        ? `- ${event.summary}: ${detail.trim()}`
        : `- ${event.summary}`;
    });
}

/** 按 TECHNICAL_DESIGN 3.4.2 拼装标准 HANDOFF.md。 */
function buildHandoffMarkdown(input: {
  task: Task;
  node: TaskNode;
  reason: string;
  worktreePath: string;
  goal: string;
  diff: DiffSnapshot;
  milestones: string[];
  pitfalls: string[];
}): string {
  const lines: string[] = [
    `# Handoff Context Snapshot (Task: ${input.task.title})`,
    '',
    `- **Worktree 路径**: \`${input.worktreePath}\` (所有前任已完成的改动均保留在磁盘上，切勿重复重写)`,
    `- **前任引擎与停止原因**: ${input.node.engineId}${input.node.model ? ` (${input.node.model})` : ''} -> ${input.reason}`,
    '',
    '## 1. 任务目标与当前节点 Brief',
    input.goal,
  ];

  if (input.node.brief.trim().length > 0) {
    lines.push('', `**当前节点 Brief**: ${input.node.brief.trim()}`);
  }

  lines.push('', '## 2. 已完成进展（基于磁盘真实状态）', '- 已修改文件清单 (`git diff --stat`):');

  if (input.diff.files.length === 0) {
    lines.push('  - （工作区无文件变更）');
  } else {
    for (const file of input.diff.files) {
      lines.push(`  - \`${file.path}\` (+${file.additions} / -${file.deletions}) [${file.status}]`);
    }
  }

  if (input.milestones.length > 0) {
    lines.push('- 前任已通过的关键工具步骤摘要（自动提炼最近 N 条里程碑）:', ...input.milestones);
  }

  lines.push('', '## 3. 已踩过的坑 / 报错记录');
  if (input.pitfalls.length > 0) {
    lines.push(...input.pitfalls);
  } else {
    lines.push('- （未捕获到失败命令 / 报错记录）');
  }

  lines.push('', '## 4. 接管指令');
  lines.push('请先检查当前工作区 `git status` 与已有改动，从尚未完成的验收项继续推进直至验证通过。');

  return lines.join('\n');
}

/**
 * 标准化 Handoff 快照生成器。
 *
 * 为什么必须基于磁盘真实 `git diff` 而非仅依赖事件摘要：
 * - 事件可能丢失、乱序或被截断，磁盘工作区是唯一可信的“前任到底改了什么”的真相源；
 * - 快照落库后可被新引擎跨厂商复用，避免不同 CLI 会话格式不互通。
 */
export async function buildHandoffSnapshot(
  deps: SnapshotBuilderDeps,
  options: BuildHandoffSnapshotOptions,
): Promise<HandoffBundle> {
  const { repos } = deps;
  const { task, node, reason, toEngineId } = options;

  const worktreePath = node.worktreePath ?? task.worktreePath ?? task.targetDir;
  const events = repos.listEventsAfter(task.id, 0).filter((event) => event.nodeId === node.id);
  const goal = extractGoal(events, task);

  // 明确以该节点实际 worktree 为 diff 目标，确保子 worktree 场景也能采到真实改动。
  const diff = await computeDiffSnapshot({
    ...task,
    worktreePath: node.worktreePath ?? task.worktreePath,
  });

  const milestones = extractMilestones(events);
  const pitfalls = extractPitfalls(events);

  const snapshotMarkdown = buildHandoffMarkdown({
    task,
    node,
    reason,
    worktreePath,
    goal,
    diff,
    milestones,
    pitfalls,
  });

  return repos.createHandoff({
    id: randomUUID(),
    taskId: task.id,
    nodeId: node.id,
    fromEngineId: node.engineId,
    toEngineId,
    reason,
    worktreePath,
    snapshotMarkdown,
    createdAt: Date.now(),
  });
}

/**
 * 解析限流后可用的下一个备选引擎。
 *
 * 防死循环不变量：
 * - `tried` 集合必须包含当前失败节点引擎，以及该任务历史上所有 Handoff 的
 *   `fromEngineId` / `toEngineId`；
 * - 这样 A -> B -> A 的回切会被直接拦截，链中每个引擎最多尝试一次；
 * - 仅返回真实存在且状态既不是 unavailable 也不是 rate_limited 的引擎。
 */
export function resolveNextFallbackEngine(
  repos: CrewRepositories,
  task: Task,
  failedNode: TaskNode,
): EngineProfile | undefined {
  const multiChain = task.multiAgentConfig?.fallbackChain ?? [];
  const chain = multiChain.length > 0 ? multiChain : (task.fallbackChain ?? []);

  const tried = new Set<string>([failedNode.engineId]);
  for (const handoff of repos.listHandoffs(task.id)) {
    tried.add(handoff.fromEngineId);
    if (handoff.toEngineId !== null) tried.add(handoff.toEngineId);
  }

  for (const engineId of chain) {
    if (tried.has(engineId)) continue;
    const engine = repos.getEngine(engineId);
    if (engine === undefined) continue;
    if (engine.status === 'unavailable' || engine.status === 'rate_limited') continue;
    return engine;
  }

  return undefined;
}

/**
 * Handoff 服务：快照导出、同 Worktree 无缝接管与可选自动备选链切换。
 */
export class HandoffService {
  private readonly pendingFallbacks = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fallbackDelayMs: number;

  constructor(private readonly deps: HandoffServiceDeps) {
    this.fallbackDelayMs = deps.fallbackDelayMs ?? 2000;
  }

  /**
   * 生成快照，并按需切到目标引擎接管。
   *
   * 时序不变量：先冻结进程、再采快照。
   * - 若节点仍在 working，必须先中止其进程并等待收敛（否则快照会漏掉刚写盘的内容）；
   * - 中止只回收进程，绝不删改 Worktree 文件，确保磁盘现场完整保留给下一任引擎。
   */
  async handoffNode(taskId: string, nodeId: string, req: HandoffNodeRequest): Promise<HandoffNodeResponse> {
    const { repos, eventBus, registry, processManager } = this.deps;

    const task = repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);

    let node = repos.getNode(nodeId);
    if (node === undefined || node.taskId !== taskId) throw new NodeNotFoundError(nodeId);

    // 用户显式接管时，先取消可能已排队的自动备选定时器，避免并发重复切换。
    this.cancelPendingFallback(taskId);

    let toEngineId: string | null = null;
    if (req.mode === 'takeover') {
      const toEngineIdValue = req.toEngineId;
      if (toEngineIdValue === undefined || toEngineIdValue.length === 0) {
        throw new EngineNotFoundError('目标引擎不能为空');
      }
      const target = repos.getEngine(toEngineIdValue);
      if (target === undefined) throw new EngineNotFoundError(toEngineIdValue);
      if (registry.get(target.adapterType) === undefined) {
        throw new AdapterNotAvailableError(target.adapterType);
      }
      toEngineId = target.id;
    }

    // 先冻结进程再采快照：中止该节点子进程组并等待编排层把节点状态收敛。
    if (node.status === 'working') {
      await processManager.abortNode(node.id);
      await this.waitForNodeSettle(node.id);
      node = repos.getNode(node.id) ?? node;
    }

    const reason = req.reason ?? (req.mode === 'snapshot_only' ? '手动导出快照' : '用户请求接管');
    const handoff = await buildHandoffSnapshot(
      { repos },
      { task, node, reason, toEngineId },
    );

    if (req.mode === 'snapshot_only') {
      return { handoff, task: repos.getTask(taskId) ?? task };
    }

    eventBus.publish({
      taskId,
      nodeId: node.id,
      agentId: node.engineId,
      type: 'node.handoff',
      summary: `已生成接管快照，准备切换到引擎 ${toEngineId ?? ''}`,
      payload: {
        handoffId: handoff.id,
        fromNodeId: node.id,
        fromEngineId: node.engineId,
        toEngineId,
        toModel: req.toModel ?? null,
        reason: handoff.reason,
      },
    });

    const prompt =
      req.additionalInstruction === undefined
        ? handoff.snapshotMarkdown
        : `${handoff.snapshotMarkdown}\n\n## 补充接管指令\n${req.additionalInstruction}`;

    const resumeOptions = {
      fromNode: node,
      toEngineId: toEngineId!,
      toModel: req.toModel,
      prompt,
      handoffId: handoff.id,
    };

    const resumed =
      node.role === 'single'
        ? await this.deps.singleRunner.resumeFromHandoff(taskId, resumeOptions)
        : await this.deps.multiOrchestrator.resumeNodeFromHandoff(taskId, resumeOptions);

    return { handoff, task: resumed.task, newNode: resumed.node };
  }

  /**
   * 调度自动备选链切换；找不到健康备选时返回 false。
   *
   * 定时器必须可取消：任务被显式停止或用户手动接管时，通过 cancelPendingFallback 清理。
   */
  scheduleAutoFallback(taskId: string, failedNode: TaskNode, reason: string): boolean {
    const { repos, eventBus } = this.deps;
    const task = repos.getTask(taskId);
    if (task === undefined) return false;

    const next = resolveNextFallbackEngine(repos, task, failedNode);
    if (next === undefined) return false;

    eventBus.publish({
      taskId,
      nodeId: failedNode.id,
      agentId: failedNode.engineId,
      type: 'node.step',
      summary: `检测到限流，${this.fallbackDelayMs}ms 后自动切换到引擎 ${next.id} 接管`,
      payload: { toEngineId: next.id },
    });

    const timer = setTimeout(() => {
      this.pendingFallbacks.delete(taskId);
      void this.handoffNode(taskId, failedNode.id, {
        mode: 'takeover',
        toEngineId: next.id,
        reason,
      }).catch((error: unknown) => {
        console.error(`[handoffService] 任务 ${taskId} 自动备选切换失败:`, error);
      });
    }, this.fallbackDelayMs);
    timer.unref?.();

    this.pendingFallbacks.set(taskId, timer);
    return true;
  }

  /** 取消指定任务尚未触发的自动备选定时器。 */
  cancelPendingFallback(taskId: string): void {
    const timer = this.pendingFallbacks.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pendingFallbacks.delete(taskId);
    }
  }

  /** 服务关闭时清理所有定时器，不留泄漏句柄。 */
  dispose(): void {
    for (const timer of this.pendingFallbacks.values()) {
      clearTimeout(timer);
    }
    this.pendingFallbacks.clear();
  }

  /** 等待节点从 working 收敛到终止态，避免快照采集到仍在写入的进程现场。 */
  private async waitForNodeSettle(nodeId: string, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const node = this.deps.repos.getNode(nodeId);
      if (node === undefined || node.status !== 'working') return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
