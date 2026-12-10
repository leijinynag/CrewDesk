import { randomUUID } from 'node:crypto';

import {
  ProtocolValidationError,
  ReviewResultSchema,
  parseOrThrow,
  type BossPlan,
  type DiffSnapshot,
  type MultiAgentConfig,
  type ReviewResult,
  type Task,
  type TaskNode,
} from '@crewdesk/shared';

import type { AgentAdapter, AgentRunResult, NormalizedEventDraft } from '../adapters/base.js';
import type { ProcessManager } from '../adapters/processManager.js';
import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import type { WorkerExecutionSummary } from './dagScheduler.js';
import { extractJsonBlock } from './planParser.js';
import { getCrewDeskPiSessionDir } from './taskContext.js';
import {
  AdapterNotAvailableError,
  EngineNotFoundError,
  TaskNotFoundError,
} from './singleRunner.js';
import type { VerifyGateResult } from './verifyGate.js';

/**
 * Reviewer 输出解析失败。
 *
 * 为什么单独定义一个错误类型：
 * - Reviewer 与 Boss 一样可能输出包裹说明文字、非法 JSON 或字段缺失的畸形结果；
 * - 编排器识别到该错误后复用 sessionId 回喂纠错（最多 1 次），而不是直接判死；
 * - HTTP 层需要把它映射为 400（模型输入/输出问题），而不是 500。
 */
export class ReviewValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewValidationError';
  }
}

/**
 * 解析并校验 Reviewer 输出的验收结果。
 *
 * 依次执行：提取 JSON 片段 -> JSON.parse -> ReviewResultSchema 校验。
 * 任何解析 / 校验失败都折叠为 `ReviewValidationError`，携带可读字段原因供自动回喂重试。
 */
