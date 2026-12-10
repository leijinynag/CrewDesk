import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type {
  BossPlan,
  CreateTaskPlanRequest,
  Task,
  TaskPlan,
  TaskPlanManifest,
  TaskPlanStatus,
  UpdateTaskPlanRequest,
} from '@crewdesk/shared';

import type { CrewRepositories } from '../db/repositories.js';
import { TaskNotFoundError } from './singleRunner.js';

export class TaskPlanNotFoundError extends Error {
  constructor(planId: string) {
    super(`规划方案 ${planId} 不存在`);
    this.name = 'TaskPlanNotFoundError';
  }
}

export interface PlanManagerDeps {
  repos: CrewRepositories;
  /** 可选：测试或集中存储时覆盖基础目录，未传时默认写入任务 `targetDir/.crewdesk/plans/`。 */
  plansRootDir?: string;
}

function slugifyTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return ascii.length > 0 ? ascii : 'plan';
}

export function bossPlanToManifest(plan: BossPlan): TaskPlanManifest {
  return {
    complexity: plan.complexity,
    skipReview: plan.skipReview,
    subtasks: plan.subtasks.map((sub) => ({
      id: sub.id,
      title: sub.title,
      ownerHandle: sub.assignedRole,
      repoAlias: sub.repoAlias ?? 'primary',
      planSection: sub.planSection ?? `### ${sub.id}: ${sub.title}`,
      brief: sub.brief,
      expectedFiles: sub.expectedFiles,
      dependsOn: sub.dependsOn,
      verifyCommands: sub.verifyCommands,
    })),
    acceptanceCriteria: plan.acceptanceCriteria,
  };
}

export function manifestToBossPlan(
  plan: Pick<TaskPlan, 'title' | 'markdownContent' | 'manifest'>,
): BossPlan | null {
  if (plan.manifest === null) return null;
  return {
    intent: 'orchestrate',
    skipReview: plan.manifest.skipReview,
    goalSummary: plan.title,
    complexity: plan.manifest.complexity,
    architectureNotes: extractArchitectureSummary(plan.markdownContent),
    subtasks: plan.manifest.subtasks.map((sub) => ({
      id: sub.id,
      title: sub.title,
      assignedRole: sub.ownerHandle,
      repoAlias: sub.repoAlias,
      planSection: sub.planSection,
      brief: sub.brief,
      expectedFiles: sub.expectedFiles,
      dependsOn: sub.dependsOn,
      verifyCommands: sub.verifyCommands,
    })),
    acceptanceCriteria: plan.manifest.acceptanceCriteria,
  };
}

