import os from 'node:os';
import path from 'node:path';

import type {
  DiffSnapshot,
  NormalizedEvent,
  Task,
  TaskNode,
} from '@crewdesk/shared';

import type { CrewRepositories } from '../db/repositories.js';
import { computeDiffSnapshot } from '../git/diffWatcher.js';

const CONTEXT_BUDGET_CHARS = 2800;
const MAX_INCREMENTAL_TURNS = 8;
const MAX_DETAILED_RECENT_TURNS = 2;

export interface TurnContextResult {
  /** 同 (taskId, role, engineId) 可复用的原生 CLI 会话 ID；跨引擎绝不透传。 */
  inheritedSessionId?: string;
  /** 最终下发给适配器的提示词：同引擎无插队时原样返回，否则前置高信噪比摘要。 */
  prompt: string;
}

export interface ResolveTurnContextParams {
  repos: CrewRepositories;
  task: Task;
  role: 'single' | 'boss';
  engineId: string;
  userPrompt: string;
  /** 当前刚创建的节点 id：扫描历史节点与事件时需排除自身。 */
  currentNodeId: string;
  /** 可选外部注入 Diff（方便单测传入夹具，避免依赖真实 git 仓库）。 */
  diffOverride?: DiffSnapshot;
}

interface TurnDigest {
  roundIndex: number;
  label: string;
  intent: string;
  touchedFiles: string[];
  commands: string[];
  conclusion: string;
}

/** 获取 CrewDesk 专用 Pi 会话存储目录，隔离用户全局 ~/.pi/agent/sessions。 */
export function getCrewDeskPiSessionDir(): string {
  return process.env.CREWDESK_PI_SESSION_DIR ?? path.join(os.homedir(), '.crewdesk', 'pi-sessions');
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** 清理 Markdown 代码围栏与多余装饰，只保留高密度自然语言要点。 */
function condenseProse(raw: string, maxChars: number): string {
  const withoutCodeBlocks = raw.replace(/```[\s\S]*?```/g, ' [代码片段已省略] ');
  const cleaned = withoutCodeBlocks
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  // 若文本较长，各保留开头结论与结尾收束，避免信息截断在半截。
  const headLen = Math.floor(maxChars * 0.62);
  const tailLen = maxChars - headLen - 3;
  if (tailLen <= 16) {
    return `${cleaned.slice(0, maxChars - 1)}…`;
  }
  return `${cleaned.slice(0, headLen)} … ${cleaned.slice(-tailLen)}`;
}

function isWriteTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return (
    lower === 'write' ||
    lower === 'write_file' ||
    lower === 'edit' ||
    lower === 'edit_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content'
  );
}

function isCommandTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return (
    lower === 'bash' ||
    lower === 'command_execution' ||
    lower === 'run_command' ||
    lower === 'shell'
  );
}

function extractToolActions(events: NormalizedEvent[]): { touchedFiles: string[]; commands: string[] } {
  const files = new Set<string>();
  const commandByCallId = new Map<string, { cmd: string; status?: string }>();
  const commandList: Array<{ cmd: string; status?: string }> = [];

  for (const ev of events) {
    if (ev.type === 'node.tool_call') {
      const tool = asString(ev.payload?.tool) ?? '';
      if (isWriteTool(tool)) {
        const filePath = asString(ev.payload?.path) ?? asString(ev.payload?.param);
        if (filePath !== undefined && filePath.trim().length > 0) {
          files.add(filePath.trim());
        }
      } else if (isCommandTool(tool)) {
        const rawCmd = asString(ev.payload?.command) ?? asString(ev.payload?.param) ?? ev.summary;
        const shortCmd = condenseProse(rawCmd, 56);
        const callId = asString(ev.payload?.toolCallId) ?? asString(ev.payload?.toolUseId);
        const entry = { cmd: shortCmd };
        commandList.push(entry);
        if (callId !== undefined) {
          commandByCallId.set(callId, entry);
        }
      }
    } else if (ev.type === 'node.tool_result') {
      const callId = asString(ev.payload?.toolCallId) ?? asString(ev.payload?.toolUseId);
      const isErr = ev.payload?.isError === true;
      if (callId !== undefined) {
        const matched = commandByCallId.get(callId);
        if (matched !== undefined) {
          matched.status = isErr ? '失败' : '通过';
        }
      }
    }
  }

  return {
    touchedFiles: Array.from(files).slice(0, 8),
    commands: commandList.slice(0, 4).map((item) => (item.status ? `${item.cmd}(${item.status})` : item.cmd)),
  };
}

