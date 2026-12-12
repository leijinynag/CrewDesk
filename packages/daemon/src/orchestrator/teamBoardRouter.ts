import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type {
  AgentSayRequest,
  AgentSayResponse,
  BossPlan,
  CreateCrewMemberRequest,
  CrewMember,
  CrewMemberStatus,
  DispatchPlanToWorkflowRequest,
  EngineProfile,
  MultiAgentConfig,
  NodeRole,
  PostBoardMessageRequest,
  Project,
  Task,
  TaskNode,
  TaskPlan,
  TeamMessage,
  UpdateCrewMemberRequest,
  WaitBoardReplyResponse,
} from '@crewdesk/shared';

import type { NormalizedEventDraft } from '../adapters/base.js';
import type { ProcessManager } from '../adapters/processManager.js';
import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import type { DiffWatcherManager } from '../git/diffWatcher.js';
import { RepoConcurrencyGuard, resolveRepoTarget } from '../git/repoConcurrency.js';
import {
  captureSubWorktreeDelta,
  cleanupSubWorktree,
  createWorkerSubWorktree,
  mergeWorkerDeltasIntoTask,
  type SubWorktreeHandle,
} from '../git/subWorktreeManager.js';
import { buildDefaultMultiAgentConfig } from './bossPlanner.js';
import {
  buildMemberBoardEnv,
  ensureCrewDeskSayBinary,
  resolveCrewDeskBinDir,
} from './crewdeskSayBin.js';
import type { MultiAgentOrchestrator } from './multiOrchestrator.js';
import { manifestToBossPlan, TaskPlanNotFoundError } from './planManager.js';
import { parseBossOutputWithMarkdown, PlanValidationError } from './planParser.js';
import {
  AdapterNotAvailableError,
  EngineNotFoundError,
  TaskBusyError,
  TaskNotFoundError,
} from './singleRunner.js';
import { getCrewDeskPiSessionDir } from './taskContext.js';

export class CrewMemberNotFoundError extends Error {
  constructor(memberId: string) {
    super(`群聊成员 ${memberId} 不存在`);
    this.name = 'CrewMemberNotFoundError';
  }
}

export class CrewValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrewValidationError';
  }
}

export class BoardUnauthorizedError extends Error {
  constructor(message = '缺少或无效的 CREWDESK_BOARD_TOKEN') {
    super(message);
    this.name = 'BoardUnauthorizedError';
  }
}

export class DeadlockDetectedError extends Error {
  readonly cycle: string[];

  constructor(cycle: string[]) {
    super(`检测到环形等待死锁 (${cycle.map((h) => `@${h}`).join(' -> ')})，已拒绝阻塞等待，请先结束本轮交接`);
    this.name = 'DeadlockDetectedError';
    this.cycle = cycle;
  }
}

export interface TeamBoardRouterDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  processManager: ProcessManager;
  diffWatcher: DiffWatcherManager;
  multiOrchestrator: MultiAgentOrchestrator;
  maxAutoHops?: number;
  boardBinDir?: string;
  boardBaseUrl?: string;
}

const DEFAULT_MAX_AUTO_HOPS = 6;
const DEFAULT_WAIT_TIMEOUT_MS = 90_000;
const MAX_WAIT_TIMEOUT_MS = 300_000;
const RESERVED_HANDLES = new Set(['human', 'all', 'system']);

function waitKey(taskId: string, handle: string): string {
  return `${taskId}:${handle.trim().toLowerCase()}`;
}

/**
 * 在内存等待图中检测是否存在从 `targetHandles` 回溯到 `waiterHandle` 的等待环。
 *
 * 为什么必须在挂起 `wait-reply` 前阻断环路：
 * - 若 `@frontend` 正在等待 `@backend` 回复，而 `@backend` 途中也调用 `--wait @frontend`，
 *   双方进程会相互永久阻塞直到超时；通过环路预检可立即抛出 409 让后来者先退让结束回合。
 */
export function detectWaitCycle(
  waitingOn: ReadonlyMap<string, ReadonlySet<string>>,
  taskId: string,
  waiterHandle: string,
  targetHandles: readonly string[],
): string[] | null {
  const waiterLower = waiterHandle.trim().toLowerCase();
  if (waiterLower.length === 0) return null;

  const queue: Array<{ handle: string; path: string[] }> = [];
  const visited = new Set<string>();

  for (const rawTarget of targetHandles) {
    const target = rawTarget.trim().toLowerCase();
    if (target.length === 0 || target === 'human') continue;
    if (target === waiterLower) {
      return [waiterLower, target];
    }
    if (!visited.has(target)) {
      visited.add(target);
      queue.push({ handle: target, path: [waiterLower, target] });
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const deps = waitingOn.get(waitKey(taskId, current.handle));
    if (deps === undefined) continue;
    for (const next of deps) {
      if (next === waiterLower) {
        return [...current.path, waiterLower];
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push({ handle: next, path: [...current.path, next] });
      }
    }
  }

  return null;
}
const MAX_SKILL_FILE_CHARS = 4000;
const MAX_TOTAL_SKILL_CHARS = 10_000;

/** 为群聊成员生成确定的伴生节点 ID，点击像素工位即可复用现有 ChatWindow 查看工具流。 */
export function crewMemberNodeId(memberId: string): string {
  return `crew:${memberId}`;
}

function inferNodeRole(handle: string, writable: boolean): NodeRole {
  const lower = handle.toLowerCase();
  if (lower.includes('boss') || lower.includes('arch') || lower.includes('lead')) {
    return 'boss';
  }
  if (!writable || lower.includes('review')) {
    return 'reviewer';
  }
  return 'worker';
}

function summarizeLine(raw: string): string {
  const line = raw.trim().replace(/\s+/g, ' ');
  return line.length <= 120 ? line : `${line.slice(0, 117)}...`;
}

/**
 * 从消息正文中抽取显式 `@handle`（剥离代码块与行内代码，避免把代码注释误判为唤醒指令）。
 *
 * 约定：
 * - `@human` 会留在 `mentions` 列表以供高亮，但绝不尝试调起 CLI；
 * - 其余代号必须精确匹配当前房间内的 `crew_members.handle`（大小写不敏感）。
 */
export function extractMentions(
  content: string,
  members: readonly Pick<CrewMember, 'handle'>[],
): string[] {
  const stripped = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ');

  const byLower = new Map<string, string>();
  for (const member of members) {
    byLower.set(member.handle.toLowerCase(), member.handle);
  }

  const mentions: string[] = [];
  const seen = new Set<string>();
  const regex = /(?:^|[^\w./-])@([a-zA-Z0-9_-]{2,24})/g;

  for (const match of stripped.matchAll(regex)) {
    const rawHandle = match[1] ?? '';
    const lower = rawHandle.toLowerCase();
    if (lower === 'human') {
      if (!seen.has('human')) {
        seen.add('human');
        mentions.push('human');
      }
      continue;
    }
    const canonical = byLower.get(lower);
    if (canonical !== undefined && !seen.has(canonical.toLowerCase())) {
      seen.add(canonical.toLowerCase());
      mentions.push(canonical);
    }
  }

  return mentions;
}

export interface ExtractedPlanFence {
  planId?: string;
  title: string;
  markdownContent: string;
}

/**
 * 识别成员回复中用于共创/修订 `PLAN.md` 的标准围栏块：
 * ```markdown crewdesk-plan [planId=<uuid>]
 * # 方案标题
 * ...
 * ```
 */
export function extractCrewDeskPlanFence(rawText: string): ExtractedPlanFence | null {
  const match = rawText.match(
    /```(?:markdown\s+)?crewdesk-plan(?:\s+planId=([a-zA-Z0-9_-]+))?\s*\r?\n([\s\S]*?)```/i,
  );
  if (match === null) return null;

  const planId = match[1]?.trim();
  const markdownContent = (match[2] ?? '').trim();
  if (markdownContent.length === 0) return null;

  const headingMatch = markdownContent.match(/^#\s+(.+)$/m);
  const title = headingMatch?.[1]?.trim() || '群聊共创方案';

  return {
    ...(planId !== undefined && planId.length > 0 ? { planId } : {}),
    title,
    markdownContent: `${markdownContent}\n`,
  };
}

function loadSkillContext(
  skillPaths: readonly string[],
  candidateRoots: readonly string[],
): string {
  if (skillPaths.length === 0) return '';

  const chunks: string[] = [];
  let usedChars = 0;

  for (const rawPath of skillPaths) {
    if (usedChars >= MAX_TOTAL_SKILL_CHARS) break;
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) continue;

    let resolved: string | null = null;
    if (path.isAbsolute(trimmed)) {
      if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
        resolved = trimmed;
      }
    } else {
      for (const root of candidateRoots) {
        const candidate = path.resolve(root, trimmed);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          resolved = candidate;
          break;
        }
      }
    }

    if (resolved === null) {
      chunks.push(`- [未找到 Skill 文件] ${trimmed}`);
      continue;
    }

    try {
      const content = fs.readFileSync(resolved, 'utf8').trim();
      const budget = Math.min(MAX_SKILL_FILE_CHARS, MAX_TOTAL_SKILL_CHARS - usedChars);
      const body = content.length > budget ? `${content.slice(0, budget)}\n...(已截断)` : content;
      usedChars += body.length;
      chunks.push(`### Skill: ${trimmed}\n${body}`);
    } catch {
      chunks.push(`- [读取 Skill 失败] ${trimmed}`);
    }
  }

  return chunks.join('\n\n');
}

