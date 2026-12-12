import type {
  CrewMember,
  MultiAgentConfig,
  NodeRole,
  NormalizedEvent,
  Task,
  TaskNode,
  TeamMessage,
} from '@crewdesk/shared';

export type AgentActivity =
  | 'idle'
  | 'waiting'
  | 'thinking'
  | 'typing'
  | 'running_cmd'
  | 'planning'
  | 'dispatching'
  | 'supervising'
  | 'merging'
  | 'awaiting_approval'
  | 'reviewing'
  | 'stamp_pass'
  | 'stamp_reject'
  | 'celebrating'
  | 'failed'
  | 'quota'
  | 'stopped';

export interface LiveBubble {
  kind: 'cmd' | 'say' | 'think' | 'tool' | 'error' | 'done' | 'warn';
  text: string;
  at: number;
}

export interface DeskSlot {
  id: string;
  role: NodeRole;
  engineId: string;
  node: TaskNode | null;
  standbyLabel?: string;
  handleBadge?: string;
  /** 百分比横坐标（8..92），用于场景绝对定位与纸飞机特效轨迹计算。 */
  xPct: number;
  /** 百分比纵坐标（36..78）。 */
  yPct: number;
}

const DISPATCH_WINDOW_MS = 2200;
const CELEBRATE_WINDOW_MS = 3500;
const BUBBLE_MAX_CHARS = 40;

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** 去除常见 Markdown 标记并压成单行，避免气泡里出现 **、`、# 等符号噪音。 */
function stripMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text: string, maxChars = BUBBLE_MAX_CHARS): string {
  const clean = stripMarkdown(text);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function isCommandTool(event: NormalizedEvent): boolean {
  const tool = asString(event.payload?.tool)?.toLowerCase() ?? '';
  return tool === 'bash' || tool === 'command_execution' || tool === 'run_command' || tool === 'shell';
}

/**
 * 根据任务状态、节点状态以及该节点最近的 SSE 事件，推导像素小人当前动作。
 *
 * 为什么用纯函数而非在组件内拼凑 if/else：
 * - 状态与动画的映射有 15+ 种组合，集中成纯函数便于单测锁定边界，
 *   也保证场景动画与纸飞机/印章等联动逻辑共享同一套判断标准。
 */
export function deriveAgentActivity(
  task: Task,
  node: TaskNode,
  recentEvents: NormalizedEvent[],
  now: number = Date.now(),
): AgentActivity {
  if (node.status === 'failed') return 'failed';
  if (node.status === 'paused_quota') return 'quota';
  if (node.status === 'stopped') return 'stopped';
  if (node.status === 'pending') return 'waiting';

  const nodeEvents = recentEvents.filter((event) => event.nodeId === node.id);
  const lastEvent = nodeEvents[nodeEvents.length - 1];

  // Boss 角色：规划 / 待审批 / 刚批准派单 / 合并 / 巡视
  if (node.role === 'boss') {
    const approvedEvent = [...recentEvents].reverse().find((event) => event.type === 'plan.approved');
    if (approvedEvent !== undefined && now - approvedEvent.timestamp <= DISPATCH_WINDOW_MS) {
      return 'dispatching';
    }
    if (task.status === 'awaiting_approval') return 'awaiting_approval';
    if (task.status === 'merging') return 'merging';
    if (node.status === 'working' || task.status === 'planning') return 'planning';
    if (task.status === 'running' || task.status === 'reviewing') return 'supervising';
    if (task.status === 'completed') return 'celebrating';
    return 'idle';
  }

  // Reviewer 角色：放大镜查 Bug / 盖 PASS 或修改章
  if (node.role === 'reviewer') {
    if (node.status === 'working') return 'reviewing';
    if (task.reviewResult !== null) {
      return task.reviewResult.verdict === 'PASS' ? 'stamp_pass' : 'stamp_reject';
    }
    return node.status === 'done' ? 'celebrating' : 'idle';
  }

  // Worker / Single 角色：执行命令 / 思考 / 敲键盘 / 刚完工庆祝 / 待机
  if (node.status === 'working') {
    if (lastEvent !== undefined) {
      if (lastEvent.type === 'node.tool_call' && isCommandTool(lastEvent)) {
        return 'running_cmd';
      }
      if (lastEvent.type === 'node.thinking') {
        return 'thinking';
      }
    }
    return 'typing';
  }

  if (node.status === 'done') {
    if (node.endedAt !== null && now - node.endedAt <= CELEBRATE_WINDOW_MS) {
      return 'celebrating';
    }
    return task.status === 'completed' ? 'celebrating' : 'idle';
  }

  return 'idle';
}

/**
 * 从节点 SSE 事件流中提取桌宠小气泡最值得看的一句话。
 *
 * 优先级（从最近事件倒序扫描）：
 * 1. 失败 / 限流告警（最高优，保证卡点一眼可见）
 * 2. 正在执行的命令或工具调用
 * 3. 正在流式输出的文本 / 最终回复
 * 4. 思考中 / 步骤摘要
 */
export function deriveLiveBubble(events: NormalizedEvent[], nodeId: string): LiveBubble | null {
  const nodeEvents = events.filter((event) => event.nodeId === nodeId);
  if (nodeEvents.length === 0) return null;

  // 先检查末尾事件，按实时状态优先呈现
  for (let i = nodeEvents.length - 1; i >= 0; i -= 1) {
    const event = nodeEvents[i];
    if (event === undefined) continue;

    if (event.type === 'node.failed') {
      const msg = asString(event.payload?.errorMessage) ?? event.summary;
      return { kind: 'error', text: truncateText(msg || '执行失败'), at: event.timestamp };
    }
    if (event.type === 'node.quota_exceeded') {
      return { kind: 'warn', text: truncateText(event.summary || '额度不足'), at: event.timestamp };
    }
    if (event.type === 'node.stopped') {
      return { kind: 'warn', text: '已停止', at: event.timestamp };
    }
    if (event.type === 'node.completed') {
      const finalText = asString(event.payload?.finalText) ?? event.summary;
      return { kind: 'done', text: truncateText(finalText || '已完成'), at: event.timestamp };
    }
    if (event.type === 'node.tool_call') {
      if (isCommandTool(event)) {
        const cmd = asString(event.payload?.command) ?? asString(event.payload?.param) ?? event.summary;
        return { kind: 'cmd', text: truncateText(cmd), at: event.timestamp };
      }
      const param = asString(event.payload?.path) ?? asString(event.payload?.param) ?? event.summary;
      return { kind: 'tool', text: truncateText(param), at: event.timestamp };
    }
    if (event.type === 'node.text_delta') {
      // 往前合并连续的 text_delta 尾部，避免气泡里只剩 1-2 个零散 token
      let combined = '';
      for (let j = i; j >= 0 && combined.length < 80; j -= 1) {
        const prev = nodeEvents[j];
        if (prev === undefined || prev.type !== 'node.text_delta') break;
        const delta = asString(prev.payload?.delta) ?? prev.summary;
        combined = delta + combined;
      }
      const trimmed = stripMarkdown(combined);
      if (trimmed.length > 0) {
        const tail = trimmed.length > BUBBLE_MAX_CHARS ? `…${trimmed.slice(-(BUBBLE_MAX_CHARS - 1))}` : trimmed;
        return { kind: 'say', text: tail, at: event.timestamp };
      }
    }
    if (event.type === 'node.thinking') {
      return { kind: 'think', text: '思考中…', at: event.timestamp };
    }
    if (event.type === 'node.step' || event.type === 'node.started') {
      const text = truncateText(event.summary);
      if (text.length > 0) {
        return { kind: 'tool', text, at: event.timestamp };
      }
    }
  }

  return null;
}

const ROLE_ORDER: Record<NodeRole, number> = {
  boss: 0,
  worker: 1,
  reviewer: 2,
  single: 3,
};

/**
 * 计算办公室工位坐标：
 * - Boss 固定在左侧角落办公室（x ≈ 14%）
 * - Reviewer 固定在右侧审阅台（x ≈ 86%）
 * - Workers 居中均匀分布；超过 3 人自动分成两排，保证互不重叠。
 */
export function computeOfficeLayout(
  nodes: TaskNode[],
  config: MultiAgentConfig | null,
): DeskSlot[] {
  const multiNodesAll = nodes.filter((node) => node.role !== 'single');

  // 多轮协作时只把最新一轮（最后一个 boss 节点起）的角色摆上办公室舞台，避免历史工位无限堆积。
  let lastBossIdx = -1;
  for (let idx = multiNodesAll.length - 1; idx >= 0; idx -= 1) {
    if (multiNodesAll[idx]?.role === 'boss') {
      lastBossIdx = idx;
      break;
    }
  }
  const latestCohort = lastBossIdx >= 0 ? multiNodesAll.slice(lastBossIdx) : multiNodesAll;

  const multiNodes = [...latestCohort].sort((a, b) => {
    const diff = ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
    if (diff !== 0) return diff;
    return (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER);
  });

  // 尚无真实多 Agent 节点时，按编队配置摆放待命工位
  if (multiNodes.length === 0) {
    if (config === null) return [];
    const slots: DeskSlot[] = [
      {
        id: 'standby-boss',
        role: 'boss',
        engineId: config.bossEngineId,
        node: null,
        standbyLabel: 'Boss',
        xPct: 16,
        yPct: 58,
      },
    ];
    const workerCount = config.workerEngineIds.length;
    config.workerEngineIds.forEach((engineId, idx) => {
      const step = workerCount === 1 ? 0 : (idx / (workerCount - 1)) * 34 - 17;
      slots.push({
        id: `standby-worker-${idx}`,
        role: 'worker',
        engineId,
        node: null,
        standbyLabel: `Worker #${idx + 1}`,
        xPct: 50 + step,
        yPct: 60,
      });
    });
    slots.push({
      id: 'standby-reviewer',
      role: 'reviewer',
      engineId: config.reviewerEngineId,
      node: null,
      standbyLabel: 'Reviewer',
      xPct: 84,
      yPct: 58,
    });
    return slots;
  }

  const bosses = multiNodes.filter((n) => n.role === 'boss');
  const workers = multiNodes.filter((n) => n.role === 'worker');
  const reviewers = multiNodes.filter((n) => n.role === 'reviewer');

  const slots: DeskSlot[] = [];

  bosses.forEach((node, idx) => {
    slots.push({
      id: node.id,
      role: 'boss',
      engineId: node.engineId,
      node,
      xPct: 14,
      yPct: bosses.length === 1 ? 58 : 44 + idx * 24,
    });
  });

  // 中间工位区 x ∈ [34, 66]，超 3 人自动分两排
  const perRow = workers.length > 3 ? Math.ceil(workers.length / 2) : Math.max(1, workers.length);
  workers.forEach((node, idx) => {
    const row = Math.floor(idx / perRow);
    const col = idx % perRow;
    const colsInRow = row === 0 ? Math.min(perRow, workers.length) : workers.length - perRow;
    const xPct = colsInRow === 1 ? 50 : 34 + (col / (colsInRow - 1)) * 32;
    const yPct = workers.length > 3 ? (row === 0 ? 44 : 74) : 60;
    slots.push({
      id: node.id,
      role: 'worker',
      engineId: node.engineId,
      node,
      xPct,
      yPct,
    });
  });

  reviewers.forEach((node, idx) => {
    slots.push({
      id: node.id,
      role: 'reviewer',
      engineId: node.engineId,
      node,
      xPct: 86,
      yPct: reviewers.length === 1 ? 58 : 44 + idx * 24,
    });
  });

  return slots;
}