function extractNodeReply(nodeEvents: NormalizedEvent[], fallbackBubble: string): string {
  const completed = [...nodeEvents].reverse().find((ev) => ev.type === 'node.completed');
  const finalText = asString(completed?.payload?.finalText);
  if (finalText !== undefined && finalText.trim().length > 0) {
    return finalText;
  }
  const deltas = nodeEvents
    .filter((ev) => ev.type === 'node.text_delta')
    .map((ev) => asString(ev.payload?.delta) ?? ev.summary)
    .join('');
  if (deltas.trim().length > 0) return deltas;
  return completed?.summary ?? fallbackBubble;
}

function buildIncrementalDigests(
  nodes: TaskNode[],
  events: NormalizedEvent[],
  lastSeenSeq: number,
  currentNodeId: string,
): TurnDigest[] {
  const priorNodes = nodes.filter((n) => n.id !== currentNodeId);
  if (priorNodes.length === 0) return [];

  const eventsByNode = new Map<string, NormalizedEvent[]>();
  const userMsgByNode = new Map<string, NormalizedEvent>();
  const maxSeqByNode = new Map<string, number>();

  for (const ev of events) {
    if (ev.nodeId === currentNodeId) continue;
    const prevMax = maxSeqByNode.get(ev.nodeId) ?? 0;
    if (ev.seq > prevMax) maxSeqByNode.set(ev.nodeId, ev.seq);

    if (ev.type === 'user.message') {
      if (!userMsgByNode.has(ev.nodeId)) userMsgByNode.set(ev.nodeId, ev);
      continue;
    }
    const bucket = eventsByNode.get(ev.nodeId) ?? [];
    bucket.push(ev);
    eventsByNode.set(ev.nodeId, bucket);
  }

  // 把时序上的节点整理为逻辑轮次：single 独立成轮；boss + 其后的 worker/reviewer 合并为一个团队轮次。
  const digests: TurnDigest[] = [];
  let roundCounter = 0;
  let i = 0;

  while (i < priorNodes.length) {
    const node = priorNodes[i]!;
    if (node.role === 'single') {
      roundCounter += 1;
      const nodeEvents = eventsByNode.get(node.id) ?? [];
      const userEv = userMsgByNode.get(node.id);
      const maxSeq = Math.max(maxSeqByNode.get(node.id) ?? 0, userEv?.seq ?? 0);
      if (maxSeq > lastSeenSeq) {
        const actions = extractToolActions(nodeEvents);
        const intentRaw = asString(userEv?.payload?.content) ?? userEv?.summary ?? '';
        const replyRaw = extractNodeReply(nodeEvents, node.bubble);
        digests.push({
          roundIndex: roundCounter,
          label: `单人·${node.engineId}`,
          intent: condenseProse(intentRaw, 100),
          touchedFiles: actions.touchedFiles,
          commands: actions.commands,
          conclusion: condenseProse(replyRaw, 150),
        });
      }
      i += 1;
      continue;
    }

    if (node.role === 'boss') {
      roundCounter += 1;
      const groupNodes: TaskNode[] = [node];
      let j = i + 1;
      while (j < priorNodes.length && (priorNodes[j]!.role === 'worker' || priorNodes[j]!.role === 'reviewer')) {
        groupNodes.push(priorNodes[j]!);
        j += 1;
      }

      const bossEvents = eventsByNode.get(node.id) ?? [];
      const userEv = userMsgByNode.get(node.id);
      const groupEvents = groupNodes.flatMap((n) => eventsByNode.get(n.id) ?? []);
      const maxSeq = Math.max(
        userEv?.seq ?? 0,
        ...groupNodes.map((n) => maxSeqByNode.get(n.id) ?? 0),
      );

      if (maxSeq > lastSeenSeq) {
        const bossCompleted = [...bossEvents].reverse().find((ev) => ev.type === 'node.completed');
        const isDirect = bossCompleted?.payload?.directReply === true;
        const intentRaw = asString(userEv?.payload?.content) ?? userEv?.summary ?? node.brief;

        if (isDirect) {
          const replyRaw = extractNodeReply(bossEvents, node.bubble);
          digests.push({
            roundIndex: roundCounter,
            label: `团队直答·Boss/${node.engineId}`,
            intent: condenseProse(intentRaw, 100),
            touchedFiles: [],
            commands: [],
            conclusion: condenseProse(replyRaw, 150),
          });
        } else {
          const actions = extractToolActions(groupEvents);
          const reviewerNode = [...groupNodes].reverse().find((n) => n.role === 'reviewer');
          const reviewerReply = reviewerNode
            ? extractNodeReply(eventsByNode.get(reviewerNode.id) ?? [], reviewerNode.bubble)
            : '';
          const bossPlanSummary =
            typeof bossCompleted?.payload?.plan === 'object' && bossCompleted.payload.plan !== null
              ? asString((bossCompleted.payload.plan as Record<string, unknown>).goalSummary)
              : undefined;
          const conclusionText = reviewerReply || bossPlanSummary || node.bubble;

          digests.push({
            roundIndex: roundCounter,
            label: `团队协作·Boss/${node.engineId}`,
            intent: condenseProse(intentRaw, 100),
            touchedFiles: actions.touchedFiles,
            commands: actions.commands,
            conclusion: condenseProse(conclusionText, 150),
          });
        }
      }

      i = j;
      continue;
    }

    // 孤立的历史 worker/reviewer 兜底归集
    roundCounter += 1;
    const nodeEvents = eventsByNode.get(node.id) ?? [];
    const maxSeq = maxSeqByNode.get(node.id) ?? 0;
    if (maxSeq > lastSeenSeq) {
      const actions = extractToolActions(nodeEvents);
      digests.push({
        roundIndex: roundCounter,
        label: `${node.role}·${node.engineId}`,
        intent: condenseProse(node.brief, 100),
        touchedFiles: actions.touchedFiles,
        commands: actions.commands,
        conclusion: condenseProse(extractNodeReply(nodeEvents, node.bubble), 150),
      });
    }
    i += 1;
  }

  return digests.slice(-MAX_INCREMENTAL_TURNS);
}