function extractArchitectureSummary(markdownContent: string): string {
  const match = markdownContent.match(/^##\s+架构设计[^\n]*\n([\s\S]*?)(?:\n##\s+|$)/m);
  if (match?.[1] !== undefined && match[1].trim().length > 0) {
    return match[1].trim().slice(0, 800);
  }
  return markdownContent.trim().slice(0, 400);
}

/**
 * 从完整 `PLAN.md` 正文中提取某个子任务对应的详细设计章节。
 *
 * 查找顺序：
 * 1. 精确/前缀匹配 `planSection`（如 `### w1: ...`）；
 * 2. 按 `### <subtaskId>` 或 `## <subtaskId>` 标题匹配；
 * 3. 若未找到对应小节，返回 null（调用方保留完整正文引用路径）。
 */
export function extractSectionFromMarkdown(
  markdownContent: string,
  planSection: string | undefined,
  subtaskId: string,
): string | null {
  const lines = markdownContent.split(/\r?\n/);
  const targetTitle = planSection?.replace(/^#+\s*/, '').trim().toLowerCase();

  let capturing = false;
  let captureLevel = 0;
  const captured: string[] = [];

  for (const line of lines) {
    const heading = line.match(/^(#{2,6})\s+(.+)$/);
    if (heading !== null) {
      const level = (heading[1] ?? '').length;
      const text = (heading[2] ?? '').trim();
      const lower = text.toLowerCase();

      if (capturing && level <= captureLevel) {
        break;
      }

      const matchesExplicit =
        targetTitle !== undefined &&
        targetTitle.length > 0 &&
        (lower === targetTitle || lower.startsWith(targetTitle));
      const matchesSubtaskId =
        lower === subtaskId.toLowerCase() ||
        lower.startsWith(`${subtaskId.toLowerCase()}:`) ||
        lower.startsWith(`${subtaskId.toLowerCase()} `) ||
        lower.startsWith(`${subtaskId.toLowerCase()}：`);

      if (!capturing && (matchesExplicit || matchesSubtaskId)) {
        capturing = true;
        captureLevel = level;
        captured.push(line);
        continue;
      }
    }

    if (capturing) {
      captured.push(line);
    }
  }

  const joined = captured.join('\n').trim();
  return joined.length > 0 ? joined : null;
}

/**
 * 会话级多版本工程 `PLAN.md` 管理器。
 *
 * 不变量：
 * - 每份 Plan 同时持久化到 SQLite（`task_plans`）与磁盘 `.crewdesk/plans/<taskId>/plan-NN-<slug>.md`；
 * - 支持同一会话产出多份独立 Plan（Plan #1 / Plan #2 ...），新草稿只更新 `activePlanId`，绝不覆盖历史文件。
 */
export class PlanManager {
  constructor(private readonly deps: PlanManagerDeps) {}

  private resolveMarkdownPath(task: Task, seq: number, title: string): string {
    const baseDir =
      this.deps.plansRootDir ?? path.join(task.targetDir, '.crewdesk', 'plans');
    const padded = String(seq).padStart(2, '0');
    const fileName = `plan-${padded}-${slugifyTitle(title)}.md`;
    return path.join(baseDir, task.id, fileName);
  }

  private writeMarkdownToDisk(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
  }

  createFromBossPlan(
    task: Task,
    bossPlan: BossPlan,
    markdownContent: string,
    options: { createdByHandle?: string; status?: TaskPlanStatus; setActive?: boolean } = {},
  ): TaskPlan {
    const now = Date.now();
    const seq = this.deps.repos.nextTaskPlanSeq(task.id);
    const title = bossPlan.goalSummary.trim() || `Plan #${seq}`;
    const markdownPath = this.resolveMarkdownPath(task, seq, title);
    this.writeMarkdownToDisk(markdownPath, markdownContent);

    const created = this.deps.repos.createTaskPlan({
      id: randomUUID(),
      taskId: task.id,
      seq,
      title,
      markdownPath,
      markdownContent,
      manifest: bossPlanToManifest(bossPlan),
      status: options.status ?? 'draft',
      createdByHandle: options.createdByHandle ?? 'boss',
      createdAt: now,
      updatedAt: now,
    });

    if (options.setActive !== false) {
      this.deps.repos.updateTask(task.id, { activePlanId: created.id, updatedAt: now });
    }
    return created;
  }

  createManualPlan(taskId: string, req: CreateTaskPlanRequest): TaskPlan {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const now = Date.now();
    const seq = this.deps.repos.nextTaskPlanSeq(task.id);
    const title = req.title.trim();
    const markdownPath = this.resolveMarkdownPath(task, seq, title);
    this.writeMarkdownToDisk(markdownPath, req.markdownContent);

    const created = this.deps.repos.createTaskPlan({
      id: randomUUID(),
      taskId: task.id,
      seq,
      title,
      markdownPath,
      markdownContent: req.markdownContent,
      manifest: req.manifest ?? null,
      status: 'draft',
      createdByHandle: req.createdByHandle ?? 'human',
      createdAt: now,
      updatedAt: now,
    });

    if (req.setActive === true || task.activePlanId === undefined || task.activePlanId === null) {
      this.deps.repos.updateTask(task.id, { activePlanId: created.id, updatedAt: now });
    }
    return created;
  }

  updatePlan(taskId: string, planId: string, req: UpdateTaskPlanRequest): TaskPlan {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const existing = this.deps.repos.getTaskPlan(planId);
    if (existing === undefined || existing.taskId !== taskId) {
      throw new TaskPlanNotFoundError(planId);
    }

    if (req.markdownContent !== undefined) {
      this.writeMarkdownToDisk(existing.markdownPath, req.markdownContent);
    }

    const now = Date.now();
    const updated =
      this.deps.repos.updateTaskPlan(planId, {
        ...(req.title === undefined ? {} : { title: req.title.trim() }),
        ...(req.markdownContent === undefined ? {} : { markdownContent: req.markdownContent }),
        ...(req.manifest === undefined ? {} : { manifest: req.manifest }),
        ...(req.status === undefined ? {} : { status: req.status }),
        updatedAt: now,
      }) ?? existing;

    const taskPatch: Partial<Pick<Task, 'activePlanId' | 'plan' | 'updatedAt'>> = {
      updatedAt: now,
    };
    if (req.setActive === true) {
      taskPatch.activePlanId = updated.id;
    }
    // 若编辑的是当前激活 Plan 且含合法 Manifest，同步回 task.plan 保持审批卡和 DAG 一致。
    if ((req.setActive === true || task.activePlanId === updated.id) && updated.manifest !== null) {
      const syncedBossPlan = manifestToBossPlan(updated);
      if (syncedBossPlan !== null) {
        taskPatch.plan = syncedBossPlan;
      }
    }
    this.deps.repos.updateTask(taskId, taskPatch);

    return updated;
  }

  syncActivePlanStatus(
    taskId: string,
    status: TaskPlanStatus,
    bossPlanOverride?: BossPlan,
  ): TaskPlan | undefined {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined || task.activePlanId === undefined || task.activePlanId === null) {
      return undefined;
    }
    const existing = this.deps.repos.getTaskPlan(task.activePlanId);
    if (existing === undefined) return undefined;

    return this.deps.repos.updateTaskPlan(existing.id, {
      status,
      ...(bossPlanOverride === undefined ? {} : { manifest: bossPlanToManifest(bossPlanOverride) }),
      updatedAt: Date.now(),
    });
  }
}