/**
 * 为群聊模式计算持久化成员工位布局：
 * - `@boss` / 只读规划者靠左（x ≈ 14%）
 * - 审阅者靠右（x ≈ 86%）
 * - 其余开发协作者居中均匀分布（超 3 人自动分两排）
 */
export function computeGroupChatLayout(
  members: readonly CrewMember[],
  nodes: readonly TaskNode[],
): DeskSlot[] {
  if (members.length === 0) return [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  const inferRole = (m: CrewMember): NodeRole => {
    const h = m.handle.toLowerCase();
    if (h.includes('boss') || h.includes('arch') || h.includes('lead')) return 'boss';
    if (!m.writable || h.includes('review')) return 'reviewer';
    return 'worker';
  };

  const bosses: CrewMember[] = [];
  const builders: CrewMember[] = [];
  const reviewers: CrewMember[] = [];

  for (const member of members) {
    const role = inferRole(member);
    if (role === 'boss') bosses.push(member);
    else if (role === 'reviewer') reviewers.push(member);
    else builders.push(member);
  }

  const slots: DeskSlot[] = [];
  const toNode = (m: CrewMember): TaskNode | null => nodeById.get(`crew:${m.id}`) ?? null;

  bosses.forEach((m, idx) => {
    slots.push({
      id: m.id,
      role: 'boss',
      engineId: m.engineId,
      node: toNode(m),
      standbyLabel: m.displayName,
      handleBadge: `@${m.handle}`,
      xPct: 14,
      yPct: bosses.length === 1 ? 58 : 44 + idx * 24,
    });
  });

  const perRow = builders.length > 3 ? Math.ceil(builders.length / 2) : Math.max(1, builders.length);
  builders.forEach((m, idx) => {
    const row = Math.floor(idx / perRow);
    const col = idx % perRow;
    const colsInRow = row === 0 ? Math.min(perRow, builders.length) : builders.length - perRow;
    const xPct = colsInRow === 1 ? 50 : 34 + (col / (colsInRow - 1)) * 32;
    const yPct = builders.length > 3 ? (row === 0 ? 44 : 74) : 60;
    slots.push({
      id: m.id,
      role: 'worker',
      engineId: m.engineId,
      node: toNode(m),
      standbyLabel: m.displayName,
      handleBadge: `@${m.handle}`,
      xPct,
      yPct,
    });
  });

  reviewers.forEach((m, idx) => {
    slots.push({
      id: m.id,
      role: 'reviewer',
      engineId: m.engineId,
      node: toNode(m),
      standbyLabel: m.displayName,
      handleBadge: `@${m.handle}`,
      xPct: 86,
      yPct: reviewers.length === 1 ? 58 : 44 + idx * 24,
    });
  });

  return slots;
}

const CREW_CHAT_BUBBLE_WINDOW_MS = 45_000;

/**
 * 推导群聊常驻成员工位动画状态：
 * - 工作中优先依据伴生节点事件流区分敲代码 / 跑命令 / 思考；
 * - 未被 `@` 或已完成当前轮次回复则稳态回到 `idle` / `stopped`，不错误显示 workflow 的庆祝跳跃。
 */
export function deriveCrewMemberActivity(
  task: Task,
  member: CrewMember,
  node: TaskNode | null,
  events: NormalizedEvent[],
  now = Date.now(),
): AgentActivity {
  if (member.status === 'stopped') return 'stopped';
  if (member.status === 'waiting') return 'idle';
  if (node !== null) {
    return deriveAgentActivity(task, { ...node, status: 'working' }, events, now);
  }
  return 'thinking';
}

/**
 * 推导群聊常驻工位实时气泡：
 * 1. 成员正在运行命令 / 工具 / 报错时，优先复用实时事件气泡让用户一眼看到卡点；
 * 2. 其余时间回显该成员最近 45 秒内往共享消息板发送的高信噪比发言摘要。
 */
export function deriveCrewLiveBubble(
  member: CrewMember,
  node: TaskNode | null,
  events: NormalizedEvent[],
  boardMessages: readonly TeamMessage[],
  now = Date.now(),
): LiveBubble | null {
  if (member.status === 'working' && node !== null) {
    const live = deriveLiveBubble(events, node.id);
    if (live !== null && (live.kind === 'cmd' || live.kind === 'tool' || live.kind === 'error')) {
      return live;
    }
  }

  const handleLower = member.handle.trim().toLowerCase();
  for (let i = boardMessages.length - 1; i >= 0; i -= 1) {
    const msg = boardMessages[i];
    if (msg === undefined || msg.senderType !== 'member') continue;
    if (msg.senderHandle.trim().toLowerCase() !== handleLower) continue;
    if (now - msg.createdAt > CREW_CHAT_BUBBLE_WINDOW_MS) break;
    const summary = truncateText(stripMarkdown(msg.content));
    if (summary.length > 0) {
      return { kind: 'say', text: summary, at: msg.createdAt };
    }
  }

  if (member.status === 'working' && node !== null) {
    return deriveLiveBubble(events, node.id);
  }
  return null;
}