function formatDiffSection(diff: DiffSnapshot | undefined): string[] {
  if (diff === undefined) return [];
  if (diff.isGitRepo) {
    if (diff.files.length === 0) return [];
    const shown = diff.files.slice(0, 18).map((f) => `- ${f.path} (+${f.additions}/-${f.deletions}) [${f.status}]`);
    if (diff.files.length > 18) {
      shown.push(`- …其余 ${diff.files.length - 18} 个改动文件`);
    }
    return ['[工作区当前改动]', ...shown];
  }

  const wsFiles = diff.workspaceFiles ?? [];
  if (wsFiles.length === 0) return [];
  const shown = wsFiles.slice(0, 18).map((p) => `- ${p}`);
  if (wsFiles.length > 18) {
    shown.push(`- …其余 ${wsFiles.length - 18} 个文件`);
  }
  return ['[工作区文件清单]', ...shown];
}

function formatPlanAndReviewSection(task: Task): string[] {
  const lines: string[] = [];
  if (task.plan !== null && task.plan.intent !== 'direct_reply') {
    lines.push(`- 当前方案目标: ${condenseProse(task.plan.goalSummary, 140)}`);
  }
  if (task.reviewResult !== null) {
    const r = task.reviewResult;
    lines.push(`- 最新审阅 (${r.verdict} ${r.score}/10): ${condenseProse(r.summary, 140)}`);
    const criticalIssues = r.issues.filter((i) => i.severity === 'error' || i.severity === 'warning').slice(0, 6);
    for (const issue of criticalIssues) {
      lines.push(`  - [${issue.severity}] ${issue.path}: ${condenseProse(issue.message, 100)}`);
    }
  }
  if (lines.length === 0) return [];
  return ['[规划与审阅结论]', ...lines];
}

function formatTurnLine(turn: TurnDigest, detailed: boolean): string {
  const filesStr = turn.touchedFiles.length > 0 ? `改动 ${turn.touchedFiles.join(', ')}` : '';
  const cmdsStr = turn.commands.length > 0 ? `命令 ${turn.commands.join('; ')}` : '';
  const ops = [filesStr, cmdsStr].filter((s) => s.length > 0).join('；');

  if (!detailed) {
    const tail = ops || turn.conclusion || '无显著变更';
    return `- [R${turn.roundIndex}·${turn.label}] ${turn.intent || '(无输入)'} -> ${tail}`;
  }

  const parts = [`[R${turn.roundIndex}·${turn.label}]`];
  if (turn.intent) parts.push(`请求: ${turn.intent}`);
  if (ops) parts.push(`操作: ${ops}`);
  if (turn.conclusion) parts.push(`结论: ${turn.conclusion}`);
  return `- ${parts.join(' | ')}`;
}