function pickEngineId(
  preferredIds: readonly string[],
  engines: readonly EngineProfile[],
  fallbackId: string,
): string {
  for (const id of preferredIds) {
    const exact = engines.find((e) => e.id === id && e.status === 'available');
    if (exact !== undefined) return exact.id;
    const byType = engines.find((e) => e.adapterType === id && e.status === 'available');
    if (byType !== undefined) return byType.id;
  }
  const available = engines.find((e) => e.status === 'available');
  if (available !== undefined) return available.id;
  if (engines.some((e) => e.id === fallbackId)) return fallbackId;
  return engines[0]?.id ?? fallbackId;
}

/**
 * 群聊模式（Crew Room）核心路由器。
 *
 * 关键状态机与并发不变量：
 * 1. 全员进入群聊即保持 `waiting` 休眠（0 Token）；只有消息显式 `@handle` 时才按收件箱唤醒目标成员。
 * 2. 同一成员在 `working` 期间收到的新 `@` 绝不并跑两个 CLI 进程，而是登记到 `pendingWakeups`；
 *    当前 turn 收敛后拉取 `seq > lastReadMsgSeq` 全部增量消息合并喂入下一轮。
 * 3. `RepoConcurrencyGuard` 与工作流模式共享同仓计数语义：跨仓库并行免子 Worktree，
 *    同仓同时唤醒 `>= 2` 个可写成员时自动使用子 Worktree + 三方合回。
 * 4. 回合末 `@队友` 自动接力受 `maxAutoHops`（默认 6）约束，越界立刻停止并 `@human`。
 */
export class TeamBoardRouter {
  private readonly repoGuard = new RepoConcurrencyGuard();
  private readonly activeMembers = new Map<string, AbortController>();
  private readonly runningTurns = new Set<Promise<void>>();
  private readonly pendingWakeups = new Map<string, number>();
  private readonly mergeChains = new Map<string, Promise<void>>();
  private readonly boardTokens = new Map<string, string>();
  private readonly memberCurrentHops = new Map<string, number>();
  private readonly waitingOn = new Map<string, Set<string>>();
  private readonly waiters = new Map<
    string,
    {
      taskId: string;
      afterSeq: number;
      forHandleLower: string;
      fromHandlesLower: Set<string>;
      resolve: (outcome: WaitBoardReplyResponse) => void;
      cleanup: () => void;
    }
  >();
  private readonly maxAutoHops: number;
  private readonly boardBinDir: string;
  private boardBaseUrl: string | null;
  private disposed = false;

  constructor(private readonly deps: TeamBoardRouterDeps) {
    this.maxAutoHops = deps.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS;
    this.boardBinDir = deps.boardBinDir ?? resolveCrewDeskBinDir();
    this.boardBaseUrl = deps.boardBaseUrl ?? null;
  }

  setBoardBaseUrl(url: string): void {
    this.boardBaseUrl = url.replace(/\/+$/, '');
    ensureCrewDeskSayBinary(this.boardBinDir);
  }

  getBoardBinDir(): string {
    return this.boardBinDir;
  }

  getOrCreateBoardToken(taskId: string): string {
    let token = this.boardTokens.get(taskId);
    if (token === undefined) {
      token = randomBytes(32).toString('hex');
      this.boardTokens.set(taskId, token);
    }
    return token;
  }