export function parseReviewResult(rawText: string): ReviewResult {
  let jsonText: string;
  try {
    jsonText = extractJsonBlock(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ReviewValidationError(`未在 Reviewer 输出中找到合法 JSON: ${detail}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ReviewValidationError(`Reviewer 输出不是合法 JSON: ${detail}`);
  }

  try {
    return parseOrThrow(ReviewResultSchema, parsed, 'ReviewResult');
  } catch (error) {
    if (error instanceof ReviewValidationError) throw error;
    if (error instanceof ProtocolValidationError) {
      throw new ReviewValidationError(error.message);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new ReviewValidationError(`Reviewer 结果校验失败: ${detail}`);
  }
}

/** Diff 提示词单段总预算，避免真实 Unified Diff 撑爆 Reviewer 上下文。 */
const MAX_DIFF_CHARS = 28_000;

/**
 * 拼装真实 `DiffSnapshot` 的 Unified Diff 文本。
 *
 * 不变量：
 * - 总字符数不得超过 `MAX_DIFF_CHARS`；
 * - 超限时对单个超大文件做截断并标注省略，剩余文件统一提示省略；
 * - 这样做既保留核心改动证据，又避免 Reviewer 因上下文过长而输出畸形 JSON。
 */
function buildDiffSection(diff: DiffSnapshot): string[] {
  if (diff.files.length === 0) {
    return ['（工作区无文件变更）'];
  }

  const lines: string[] = [];
  let used = 0;

  for (const file of diff.files) {
    const header = `\n### ${file.path} (${file.status}, +${file.additions} -${file.deletions})\n`;
    const fullBody = `\`\`\`diff\n${file.unifiedDiff}\n\`\`\`\n`;

    const budget = MAX_DIFF_CHARS - used;
    if (budget <= 0) {
      lines.push('\n（其余文件 diff 因超出上下文限制已省略）');
      break;
    }

    let body = fullBody;
    if (header.length + fullBody.length > budget) {
      const marker = '\n...[该文件 diff 过长，已截断省略]...\n';
      const available = budget - header.length - marker.length;
      const keep = Math.max(0, available);
      body = `${fullBody.slice(0, keep)}${marker}`;
    }

    used += header.length + body.length;
    lines.push(header + body);
  }

  return lines;
}

/**
 * 构建 Reviewer 独立审阅提示词。
 *
 * 为什么必须显式声明“只读审阅、绝不修改代码”：
 * - Reviewer 若在 `executionMode: 'plan'` 下仍尝试改文件，可能污染已合并的工作区；
 * - 通过强约束 + 只输出 JSON，把 Reviewer 限定为纯验收角色，修改动作交给返工 Worker。
 */
export function buildReviewerPrompt(input: {
  task: Task;
  plan: BossPlan;
  diff: DiffSnapshot;
  workerSummaries: WorkerExecutionSummary[];
  verifyResults?: VerifyGateResult[];
  round: number;
  maxRounds: number;
}): string {
  const verifySection =
    input.verifyResults === undefined || input.verifyResults.length === 0
      ? ['（本次未配置自动化验证命令）']
      : input.verifyResults.map((v) => {
          const status = v.passed ? 'PASS' : `FAILED (exit=${v.exitCode})`;
          const tail = v.outputTail.length > 0 ? `\n  日志摘要: ${v.outputTail.slice(-400)}` : '';
          return `- [${status}] [${v.repoAlias}] \`${v.command}\` (${v.durationMs}ms)${tail}`;
        });

  const lines: string[] = [
    '你是一名只读的代码 Reviewer，负责验收多 Agent 团队刚刚完成的工作区改动。',
    '',
    '【强制行为约束】',
    '1. 你只能阅读当前工作区与代码，绝不修改任何文件。',
    '2. 你只输出一个严格符合 ReviewResult JSON 结构的对象，不要输出任何解释文字、前后缀或 Markdown 代码块。',
    '',
    '【任务目标】',
    input.task.title,
    input.plan.goalSummary,
    '',
    '【目标目录】',
    input.task.targetDir,
    '',
    '【架构说明】',
    input.plan.architectureNotes.trim().length > 0 ? input.plan.architectureNotes : '（无）',
    '',
    '【验收标准】',
    ...input.plan.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    '',
    '【各 Worker 完成摘要】',
    ...input.workerSummaries.map((summary) => {
      const text = summary.finalText.trim().length > 0 ? summary.finalText.trim() : '（无摘要）';
      return `- [${summary.engineId}] ${summary.title}（子任务 ${summary.subtaskId}）: ${text}`;
    }),
    '',
    `【本轮审阅】第 ${input.round}/${input.maxRounds} 轮`,
    '',
    '【真实命令验证门禁结果】',
    ...verifySection,
    '',
    '【真实代码改动（Unified Diff）】',
    ...buildDiffSection(input.diff),
    '',
    '【输出 JSON 结构】',
    '{',
    '  "verdict": "PASS" | "CHANGES_REQUESTED",',
    '  "score": 0 到 10 之间的数字,',
    '  "summary": "审阅总结",',
    '  "issues": [',
    '    { "path": "有问题的文件路径", "severity": "info" | "warning" | "error", "message": "问题描述" }',
    '  ]',
    '}',
    '',
    '若改动已满足全部验收标准且无关键问题，返回 verdict=PASS；否则返回 CHANGES_REQUESTED 并逐条列出问题。',
    '现在请只输出 JSON。',
  ];

  return lines.join('\n');
}

/**
 * 构建定向返工 Worker 提示词。
 *
 * 为什么必须列出每一条 issue 而非只给 summary：
 * - Worker 需要精确定位 `path` 与 `severity`，避免返工时把 Reviewer 的意见理解偏了；
 * - 明确禁止 `git commit` / `git push`，保持与全仓库“零自动提交”不变量一致。
 */
export function buildFixWorkerPrompt(input: {
  task: Task;
  plan: BossPlan;
  review: ReviewResult;
  round: number;
}): string {
  const verifyCommands = Array.from(
    new Set(input.plan.subtasks.flatMap((subtask) => subtask.verifyCommands)),
  );

  const lines: string[] = [
    '你是一名多 Agent 开发团队的 Worker，负责根据 Reviewer 的审阅意见在当前工作区直接修复问题。',
    '',
    `【返工轮次】第 ${input.round} 轮`,
    '【任务目标】',
    input.task.title,
    input.plan.goalSummary,
    '',
    '【目标目录】',
    input.task.targetDir,
    '',
    '【验收标准】',
    ...input.plan.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    '',
    '【验证命令】',
    ...(verifyCommands.length > 0 ? verifyCommands.map((command) => `- ${command}`) : ['（无）']),
    '',
    '【Reviewer 审阅总结】',
    input.review.summary,
    '',
    '【Reviewer 发现的问题】',
    ...(input.review.issues.length > 0
      ? input.review.issues.map((issue) => `- [${issue.severity}] ${issue.path}: ${issue.message}`)
      : ['（无）']),
    '',
    '请直接修改当前工作区文件以解决上述问题，并自检全部验收标准与验证命令。',
    '严格禁止执行 git commit 或 git push；所有改动只保留在工作区中。',
  ];

  return lines.join('\n');
}

/** 单次 Review 的收敛结果。 */
export type ReviewStepOutcome =
  | { outcome: 'reviewed'; result: ReviewResult; nodeId: string }
  | { outcome: 'aborted' }
  | { outcome: 'paused_quota' }
  | { outcome: 'failed'; message: string };

export interface ReviewRunnerDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  processManager: ProcessManager;
}

/**
 * Reviewer 独立审阅编排器。
 *
 * 只读审阅与单次畸形 JSON 自动重试策略：
 * - Reviewer 节点固定以 `executionMode: 'plan'` 运行，提示词也约束其绝不改代码；
 * - 首次输出无法解析为 `ReviewResultSchema` 时，复用同一 `sessionId` 回喂错误再试 1 次；
 *   超过 1 次仍失败则直接判为 failed，绝不无限重试。
 */
export class ReviewRunner {
  private onQuotaPaused: ((taskId: string, node: TaskNode, reason: string) => void) | undefined;

  constructor(private readonly deps: ReviewRunnerDeps) {}

  /** 由 MultiAgentOrchestrator 注入：Reviewer 限流暂停后触发自动备选链调度。 */
  setOnQuotaPaused(handler: (taskId: string, node: TaskNode, reason: string) => void): void {
    this.onQuotaPaused = handler;
  }

  async runReview(
    taskId: string,
    options: {
      plan: BossPlan;
      config: MultiAgentConfig;
      diff: DiffSnapshot;
      workerSummaries: WorkerExecutionSummary[];
      verifyResults?: VerifyGateResult[];
      round: number;
      signal: AbortSignal;
    },
  ): Promise<ReviewStepOutcome> {
    const { repos, eventBus, registry } = this.deps;

    const task = repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);

    const reviewerEngine = repos.getEngine(options.config.reviewerEngineId);
    if (reviewerEngine === undefined) throw new EngineNotFoundError(options.config.reviewerEngineId);

    const adapter = registry.get(reviewerEngine.adapterType);
    if (adapter === undefined) throw new AdapterNotAvailableError(reviewerEngine.adapterType);

    const now = Date.now();
    const node: TaskNode = {
      id: randomUUID(),
      taskId,
      role: 'reviewer',
      title: reviewerEngine.displayName,
      engineId: reviewerEngine.id,
      model: options.config.reviewerModel ?? reviewerEngine.defaultModel,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'working',
      dependsOn: [],
      brief: '独立审阅合并后的工作区改动',
      round: options.round,
      bubble: '正在独立审阅代码改动...',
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
      agentId: reviewerEngine.id,
      type: 'node.started',
      summary: '开始独立审阅代码改动',
    });

    const prompt = buildReviewerPrompt({
      task,
      plan: options.plan,
      diff: options.diff,
      workerSummaries: options.workerSummaries,
      verifyResults: options.verifyResults,
      round: options.round,
      maxRounds: options.config.maxReviewRounds,
    });

    let sessionId: string | undefined;
    // 记录上一轮解析失败原因，供重试时回喂给 Reviewer 精确定位字段问题。
    let retryFeedback = '';

    // 最多 2 次尝试：首次正常输出；畸形 JSON 时复用 sessionId 回喂错误重试 1 次。
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const effectivePrompt =
        attempt === 1
          ? prompt
          : `${prompt}\n\n【上一轮输出校验失败，请严格修正后重新输出】\n${retryFeedback}`;

      let result: AgentRunResult;
      try {
        result = await adapter.run({
          taskId,
          nodeId: node.id,
          agentId: reviewerEngine.id,
          cwd: task.worktreePath ?? task.targetDir,
          prompt: effectivePrompt,
          binaryPath: reviewerEngine.binaryPath,
          model: options.config.reviewerModel ?? reviewerEngine.defaultModel,
          sessionId,
          sessionDir: reviewerEngine.adapterType === 'pi' ? getCrewDeskPiSessionDir() : undefined,
          extraArgs: reviewerEngine.extraArgs,
          executionMode: 'plan',
          signal: options.signal,
          onEvent,
        });
      } catch (error) {
        result = {
          finalText: '',
          exitCode: 1,
          aborted: options.signal.aborted,
          quotaExceeded: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        };
      }

      if (result.sessionId !== undefined && result.sessionId !== '') {
        sessionId = result.sessionId;
      }

      if (result.aborted) {
        this.finishStopped(taskId, node.id, reviewerEngine.id);
        return { outcome: 'aborted' };
      }

      if (result.quotaExceeded) {
        this.finishQuota(taskId, node.id, reviewerEngine.id, quotaEventEmitted, result);
        return { outcome: 'paused_quota' };
      }

      if (result.exitCode !== 0) {
        const message = result.errorMessage ?? `Reviewer 进程退出码 ${result.exitCode}`;
        this.finishFailed(taskId, node.id, reviewerEngine.id, message);
        return { outcome: 'failed', message };
      }

      try {
        const reviewResult = parseReviewResult(result.finalText);
        const failedVerifies = (options.verifyResults ?? []).filter((v) => !v.passed);
        const enforcedResult: ReviewResult =
          failedVerifies.length > 0 && reviewResult.verdict === 'PASS'
            ? {
                verdict: 'CHANGES_REQUESTED',
                score: Math.min(reviewResult.score, 4),
                summary: `验证门禁未通过（${failedVerifies.length} 条命令失败），强制打回返工：${reviewResult.summary}`,
                issues: [
                  ...failedVerifies.map((v) => ({
                    path: `verify:${v.repoAlias}`,
                    severity: 'error' as const,
                    message: `验证命令 \`${v.command}\` 失败 (exit=${v.exitCode}): ${v.outputTail.slice(-300) || '无日志'}`,
                  })),
                  ...reviewResult.issues,
                ],
              }
            : reviewResult;
        const endedAt = Date.now();

        this.restoreEngineIfRateLimited(reviewerEngine.id);

        // 审阅结论只写回 reviewResult，任务级状态由 MultiAgentOrchestrator 统一收敛。
        repos.updateTask(taskId, { reviewResult: enforcedResult, updatedAt: endedAt });
        repos.updateNode(node.id, {
          status: 'done',
          sessionId: sessionId ?? null,
          endedAt,
          bubble: `审阅 ${enforcedResult.verdict}（${enforcedResult.score}/10）`,
        });

        eventBus.publish({
          taskId,
          nodeId: node.id,
          agentId: reviewerEngine.id,
          type: 'node.completed',
          summary: '独立审阅完成',
          payload: { reviewResult: enforcedResult, sessionId },
        });
        eventBus.publish({
          taskId,
          nodeId: node.id,
          agentId: reviewerEngine.id,
          type: 'review.completed',
          summary: `审阅结果: ${enforcedResult.verdict}`,
          payload: { reviewResult: enforcedResult, round: options.round },
        });

        return { outcome: 'reviewed', result: enforcedResult, nodeId: node.id };
      } catch (error) {
        if (!(error instanceof ReviewValidationError)) {
          const message = error instanceof Error ? error.message : String(error);
          this.finishFailed(taskId, node.id, reviewerEngine.id, message);
          return { outcome: 'failed', message };
        }

        if (attempt < 2) {
          retryFeedback = error.message;
          eventBus.publish({
            taskId,
            nodeId: node.id,
            agentId: reviewerEngine.id,
            type: 'node.step',
            summary: 'Reviewer 输出校验失败，正在复用会话自动重试 1 次',
            payload: { message: error.message },
          });
          continue;
        }

        this.finishFailed(taskId, node.id, reviewerEngine.id, error.message);
        return { outcome: 'failed', message: error.message };
      }
    }

    const message = 'Reviewer 重试耗尽，仍未输出可解析的验收结果';
    this.finishFailed(taskId, node.id, reviewerEngine.id, message);
    return { outcome: 'failed', message };
  }

  private finishStopped(taskId: string, nodeId: string, agentId: string): void {
    const endedAt = Date.now();
    this.deps.repos.updateNode(nodeId, { status: 'stopped', endedAt });
    this.deps.eventBus.publish({
      taskId,
      nodeId,
      agentId,
      type: 'node.stopped',
      summary: '独立审阅已停止',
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
    this.deps.eventBus.publish({
      taskId,
      nodeId,
      agentId,
      type: 'node.failed',
      summary: '独立审阅失败',
      payload: { errorMessage: message },
    });
  }
}