/**
 * 解析当前轮次应使用的原生 `sessionId` 与增量化 `<crewdesk_context>`。
 *
 * 为什么不能在切换引擎/模式后直接复用他人 `sessionId` 或盲截文本：
 * - 不同 CLI（pi/codex/claude/agy）会话格式完全不互通，只允许按 `(taskId, role, engineId)` 精确匹配；
 * - 若中间被其他引擎或团队协作插队，只保留原生会话会漏掉最新文件改动与审阅问题；
 * - 因此仅当中间存在跨节点产出或首次使用新引擎时，才注入由工作区实时 Diff + 工具实录 + 去噪摘要构成的高信噪比上下文。
 */
export async function resolveTurnContext(params: ResolveTurnContextParams): Promise<TurnContextResult> {
  const { repos, task, role, engineId, userPrompt, currentNodeId, diffOverride } = params;
  const nodes = repos.listNodes(task.id);
  const events = repos.listEventsAfter(task.id, 0);

  // 1. 严格按 (taskId, role, engineId) 查找最近可续接的原生 sessionId
  let matchingNode: TaskNode | undefined;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const candidate = nodes[index];
    if (
      candidate !== undefined &&
      candidate.id !== currentNodeId &&
      candidate.role === role &&
      candidate.engineId === engineId &&
      candidate.sessionId !== null &&
      candidate.sessionId.length > 0
    ) {
      matchingNode = candidate;
      break;
    }
  }

  const inheritedSessionId = matchingNode?.sessionId ?? undefined;

  let lastSeenSeq = 0;
  if (matchingNode !== undefined) {
    for (const ev of events) {
      if (ev.nodeId === matchingNode.id && ev.seq > lastSeenSeq) {
        lastSeenSeq = ev.seq;
      }
    }
  }

  // 检查自上次同引擎同角色会话后，是否有其他节点发生过实质性产出
  const hasOtherActivityAfter =
    matchingNode !== undefined &&
    events.some(
      (ev) =>
        ev.seq > lastSeenSeq &&
        ev.nodeId !== currentNodeId &&
        ev.nodeId !== matchingNode.id &&
        ev.type !== 'diff.updated' &&
        ev.type !== 'task.status_changed',
    );

  // 同引擎且中间没有任何插队 -> 原生 session 即完整记忆，零额外 Token 开销
  if (inheritedSessionId !== undefined && !hasOtherActivityAfter) {
    return { inheritedSessionId, prompt: userPrompt };
  }

  // 2. 构建高信噪比四层上下文
  const digests = buildIncrementalDigests(nodes, events, lastSeenSeq, currentNodeId);
  const diff = diffOverride ?? (await computeDiffSnapshot(task).catch(() => undefined));

  const diffLines = formatDiffSection(diff);
  const planReviewLines = formatPlanAndReviewSection(task);

  const hasAnySignal = digests.length > 0 || diffLines.length > 0 || planReviewLines.length > 0;
  if (!hasAnySignal) {
    return { inheritedSessionId, prompt: userPrompt };
  }

  const sections: string[] = [];
  if (diffLines.length > 0) sections.push(diffLines.join('\n'));
  if (planReviewLines.length > 0) sections.push(planReviewLines.join('\n'));

  if (digests.length > 0) {
    const detailedStart = Math.max(0, digests.length - MAX_DETAILED_RECENT_TURNS);
    const turnLines = digests.map((turn, idx) => formatTurnLine(turn, idx >= detailedStart));
    sections.push(['[近期增量轮次]', ...turnLines].join('\n'));
  }

  let body = sections.join('\n\n');
  if (body.length > CONTEXT_BUDGET_CHARS) {
    body = `${body.slice(0, CONTEXT_BUDGET_CHARS - 12)}\n…(已按预算裁剪)`;
  }

  const wrappedPrompt =
    `<crewdesk_context note="跨引擎/跨模式增量摘要；最新代码以磁盘工作区文件为准">\n` +
    `${body}\n` +
    `</crewdesk_context>\n\n` +
    userPrompt;

  return {
    inheritedSessionId,
    prompt: wrappedPrompt,
  };
}