  verifyBoardToken(taskId: string, candidate: string | undefined): void {
    if (candidate === undefined || candidate.length === 0) {
      throw new BoardUnauthorizedError();
    }
    const expected = this.boardTokens.get(taskId);
    if (expected === undefined) {
      throw new BoardUnauthorizedError('该任务尚未颁布或已失效的群聊网关令牌');
    }
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new BoardUnauthorizedError();
    }
  }

  private resolveMaxAutoHops(task: Task): number {
    return task.multiAgentConfig?.maxAutoHops ?? this.maxAutoHops;
  }

  private getTaskProject(task: Task): Project | undefined {
    if (task.projectId !== undefined && task.projectId !== null) {
      return this.deps.repos.getProject(task.projectId);
    }
    return this.deps.repos.getProjectByRootPath(task.targetDir);
  }

  private syncCompanionNode(task: Task, member: CrewMember): TaskNode {
    const nodeId = crewMemberNodeId(member.id);
    const title = `@${member.handle} · ${member.displayName}`;
    const existing = this.deps.repos.getNode(nodeId);
    if (existing !== undefined) {
      return (
        this.deps.repos.updateNode(nodeId, {
          title,
          engineId: member.engineId,
          model: member.model,
        }) ?? existing
      );
    }

    const node: TaskNode = {
      id: nodeId,
      taskId: task.id,
      role: inferNodeRole(member.handle, member.writable),
      title,
      engineId: member.engineId,
      model: member.model,
      sessionId: member.sessionId,
      worktreePath: task.worktreePath ?? task.targetDir,
      status: 'pending',
      dependsOn: [],
      brief: member.systemPrompt || `${member.displayName} (@${member.handle})`,
      round: 0,
      bubble: '在岗待命',
      startedAt: null,
      endedAt: null,
    };
    return this.deps.repos.createNode(node);
  }

  private publishCrewUpdated(taskId: string, member: CrewMember, summary: string): void {
    this.deps.eventBus.publish({
      taskId,
      nodeId: crewMemberNodeId(member.id),
      agentId: member.engineId,
      type: 'crew.updated',
      summary,
      payload: { member },
    });
  }

  private publishBoardMessage(message: TeamMessage): void {
    this.deps.eventBus.publish({
      taskId: message.taskId,
      nodeId: 'board',
      agentId: message.senderHandle,
      type: 'board.message',
      summary: `@${message.senderHandle}: ${summarizeLine(message.content)}`,
      payload: { message },
    });
    this.notifyWaitersForMessage(message);
  }

  private matchesWaiter(
    msg: TeamMessage,
    waiter: { afterSeq: number; forHandleLower: string; fromHandlesLower: Set<string> },
  ): boolean {
    if (msg.seq <= waiter.afterSeq) return false;
    if (msg.senderType === 'system') return false;
    const senderLower = msg.senderHandle.trim().toLowerCase();
    if (senderLower === waiter.forHandleLower) return false;
    if (waiter.fromHandlesLower.size > 0) {
      return waiter.fromHandlesLower.has(senderLower);
    }
    return true;
  }

  private notifyWaitersForMessage(msg: TeamMessage): void {
    for (const [id, waiter] of this.waiters.entries()) {
      if (waiter.taskId !== msg.taskId) continue;
      if (!this.matchesWaiter(msg, waiter)) continue;
      this.waiters.delete(id);
      waiter.cleanup();
      waiter.resolve({
        replied: true,
        timedOut: false,
        cancelled: false,
        messages: [msg],
      });
    }
  }

  private releaseWaitersForTask(taskId: string): number {
    let count = 0;
    for (const [id, waiter] of this.waiters.entries()) {
      if (waiter.taskId !== taskId) continue;
      this.waiters.delete(id);
      waiter.cleanup();
      waiter.resolve({
        replied: false,
        timedOut: false,
        cancelled: true,
        messages: [],
      });
      count += 1;
    }
    for (const key of this.waitingOn.keys()) {
      if (key.startsWith(`${taskId}:`)) {
        this.waitingOn.delete(key);
      }
    }
    return count;
  }

  private releaseWaitersWaitingOnMember(taskId: string, memberHandle: string): void {
    const targetLower = memberHandle.trim().toLowerCase();
    for (const [id, waiter] of this.waiters.entries()) {
      if (waiter.taskId !== taskId) continue;
      if (waiter.fromHandlesLower.size > 0 && waiter.fromHandlesLower.has(targetLower)) {
        this.waiters.delete(id);
        waiter.cleanup();
        waiter.resolve({
          replied: false,
          timedOut: false,
          cancelled: true,
          messages: [],
        });
      }
    }
  }

  /** 按项目角色模板（或可用引擎默认配置）幂等初始化群聊常驻名册。 */
  ensureCrewInitialized(taskId: string): CrewMember[] {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const existing = this.deps.repos.listCrewMembers(taskId);
    if (existing.length > 0) {
      for (const member of existing) {
        this.syncCompanionNode(task, member);
      }
      return existing;
    }

    const project = this.getTaskProject(task);
    const engines = this.deps.repos.listEngines();
    const now = Date.now();
    const templates = project?.roleTemplates ?? [];

    const specs =
      templates.length > 0
        ? templates.map((tpl) => ({
            handle: tpl.handle,
            displayName: tpl.displayName,
            engineId:
              engines.some((e) => e.id === tpl.engineId)
                ? tpl.engineId
                : pickEngineId([], engines, task.defaultEngineId),
            model: tpl.model,
            repoAlias: tpl.repoAlias || 'primary',
            writable: tpl.writable,
            systemPrompt: tpl.systemPrompt,
            skillPaths: tpl.skillPaths,
          }))
        : [
            {
              handle: 'boss',
              displayName: '架构师',
              engineId:
                task.multiAgentConfig?.bossEngineId ??
                pickEngineId(['agy', 'claude', 'codex', 'pi'], engines, task.defaultEngineId),
              model: task.multiAgentConfig?.bossModel ?? null,
              repoAlias: 'primary',
              writable: false,
              systemPrompt: '负责需求拆解、技术设计、共创工程级 PLAN.md 并协调成员进度。',
              skillPaths: [],
            },
            {
              handle: 'dev',
              displayName: '开发者',
              engineId:
                task.multiAgentConfig?.workerEngineIds[0] ??
                pickEngineId(['codex', 'claude', 'pi', 'agy'], engines, task.defaultEngineId),
              model: null,
              repoAlias: 'primary',
              writable: true,
              systemPrompt: '负责代码实现、命令验证与按需修复，绝不自动执行 git commit/push。',
              skillPaths: [],
            },
            {
              handle: 'reviewer',
              displayName: '审阅员',
              engineId:
                task.multiAgentConfig?.reviewerEngineId ??
                pickEngineId(['claude', 'pi', 'codex', 'agy'], engines, task.defaultEngineId),
              model: task.multiAgentConfig?.reviewerModel ?? null,
              repoAlias: 'primary',
              writable: false,
              systemPrompt: '负责只读审阅方案、Diff 与测试覆盖度，指出隐患并协同打磨。',
              skillPaths: [],
            },
          ];

    const createdMembers: CrewMember[] = [];
    for (const spec of specs) {
      const member = this.deps.repos.createCrewMember({
        id: randomUUID(),
        taskId,
        handle: spec.handle,
        displayName: spec.displayName,
        engineId: spec.engineId,
        model: spec.model,
        repoAlias: spec.repoAlias,
        writable: spec.writable,
        systemPrompt: spec.systemPrompt,
        skillPaths: spec.skillPaths,
        sessionId: null,
        lastReadMsgSeq: 0,
        status: 'waiting',
        createdAt: now,
        updatedAt: now,
      });
      this.syncCompanionNode(task, member);
      createdMembers.push(member);
    }

    return createdMembers;
  }

  listCrew(taskId: string): CrewMember[] {
    if (this.deps.repos.getTask(taskId) === undefined) {
      throw new TaskNotFoundError(taskId);
    }
    return this.deps.repos.listCrewMembers(taskId);
  }

  listMessages(taskId: string, afterSeq = 0): TeamMessage[] {
    if (this.deps.repos.getTask(taskId) === undefined) {
      throw new TaskNotFoundError(taskId);
    }
    return this.deps.repos.listTeamMessages(taskId, afterSeq);
  }

  addMember(taskId: string, req: CreateCrewMemberRequest): CrewMember {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);

    const handle = req.handle.trim();
    if (RESERVED_HANDLES.has(handle.toLowerCase())) {
      throw new CrewValidationError(`成员代号 "@${handle}" 为系统保留名`);
    }
    if (this.deps.repos.getCrewMemberByHandle(taskId, handle) !== undefined) {
      throw new CrewValidationError(`成员代号 "@${handle}" 已存在`);
    }
    if (this.deps.repos.getEngine(req.engineId) === undefined) {
      throw new EngineNotFoundError(req.engineId);
    }

    const project = this.getTaskProject(task);
    const repoAlias = req.repoAlias?.trim() || 'primary';
    try {
      resolveRepoTarget(project, task.targetDir, repoAlias);
    } catch (error) {
      throw new CrewValidationError(error instanceof Error ? error.message : String(error));
    }

    const now = Date.now();
    const member = this.deps.repos.createCrewMember({
      id: randomUUID(),
      taskId,
      handle,
      displayName: req.displayName.trim(),
      engineId: req.engineId,
      model: req.model ?? null,
      repoAlias,
      writable: req.writable ?? true,
      systemPrompt: req.systemPrompt ?? '',
      skillPaths: req.skillPaths ?? [],
      sessionId: null,
      lastReadMsgSeq: 0,
      status: 'waiting',
      createdAt: now,
      updatedAt: now,
    });
    this.syncCompanionNode(task, member);
    this.publishCrewUpdated(taskId, member, `成员 @${member.handle} 加入群聊`);
    return member;
  }

  updateMember(taskId: string, memberId: string, req: UpdateCrewMemberRequest): CrewMember {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);

    const existing = this.deps.repos.getCrewMember(memberId);
    if (existing === undefined || existing.taskId !== taskId) {
      throw new CrewMemberNotFoundError(memberId);
    }

    if (req.handle !== undefined) {
      const nextHandle = req.handle.trim();
      if (RESERVED_HANDLES.has(nextHandle.toLowerCase())) {
        throw new CrewValidationError(`成员代号 "@${nextHandle}" 为系统保留名`);
      }
      const conflict = this.deps.repos.getCrewMemberByHandle(taskId, nextHandle);
      if (conflict !== undefined && conflict.id !== memberId) {
        throw new CrewValidationError(`成员代号 "@${nextHandle}" 已被占用`);
      }
    }

    if (req.engineId !== undefined && this.deps.repos.getEngine(req.engineId) === undefined) {
      throw new EngineNotFoundError(req.engineId);
    }

    if (req.repoAlias !== undefined) {
      const project = this.getTaskProject(task);
      try {
        resolveRepoTarget(project, task.targetDir, req.repoAlias);
      } catch (error) {
        throw new CrewValidationError(error instanceof Error ? error.message : String(error));
      }
    }

    const updated =
      this.deps.repos.updateCrewMember(memberId, {
        ...(req.handle === undefined ? {} : { handle: req.handle.trim() }),
        ...(req.displayName === undefined ? {} : { displayName: req.displayName.trim() }),
        ...(req.engineId === undefined ? {} : { engineId: req.engineId }),
        ...(req.model === undefined ? {} : { model: req.model }),
        ...(req.repoAlias === undefined ? {} : { repoAlias: req.repoAlias.trim() || 'primary' }),
        ...(req.writable === undefined ? {} : { writable: req.writable }),
        ...(req.systemPrompt === undefined ? {} : { systemPrompt: req.systemPrompt }),
        ...(req.skillPaths === undefined ? {} : { skillPaths: req.skillPaths }),
        updatedAt: Date.now(),
      }) ?? existing;

    this.syncCompanionNode(task, updated);
    this.publishCrewUpdated(taskId, updated, `成员 @${updated.handle} 配置已更新`);
    return updated;
  }

  removeMember(taskId: string, memberId: string): void {
    const existing = this.deps.repos.getCrewMember(memberId);
    if (existing === undefined || existing.taskId !== taskId) {
      throw new CrewMemberNotFoundError(memberId);
    }
    this.stopMember(taskId, memberId);
    this.deps.repos.deleteCrewMember(memberId);
    this.deps.eventBus.publish({
      taskId,
      nodeId: crewMemberNodeId(memberId),
      agentId: existing.engineId,
      type: 'crew.updated',
      summary: `成员 @${existing.handle} 已移出群聊`,
      payload: { removedMemberId: memberId },
    });
  }

  stopMember(taskId: string, memberId: string): boolean {
    const existing = this.deps.repos.getCrewMember(memberId);
    if (existing === undefined || existing.taskId !== taskId) {
      throw new CrewMemberNotFoundError(memberId);
    }

    this.pendingWakeups.delete(memberId);
    const controller = this.activeMembers.get(memberId);
    if (controller !== undefined) {
      controller.abort();
      const updated =
        this.deps.repos.updateCrewMember(memberId, { status: 'stopped', updatedAt: Date.now() }) ??
        existing;
      this.publishCrewUpdated(taskId, updated, `成员 @${existing.handle} 已被手动中止`);
      return true;
    }
    return false;
  }

  /** 暂停指定任务下全部群聊成员、释放挂起中的 wait-reply 并清空待消费队列。 */
  async pauseAll(taskId: string): Promise<{ stoppedCount: number; releasedWaiters: number }> {
    const members = this.deps.repos.listCrewMembers(taskId);
    let stoppedCount = 0;

    for (const member of members) {
      if (this.pendingWakeups.delete(member.id)) {
        stoppedCount += 1;
      }
      const controller = this.activeMembers.get(member.id);
      if (controller !== undefined) {
        controller.abort();
        stoppedCount += 1;
      }
      if (member.status === 'working') {
        const updated =
          this.deps.repos.updateCrewMember(member.id, { status: 'stopped', updatedAt: Date.now() }) ??
          member;
        this.publishCrewUpdated(taskId, updated, `已暂停成员 @${member.handle}`);
      }
    }

    const releasedWaiters = this.releaseWaitersForTask(taskId);
    return { stoppedCount, releasedWaiters };
  }

  async stopAll(): Promise<void> {
    this.disposed = true;
    this.pendingWakeups.clear();
    for (const [id, waiter] of this.waiters.entries()) {
      this.waiters.delete(id);
      waiter.cleanup();
      waiter.resolve({ replied: false, timedOut: false, cancelled: true, messages: [] });
    }
    this.waitingOn.clear();
    for (const controller of this.activeMembers.values()) {
      controller.abort();
    }
    if (this.runningTurns.size > 0) {
      await Promise.allSettled([...this.runningTurns]);
    }
    this.activeMembers.clear();
  }

  /** 人类往群聊消息板发言：校验任务、提取 `@mention` 并精确派发唤醒对应成员。 */
  postHumanMessage(taskId: string, req: PostBoardMessageRequest): TeamMessage {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const members = this.ensureCrewInitialized(taskId);
    const mentions = extractMentions(req.content, members);

    const msg = this.deps.repos.createTeamMessage({
      taskId,
      senderType: 'human',
      senderHandle: req.senderHandle?.trim() || 'human',
      content: req.content,
      mentions,
      planId: req.planId ?? null,
      hopCount: 0,
    });
    this.publishBoardMessage(msg);

    this.scheduleMentionWakeups(task, members, mentions, 1);
    return msg;
  }

  /**
   * 阶段 3 执行期实时通信：成员 CLI 在工作途中通过 `crewdesk-say` 调用本地网关发言或提问。
   *
   * 关键防护：
   * 1. 若带 `expectReply`（`--wait`），先查 `waitingOn` 拒绝 `A -> B -> A` 环形死锁；
   * 2. 按当前成员所在跳数检查 `maxAutoHops` 护栏，越界立刻停止唤醒下游并通知 `@human`。
   */
  handleAgentSay(taskId: string, req: AgentSayRequest): AgentSayResponse {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const members = this.ensureCrewInitialized(taskId);
    const senderLower = req.senderHandle.trim().toLowerCase();
    const senderMember = members.find((m) => m.handle.toLowerCase() === senderLower);
    const canonicalSender = senderMember?.handle ?? req.senderHandle.trim();

    const parsedMentions = extractMentions(req.content, members);
    const explicitMentions: string[] = [];
    for (const raw of req.targetHandles ?? []) {
      const cleaned = raw.trim().replace(/^@+/, '').toLowerCase();
      if (cleaned === 'human') {
        explicitMentions.push('human');
        continue;
      }
      const matched = members.find((m) => m.handle.toLowerCase() === cleaned);
      if (matched !== undefined) explicitMentions.push(matched.handle);
    }
    const mentions = Array.from(new Set([...parsedMentions, ...explicitMentions]));
    const agentTargets = mentions.filter(
      (h) => h.toLowerCase() !== 'human' && h.toLowerCase() !== senderLower,
    );

    if (req.expectReply && agentTargets.length > 0) {
      const cycle = detectWaitCycle(this.waitingOn, taskId, canonicalSender, agentTargets);
      if (cycle !== null) {
        throw new DeadlockDetectedError(cycle);
      }
    }

    const baseHop = this.memberCurrentHops.get(waitKey(taskId, canonicalSender)) ?? 1;
    const maxHops = this.resolveMaxAutoHops(task);

    const msg = this.deps.repos.createTeamMessage({
      taskId,
      senderType: 'member',
      senderHandle: canonicalSender,
      content: req.content,
      mentions,
      planId: req.planId ?? null,
      hopCount: baseHop,
    });
    this.publishBoardMessage(msg);

    if (agentTargets.length > 0 && baseHop >= maxHops) {
      this.postSystemWarning(taskId, `@human 已连续自动协作 ${maxHops} 轮，请确认方向后继续`);
      return {
        message: msg,
        wokenHandles: [],
        hopLimitReached: true,
      };
    }

    if (agentTargets.length > 0) {
      this.scheduleMentionWakeups(task, members, agentTargets, baseHop + 1);
    }

    return {
      message: msg,
      wokenHandles: agentTargets,
      hopLimitReached: false,
    };
  }

  /** 事件驱动挂起等待被 `@` 队友回复；无轮询开销，支持环路预检、超时优雅退出与暂停唤醒。 */
  async waitForReply(
    taskId: string,
    opts: {
      afterSeq: number;
      forHandle: string;
      fromHandles?: readonly string[];
      timeoutMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<WaitBoardReplyResponse> {
    if (this.deps.repos.getTask(taskId) === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const forHandleLower = opts.forHandle.trim().toLowerCase();
    const fromHandlesLower = new Set(
      (opts.fromHandles ?? [])
        .map((h) => h.trim().replace(/^@+/, '').toLowerCase())
        .filter((h) => h.length > 0 && h !== 'human' && h !== forHandleLower),
    );

    // 1. 先检查已有增量消息（消除 POST agent-say 与 GET wait-reply 之间的时间窗竞态）。
    const existing = this.deps.repos.listTeamMessages(taskId, opts.afterSeq);
    const matchedExisting = existing.filter((m) =>
      this.matchesWaiter(m, { afterSeq: opts.afterSeq, forHandleLower, fromHandlesLower }),
    );
    if (matchedExisting.length > 0) {
      return {
        replied: true,
        timedOut: false,
        cancelled: false,
        messages: matchedExisting,
      };
    }

    if (signal?.aborted) {
      return { replied: false, timedOut: false, cancelled: true, messages: [] };
    }

    // 2. 环形死锁二次防御（防止不经 expectReply 直接调 wait-reply 形成死锁）。
    if (fromHandlesLower.size > 0) {
      const cycle = detectWaitCycle(this.waitingOn, taskId, opts.forHandle, [...fromHandlesLower]);
      if (cycle !== null) {
        throw new DeadlockDetectedError(cycle);
      }
    }

    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(100, opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const wKey = waitKey(taskId, opts.forHandle);
    const waiterId = randomUUID();

    let existingDeps = this.waitingOn.get(wKey);
    if (existingDeps === undefined) {
      existingDeps = new Set<string>();
      this.waitingOn.set(wKey, existingDeps);
    }
    const addedTargets: string[] = [];
    for (const target of fromHandlesLower) {
      if (!existingDeps.has(target)) {
        existingDeps.add(target);
        addedTargets.push(target);
      }
    }

    return new Promise<WaitBoardReplyResponse>((resolve) => {
      let settled = false;

      const cleanup = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = this.waitingOn.get(wKey);
        if (set !== undefined) {
          for (const t of addedTargets) set.delete(t);
          if (set.size === 0) this.waitingOn.delete(wKey);
        }
      };

      const onAbort = (): void => {
        this.waiters.delete(waiterId);
        cleanup();
        resolve({ replied: false, timedOut: false, cancelled: true, messages: [] });
      };

      const timer = setTimeout(() => {
        this.waiters.delete(waiterId);
        cleanup();
        resolve({ replied: false, timedOut: true, cancelled: false, messages: [] });
      }, timeoutMs);
      timer.unref?.();

      signal?.addEventListener('abort', onAbort, { once: true });

      this.waiters.set(waiterId, {
        taskId,
        afterSeq: opts.afterSeq,
        forHandleLower,
        fromHandlesLower,
        resolve,
        cleanup,
      });
    });
  }

  private scheduleMentionWakeups(
    task: Task,
    members: readonly CrewMember[],
    mentions: readonly string[],
    nextHopCount: number,
  ): void {
    const targets = mentions
      .filter((handle) => handle.toLowerCase() !== 'human')
      .map((handle) => members.find((m) => m.handle.toLowerCase() === handle.toLowerCase()))
      .filter((m): m is CrewMember => m !== undefined);

    if (targets.length === 0) return;

    const project = this.getTaskProject(task);
    // 计算本批次同仓库可写成员并发数：只有同一时刻同一仓库存在 >=2 并发写者时才启用子 Worktree。
    const repoBatchCounts = new Map<string, number>();
    for (const target of targets) {
      if (!target.writable) continue;
      try {
        const resolved = resolveRepoTarget(project, task.targetDir, target.repoAlias);
        repoBatchCounts.set(resolved.rootPath, (repoBatchCounts.get(resolved.rootPath) ?? 0) + 1);
      } catch {
        // 解析异常留给 runMemberTurn 上报清晰错误消息，不在此吞掉。
      }
    }

    for (const target of targets) {
      let batchSameRepo = 1;
      if (target.writable) {
        try {
          const resolved = resolveRepoTarget(project, task.targetDir, target.repoAlias);
          batchSameRepo = repoBatchCounts.get(resolved.rootPath) ?? 1;
        } catch {
          batchSameRepo = 1;
        }
      }
      this.enqueueMemberWakeup(task.id, target.id, nextHopCount, batchSameRepo);
    }
  }

  private enqueueMemberWakeup(
    taskId: string,
    memberId: string,
    hopCount: number,
    plannedBatchSameRepo = 1,
  ): void {
    if (this.disposed) return;
    if (this.activeMembers.has(memberId)) {
      const existingHop = this.pendingWakeups.get(memberId) ?? 0;
      this.pendingWakeups.set(memberId, Math.max(existingHop, hopCount));
      return;
    }

    const turnPromise = this.runMemberTurn(taskId, memberId, hopCount, plannedBatchSameRepo).finally(
      () => {
        this.runningTurns.delete(turnPromise);
      },
    );
    this.runningTurns.add(turnPromise);
  }

  private withRepoMergeLock(repoRoot: string, fn: () => Promise<void>): Promise<void> {
    const normalized = path.resolve(repoRoot);
    const prev = this.mergeChains.get(normalized) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.mergeChains.set(normalized, next);
    return next.finally(() => {
      if (this.mergeChains.get(normalized) === next) {
        this.mergeChains.delete(normalized);
      }
    });
  }

  private async runMemberTurn(
    taskId: string,
    memberId: string,
    hopCount: number,
    plannedBatchSameRepo: number,
  ): Promise<void> {
    const task = this.deps.repos.getTask(taskId);
    const member = this.deps.repos.getCrewMember(memberId);
    if (task === undefined || member === undefined) return;

    const unreadMessages = this.deps.repos.listTeamMessages(taskId, member.lastReadMsgSeq);
    if (unreadMessages.length === 0) return;

    const deliveredMaxSeq = unreadMessages[unreadMessages.length - 1]!.seq;
    const engine = this.deps.repos.getEngine(member.engineId);
    if (engine === undefined) {
      this.postSystemWarning(
        taskId,
        `成员 @${member.handle} 绑定的引擎 "${member.engineId}" 不存在，无法响应`,
      );
      return;
    }

    const adapter = this.deps.registry.get(engine.adapterType);
    if (adapter === undefined) {
      this.postSystemWarning(
        taskId,
        `成员 @${member.handle} 所属适配器 ${engine.adapterType} 不可用`,
      );
      return;
    }

    const controller = new AbortController();
    this.activeMembers.set(memberId, controller);
    this.memberCurrentHops.set(waitKey(taskId, member.handle), hopCount);

    const node = this.syncCompanionNode(task, member);
    const startedAt = Date.now();
    const workingMember =
      this.deps.repos.updateCrewMember(memberId, {
        status: 'working',
        updatedAt: startedAt,
      }) ?? member;
    this.deps.repos.updateNode(node.id, {
      status: 'working',
      startedAt: node.startedAt ?? startedAt,
      endedAt: null,
      bubble: '阅读群聊消息并响应中…',
    });
    this.publishCrewUpdated(taskId, workingMember, `@${member.handle} 正在思考与响应`);

    const project = this.getTaskProject(task);
    let acquiredRepoRoot: string | null = null;
    let subHandle: SubWorktreeHandle | null = null;
    let baseMergeDir = task.targetDir;

    try {
      const targetRepo = resolveRepoTarget(project, task.targetDir, member.repoAlias);
      baseMergeDir =
        targetRepo.alias === 'primary'
          ? (task.worktreePath ?? targetRepo.rootPath)
          : targetRepo.rootPath;

      let executionCwd = baseMergeDir;
      if (member.writable) {
        const shouldIsolate = this.repoGuard.needsIsolation(
          targetRepo.rootPath,
          targetRepo.isGitRepo,
          plannedBatchSameRepo,
        );
        this.repoGuard.acquire(targetRepo.rootPath);
        acquiredRepoRoot = targetRepo.rootPath;

        if (shouldIsolate) {
          subHandle = await createWorkerSubWorktree(task, member.handle, {
            dbHooks: project?.worktreeHooks,
            targetRepoDir: targetRepo.rootPath,
          });
          executionCwd = subHandle.worktreePath;
        }
      }

      const activePlan =
        task.activePlanId !== undefined && task.activePlanId !== null
          ? this.deps.repos.getTaskPlan(task.activePlanId)
          : undefined;
      const roomMembers = this.deps.repos.listCrewMembers(taskId);
      const isFirstTurn = member.sessionId === null;
      const skillContext = isFirstTurn
        ? loadSkillContext(member.skillPaths, [executionCwd, targetRepo.rootPath, task.targetDir])
        : '';

      const prompt = this.buildMemberPrompt({
        task,
        member,
        roomMembers,
        unreadMessages,
        activePlan,
        executionCwd,
        repoAlias: targetRepo.alias,
        isFirstTurn,
        skillContext,
      });

      const onEvent = (draft: NormalizedEventDraft): void => {
        const published = this.deps.eventBus.publish({
          taskId,
          nodeId: node.id,
          agentId: engine.id,
          type: draft.type,
          summary: draft.summary,
          payload: draft.payload,
        });
        if (
          draft.type === 'node.step' ||
          draft.type === 'node.thinking' ||
          draft.type === 'node.tool_call'
        ) {
          this.deps.repos.updateNode(node.id, { bubble: published.summary });
        }
      };

      const boardEnv =
        this.boardBaseUrl !== null
          ? buildMemberBoardEnv({
              binDir: this.boardBinDir,
              boardUrl: this.boardBaseUrl,
              boardToken: this.getOrCreateBoardToken(taskId),
              taskId,
              memberHandle: member.handle,
            })
          : undefined;

      const runResult = await adapter.run({
        taskId,
        nodeId: node.id,
        agentId: engine.id,
        cwd: executionCwd,
        prompt,
        binaryPath: engine.binaryPath,
        model: member.model ?? engine.defaultModel,
        sessionId: member.sessionId ?? undefined,
        sessionDir: engine.adapterType === 'pi' ? getCrewDeskPiSessionDir() : undefined,
        extraArgs: engine.extraArgs,
        executionMode: member.writable ? 'auto' : 'readonly',
        env: boardEnv,
        signal: controller.signal,
        onEvent,
      });

      if (subHandle !== null) {
        const currentSub = subHandle;
        const delta = await captureSubWorktreeDelta(currentSub);
        let conflicts: string[] = [];
        await this.withRepoMergeLock(baseMergeDir, async () => {
          const mergeRes = await mergeWorkerDeltasIntoTask(task, [delta], baseMergeDir);
          conflicts = mergeRes.conflictedFiles;
        });
        await cleanupSubWorktree(currentSub);
        subHandle = null;

        if (conflicts.length > 0) {
          this.postSystemWarning(
            taskId,
            `@human 成员 @${member.handle} 的并发修改在合入时存在冲突文件：${conflicts.join(', ')}`,
          );
        }
      }

      if (member.writable) {
        await this.deps.diffWatcher.refreshNow(task).catch(() => undefined);
      }

      if (runResult.aborted || controller.signal.aborted) {
        this.finalizeMemberStatus(taskId, member, node, 'stopped', '已停止响应', {
          sessionId: runResult.sessionId ?? member.sessionId,
        });
        this.releaseWaitersWaitingOnMember(taskId, member.handle);
        return;
      }

      if (runResult.quotaExceeded) {
        this.finalizeMemberStatus(taskId, member, node, 'paused_quota', '触发额度限流暂停', {
          sessionId: runResult.sessionId ?? member.sessionId,
        });
        this.postSystemWarning(
          taskId,
          `@human 成员 @${member.handle}（${engine.displayName}）触发额度或认证限流，请调整引擎后重新 @${member.handle}`,
        );
        this.releaseWaitersWaitingOnMember(taskId, member.handle);
        return;
      }

      if (runResult.exitCode !== 0) {
        const msg = runResult.errorMessage ?? `退出码 ${runResult.exitCode}`;
        this.finalizeMemberStatus(taskId, member, node, 'waiting', `本轮执行失败: ${msg}`, {
          sessionId: runResult.sessionId ?? member.sessionId,
        });
        this.postSystemWarning(taskId, `成员 @${member.handle} 执行失败：${msg}`);
        this.releaseWaitersWaitingOnMember(taskId, member.handle);
        return;
      }

      const replyText = runResult.finalText.trim() || '（已完成本轮处理）';
      let linkedPlanId: string | null = null;
      const planFence = extractCrewDeskPlanFence(replyText);
      if (planFence !== null) {
        const targetPlanId = planFence.planId ?? task.activePlanId ?? undefined;
        if (targetPlanId !== undefined && this.deps.repos.getTaskPlan(targetPlanId) !== undefined) {
          const updatedPlan = this.deps.multiOrchestrator.planManager.updatePlan(taskId, targetPlanId, {
            title: planFence.title,
            markdownContent: planFence.markdownContent,
          });
          linkedPlanId = updatedPlan.id;
        } else {
          const createdPlan = this.deps.multiOrchestrator.planManager.createManualPlan(taskId, {
            title: planFence.title,
            markdownContent: planFence.markdownContent,
            createdByHandle: member.handle,
            setActive: true,
          });
          linkedPlanId = createdPlan.id;
        }
      }

      const latestMembers = this.deps.repos.listCrewMembers(taskId);
      const replyMentions = extractMentions(replyText, latestMembers);
      const nextSessionId =
        runResult.sessionId !== undefined && runResult.sessionId !== ''
          ? runResult.sessionId
          : member.sessionId;

      this.finalizeMemberStatus(taskId, member, node, 'waiting', summarizeLine(replyText), {
        sessionId: nextSessionId,
        lastReadMsgSeq: deliveredMaxSeq,
      });

      const replyMessage = this.deps.repos.createTeamMessage({
        taskId,
        senderType: 'member',
        senderHandle: member.handle,
        content: replyText,
        mentions: replyMentions,
        planId: linkedPlanId,
        hopCount,
      });
      this.publishBoardMessage(replyMessage);

      // 自动接力仅对“除自己外的其他成员”生效，并受 maxAutoHops 硬护栏保护。
      const downstreamMentions = replyMentions.filter(
        (h) => h.toLowerCase() !== 'human' && h.toLowerCase() !== member.handle.toLowerCase(),
      );
      if (downstreamMentions.length > 0) {
        const maxHops = this.resolveMaxAutoHops(task);
        if (hopCount >= maxHops) {
          this.postSystemWarning(
            taskId,
            `@human 已连续自动协作 ${maxHops} 轮，请确认方向后继续`,
          );
        } else {
          const refreshedTask = this.deps.repos.getTask(taskId) ?? task;
          this.scheduleMentionWakeups(refreshedTask, latestMembers, downstreamMentions, hopCount + 1);
        }
      }
    } catch (error) {
      if (!this.disposed) {
        const detail = error instanceof Error ? error.message : String(error);
        this.finalizeMemberStatus(taskId, member, node, 'waiting', `执行异常: ${detail}`, {});
        this.postSystemWarning(taskId, `成员 @${member.handle} 执行出错：${detail}`);
        this.releaseWaitersWaitingOnMember(taskId, member.handle);
      }
    } finally {
      this.memberCurrentHops.delete(waitKey(taskId, member.handle));
      if (subHandle !== null) {
        await cleanupSubWorktree(subHandle).catch(() => undefined);
      }
      if (acquiredRepoRoot !== null) {
        this.repoGuard.release(acquiredRepoRoot);
      }
      this.activeMembers.delete(memberId);

      const pendingHop = this.pendingWakeups.get(memberId);
      if (pendingHop !== undefined && !this.disposed) {
        this.pendingWakeups.delete(memberId);
        const latestMember = this.deps.repos.getCrewMember(memberId);
        if (latestMember !== undefined && latestMember.status !== 'paused_quota' && latestMember.status !== 'stopped') {
          this.enqueueMemberWakeup(taskId, memberId, pendingHop, 1);
        }
      }
    }
  }

  private finalizeMemberStatus(
    taskId: string,
    member: CrewMember,
    node: TaskNode,
    status: CrewMemberStatus,
    bubble: string,
    patch: { sessionId?: string | null; lastReadMsgSeq?: number },
  ): void {
    const now = Date.now();
    const updatedMember =
      this.deps.repos.updateCrewMember(member.id, {
        status,
        ...(patch.sessionId === undefined ? {} : { sessionId: patch.sessionId }),
        ...(patch.lastReadMsgSeq === undefined ? {} : { lastReadMsgSeq: patch.lastReadMsgSeq }),
        updatedAt: now,
      }) ?? member;

    this.deps.repos.updateNode(node.id, {
      status: status === 'waiting' ? 'done' : status === 'paused_quota' ? 'paused_quota' : 'stopped',
      ...(patch.sessionId === undefined ? {} : { sessionId: patch.sessionId }),
      endedAt: now,
      bubble,
    });
    this.publishCrewUpdated(taskId, updatedMember, `@${member.handle}: ${bubble}`);
  }

  private postSystemWarning(taskId: string, content: string): void {
    const members = this.deps.repos.listCrewMembers(taskId);
    const mentions = extractMentions(content, members);
    const msg = this.deps.repos.createTeamMessage({
      taskId,
      senderType: 'system',
      senderHandle: 'system',
      content,
      mentions,
      planId: null,
      hopCount: 0,
    });
    this.publishBoardMessage(msg);
  }

  private buildMemberPrompt(input: {
    task: Task;
    member: CrewMember;
    roomMembers: readonly CrewMember[];
    unreadMessages: readonly TeamMessage[];
    activePlan: TaskPlan | undefined;
    executionCwd: string;
    repoAlias: string;
    isFirstTurn: boolean;
    skillContext: string;
  }): string {
    const lines: string[] = [
      `你是 CrewDesk 研发团队群聊中的成员 @${input.member.handle}（${input.member.displayName}）。`,
      `当前工作目录: ${input.executionCwd}（对应仓库别名: ${input.repoAlias}）。`,
      input.member.writable
        ? '你的权限为「可写代码」，按需直接修改代码或运行检查；严禁自动执行 git commit 或 git push。'
        : '你的权限为「只读架构/审阅顾问」，严禁修改任何工作区文件。',
    ];

    if (input.isFirstTurn) {
      if (input.member.systemPrompt.trim().length > 0) {
        lines.push('', '【你的职责设定】', input.member.systemPrompt.trim());
      }
      if (input.skillContext.length > 0) {
        lines.push('', '【引用规范 / Skill 文档】', input.skillContext);
      }
      lines.push(
        '',
        '【同组队友名册（如需协作可在回复末尾 @对应代号）】',
        ...input.roomMembers.map(
          (m) => `- @${m.handle} (${m.displayName}, 仓库=${m.repoAlias}, ${m.writable ? '可写' : '只读'})`,
        ),
      );
    }

    if (input.activePlan !== undefined) {
      lines.push(
        '',
        `【当前主设计文档 PLAN.md】#${input.activePlan.seq} ${input.activePlan.title}`,
        `文件路径: ${input.activePlan.markdownPath}`,
      );
    }

    lines.push('', '【自上次回复以来的群聊增量消息】');
    for (const msg of input.unreadMessages) {
      const planNote = msg.planId !== null ? ` [关联 PlanID: ${msg.planId}]` : '';
      lines.push(`[#${msg.seq}] @${msg.senderHandle}${planNote}: ${msg.content}`);
    }

    lines.push(
      '',
      '【回复要求】',
      '1. 直接在正文给出面向团队的高信噪比结论，尽量精炼明确；',
      '2. 若需让某位队友接力跟进，在回复中显式写出 `@队友代号`；不需要队友接力时不要随意 `@`，等待 @human 决策即可；',
      '3. 若要产出或修订正式工程计划，请在回复中包含 ```markdown crewdesk-plan ... ``` 代码块（修订现有方案可写 ```markdown crewdesk-plan planId=<id>）。',
    );

    if (this.boardBaseUrl !== null) {
      lines.push(
        '',
        '【执行中实时群聊网关 `crewdesk-say`】',
        '若你在执行代码或命令中途需要立即同步结论，或向同组队友发问并等待回复后再继续，可直接运行内置命令：',
        '- 同步广播或接力：`crewdesk-say --to @队友代号 "消息内容"`',
        '- 提问并阻塞等待对方回复后再继续：`crewdesk-say --to @队友代号 --wait "需要确认的问题"`',
        '- 仅向群聊广播进展：`crewdesk-say "进展说明"`（遇阻塞需要人类介入时可 `--to @human`）。',
      );
    }

    return lines.join('\n');
  }

  /**
   * 阶段 2 切片 MA-2-03：将群聊共创的 `PLAN.md` 一键转入工作流模式审批与 DAG 执行。
   *
   * 若草稿尚未携带结构化 `manifest`，先唤醒 `@boss`（或任务默认引擎）以 `plan` 模式读取该
   * `PLAN.md` 提取调度清单，再无缝切至 `workflow` 子模式并置为 `awaiting_approval`（或直接审批开工）。
   */
  async dispatchPlanToWorkflow(
    taskId: string,
    planId: string,
    req: DispatchPlanToWorkflowRequest = {},
  ): Promise<{ task: Task; plan: TaskPlan }> {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }
    if (this.deps.multiOrchestrator.isRunning(taskId)) {
      throw new TaskBusyError(taskId);
    }

    let plan = this.deps.repos.getTaskPlan(planId);
    if (plan === undefined || plan.taskId !== taskId) {
      throw new TaskPlanNotFoundError(planId);
    }

    await this.pauseAll(taskId);

    const project = this.getTaskProject(task);
    const defaultConfig: MultiAgentConfig =
      task.multiAgentConfig ?? buildDefaultMultiAgentConfig(task, this.deps.repos.listEngines());

    let bossPlan: BossPlan | null = manifestToBossPlan(plan);
    if (bossPlan === null) {
      const extracted = await this.extractManifestWithBoss(task, project, plan, defaultConfig);
      bossPlan = extracted.bossPlan;
      plan = this.deps.multiOrchestrator.planManager.updatePlan(taskId, plan.id, {
        manifest: extracted.manifest,
        setActive: true,
      });
    } else {
      plan = this.deps.multiOrchestrator.planManager.updatePlan(taskId, plan.id, {
        setActive: true,
      });
    }

    const updatedTask =
      this.deps.repos.updateTask(taskId, {
        orchestrationMode: 'multi',
        teamSubMode: 'workflow',
        multiAgentConfig: defaultConfig,
        activePlanId: plan.id,
        plan: bossPlan,
        status: 'awaiting_approval',
        updatedAt: Date.now(),
      }) ?? task;

    this.deps.eventBus.publish({
      taskId,
      nodeId: 'system',
      agentId: 'board-dispatch',
      type: 'task.status_changed',
      summary: `方案 #${plan.seq} 已转入工作流待审批`,
      payload: {
        status: 'awaiting_approval',
        teamSubMode: 'workflow',
        planId: plan.id,
      },
    });
    this.deps.eventBus.publish({
      taskId,
      nodeId: 'system',
      agentId: 'board-dispatch',
      type: 'plan.ready',
      summary: `工作流调度方案已就绪：${bossPlan.goalSummary}`,
      payload: { plan: bossPlan, planId: plan.id },
    });

    if (req.autoApprove === true && bossPlan.intent === 'orchestrate') {
      const assignments: Record<string, { engineId: string }> = {};
      for (const sub of bossPlan.subtasks) {
        const byRole = this.deps.repos.getEngine(sub.assignedRole);
        const byMember = this.deps.repos.getCrewMemberByHandle(taskId, sub.assignedRole);
        const resolvedEngineId =
          byRole?.id ?? byMember?.engineId ?? defaultConfig.workerEngineIds[0] ?? task.defaultEngineId;
        assignments[sub.id] = { engineId: resolvedEngineId };
      }
      const approved = await this.deps.multiOrchestrator.approvePlan(taskId, {
        action: 'approve',
        subtaskAssignments: assignments,
      });
      const freshPlan = this.deps.repos.getTaskPlan(plan.id) ?? plan;
      return { task: approved.task, plan: freshPlan };
    }

    return { task: updatedTask, plan };
  }

  private async extractManifestWithBoss(
    task: Task,
    project: Project | undefined,
    plan: TaskPlan,
    config: MultiAgentConfig,
  ): Promise<{ bossPlan: BossPlan; manifest: NonNullable<TaskPlan['manifest']> }> {
    const bossMember = this.deps.repos.getCrewMemberByHandle(task.id, 'boss');
    const bossEngineId = bossMember?.engineId ?? config.bossEngineId;
    const engine = this.deps.repos.getEngine(bossEngineId);
    if (engine === undefined) {
      throw new EngineNotFoundError(bossEngineId);
    }
    const adapter = this.deps.registry.get(engine.adapterType);
    if (adapter === undefined) {
      throw new AdapterNotAvailableError(engine.adapterType);
    }

    const repoAliases = ['primary', ...(project?.secondaryRepos ?? []).map((r) => r.alias)];
    const extractPrompt = [
      '请把下面这份由团队群聊共创完成的工程 PLAN.md 转换为工作流模式可执行的结构化 BossPlan 调度清单。',
      '',
      `目标计划文件路径: ${plan.markdownPath}`,
      `可用仓库别名（repoAlias 只能从中选择）: ${repoAliases.join(', ')}`,
      '',
      '【PLAN.md 正文】',
      plan.markdownContent,
      '',
      '【强约束】',
      '1. intent 必须为 "orchestrate"，subtasks 至少包含 1 个可执行切片；',
      '2. 每个切片尽量填写 verifyCommands（真实校验命令）与 planSection（对应章节标题）；',
      '3. 只输出一个 ```json crewdesk-manifest ... ``` 代码块，不要修改任何代码文件。',
    ].join('\n');

    let lastError = '';
    const controller = new AbortController();

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const prompt =
        attempt === 1
          ? extractPrompt
          : `${extractPrompt}\n\n【上一次输出解析失败，请严格修复 JSON 字段后重新输出】\n${lastError}`;

      const result = await adapter.run({
        taskId: task.id,
        nodeId: 'board-dispatch',
        agentId: engine.id,
        cwd: task.worktreePath ?? task.targetDir,
        prompt,
        binaryPath: engine.binaryPath,
        model: bossMember?.model ?? config.bossModel ?? engine.defaultModel,
        sessionId: bossMember?.sessionId ?? undefined,
        sessionDir: engine.adapterType === 'pi' ? getCrewDeskPiSessionDir() : undefined,
        extraArgs: engine.extraArgs,
        executionMode: 'plan',
        signal: controller.signal,
        onEvent: () => undefined,
      });

      if (result.exitCode !== 0) {
        throw new PlanValidationError(
          result.errorMessage ?? `Boss 提取调度清单失败 (exit=${result.exitCode})`,
        );
      }

      try {
        const parsed = parseBossOutputWithMarkdown(result.finalText, { forceOrchestrate: true });
        return {
          bossPlan: parsed.plan,
          manifest: {
            complexity: parsed.plan.complexity,
            skipReview: parsed.plan.skipReview,
            subtasks: parsed.plan.subtasks.map((sub) => ({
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
            acceptanceCriteria: parsed.plan.acceptanceCriteria,
          },
        };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    throw new PlanValidationError(`无法从群聊 PLAN.md 提取合法调度清单: ${lastError}`);
  }
}
