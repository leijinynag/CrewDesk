import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';

import type {
  CrewMember,
  EngineProfile,
  Project,
  Task,
  TaskPlan,
  TeamMessage,
} from '@crewdesk/shared';

import { useStickToBottom } from '../../hooks/useStickToBottom';
import { useCrewStore } from '../../stores/useCrewStore';
import { MarkdownContent } from '../MarkdownContent';
import { PixelAvatar } from '../PixelAvatar';
import { PixelIcon } from '../ui/PixelIcon';

interface GroupChatChannelProps {
  task: Task;
  project: Project | undefined;
  engines: EngineProfile[];
  members: CrewMember[];
  messages: TeamMessage[];
  plans: TaskPlan[];
  openNodeIds: string[];
  maximized: boolean;
  onToggleMaximize: () => void;
  onOpenMemberWindow: (nodeId: string) => void;
}

function memberNodeId(memberId: string): string {
  return `crew:${memberId}`;
}

function formatTime(ts: number): string {
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function extractInlineMentionPreview(
  text: string,
  members: readonly CrewMember[],
): string[] {
  const handles = new Map<string, string>();
  for (const m of members) handles.set(m.handle.toLowerCase(), m.handle);
  const out: string[] = [];
  const seen = new Set<string>();
  const stripped = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
  for (const match of stripped.matchAll(/(?:^|[^\w./-])@([a-zA-Z0-9_-]{1,24})/g)) {
    const raw = (match[1] ?? '').toLowerCase();
    const canonical = handles.get(raw);
    if (canonical !== undefined && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/**
 * 团队群聊主频道（Crew Room）：
 * - 高信噪比共享气泡流（默认隐藏冗长工具调用细节，点击头像/工位可独立查看）；
 * - 顶部成员快捷 `@` 胶囊展示 `waiting / working / paused_quota` 实时状态；
 * - 输入框支持键入 `@` 弹出成员自动补全，并实时提示本次发言将唤醒哪些成员（0 误触广播）。
 */
export function GroupChatChannel({
  task,
  project,
  engines,
  members,
  messages,
  plans,
  openNodeIds,
  maximized,
  onToggleMaximize,
  onOpenMemberWindow,
}: GroupChatChannelProps): ReactElement {
  const postingBoardMessage = useCrewStore((state) => state.postingBoardMessage);
  const dispatchingPlan = useCrewStore((state) => state.dispatchingPlan);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const postBoardMessage = useCrewStore((state) => state.postBoardMessage);
  const addCrewMember = useCrewStore((state) => state.addCrewMember);
  const stopCrewMember = useCrewStore((state) => state.stopCrewMember);
  const openPlansDrawer = useCrewStore((state) => state.openPlansDrawer);
  const dispatchPlanToWorkflow = useCrewStore((state) => state.dispatchPlanToWorkflow);

  const [draft, setDraft] = useState('');
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionAnchor, setMentionAnchor] = useState<number>(0);
  const [activeMentionIdx, setActiveMentionIdx] = useState(0);

  const [showAddMember, setShowAddMember] = useState(false);
  const [newHandle, setNewHandle] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newEngineId, setNewEngineId] = useState(
    () => engines.find((e) => e.status === 'available')?.id ?? engines[0]?.id ?? 'codex',
  );
  const [newRepoAlias, setNewRepoAlias] = useState('primary');
  const [newWritable, setNewWritable] = useState(true);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const { containerRef, hasUnread, scrollToBottom, onScroll } = useStickToBottom(messages.length);

  const engineById = (id: string): EngineProfile | undefined => engines.find((e) => e.id === id);
  const memberByHandle = (handle: string): CrewMember | undefined =>
    members.find((m) => m.handle.toLowerCase() === handle.toLowerCase());
  const planById = (id: string | null): TaskPlan | undefined =>
    id === null ? undefined : plans.find((p) => p.id === id);

  const repoOptions = useMemo(
    () => ['primary', ...(project?.secondaryRepos ?? []).map((r) => r.alias)],
    [project?.secondaryRepos],
  );

  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return members.filter(
      (m) =>
        m.handle.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q),
    );
  }, [members, mentionQuery]);

  const plannedWakeups = useMemo(
    () => extractInlineMentionPreview(draft, members),
    [draft, members],
  );

  useEffect(() => {
    setActiveMentionIdx(0);
  }, [mentionQuery, mentionCandidates.length]);

  const detectMentionTrigger = (text: string, cursorPos: number): void => {
    const before = text.slice(0, cursorPos);
    const match = before.match(/(?:^|\s)@([a-zA-Z0-9_-]*)$/);
    if (match === null) {
      setMentionQuery(null);
      return;
    }
    const q = match[1] ?? '';
    const atIndex = before.lastIndexOf('@');
    setMentionAnchor(atIndex);
    setMentionQuery(q);
  };

  const applyMentionCandidate = (handle: string): void => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const prefix = draft.slice(0, mentionAnchor);
    const suffix = draft.slice(cursor);
    const inserted = `@${handle} `;
    const nextValue = `${prefix}${inserted}${suffix}`;
    setDraft(nextValue);
    setMentionQuery(null);

    requestAnimationFrame(() => {
      if (textareaRef.current !== null) {
        const nextPos = prefix.length + inserted.length;
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  const insertCapsuleMention = (handle: string): void => {
    const separator = draft.length === 0 || /\s$/.test(draft) ? '' : ' ';
    const nextValue = `${draft}${separator}@${handle} `;
    setDraft(nextValue);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const handleSubmit = async (): Promise<void> => {
    const trimmed = draft.trim();
    if (trimmed.length === 0 || postingBoardMessage) return;
    setMentionQuery(null);
    const sent = await postBoardMessage(trimmed);
    if (sent !== null) {
      setDraft('');
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (mentionQuery !== null && mentionCandidates.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveMentionIdx((prev) => (prev + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveMentionIdx((prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        const chosen = mentionCandidates[activeMentionIdx];
        if (chosen !== undefined) applyMentionCandidate(chosen.handle);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        const chosen = mentionCandidates[activeMentionIdx];
        if (chosen !== undefined) applyMentionCandidate(chosen.handle);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMentionQuery(null);
        return;
      }
    }

    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const handleCreateMember = async (): Promise<void> => {
    const h = newHandle.trim();
    const d = newDisplayName.trim() || h;
    if (h.length < 2) return;
    const created = await addCrewMember({
      handle: h,
      displayName: d,
      engineId: newEngineId,
      repoAlias: newRepoAlias,
      writable: newWritable,
    });
    if (created !== null) {
      setNewHandle('');
      setNewDisplayName('');
      setShowAddMember(false);
    }
  };

  return (
    <section
      className={`relative flex min-h-0 flex-col border-r-2 border-[var(--px-border)] bg-[var(--px-bg)] last:border-r-0 ${
        maximized ? 'min-w-full flex-1' : 'min-w-[340px] flex-1 basis-0'
      }`}
    >
      {/* 标题栏 */}
      <div
        onDoubleClick={onToggleMaximize}
        title="双击最大化或还原群聊主频道"
        className="px-panel__header cursor-pointer select-none"
      >
        <div className="flex items-center gap-2">
          <span className="text-xs font-extrabold text-[var(--px-maroon)]">群聊房间</span>
          <span className="px-chip px-chip--info">{members.length} 人在岗</span>
          {openNodeIds.length > 0 ? (
            <span className="px-chip px-chip--neutral">已开 {openNodeIds.length} 详情窗</span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setShowAddMember((v) => !v);
            }}
            className="px-btn px-btn--ghost py-0.5 text-[11px]"
          >
            <PixelIcon name="plus" size={10} />
            <span>加成员</span>
          </button>
          <button
            type="button"
            onClick={onToggleMaximize}
            title={maximized ? '还原' : '最大化'}
            className="px-btn px-btn--ghost px-btn--icon h-6 w-6"
          >
            <PixelIcon name={maximized ? 'collapse' : 'chevronRight'} size={11} />
          </button>
        </div>
      </div>

      {/* 成员快捷 @ 状态胶囊栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--px-line)] bg-[var(--px-surface)] px-3 py-1.5">
        {members.map((member) => {
          const engine = engineById(member.engineId);
          const isWorking = member.status === 'working';
          const isQuota = member.status === 'paused_quota';
          const dotClass = isWorking
            ? 'bg-[var(--px-green)] anim-pulse'
            : isQuota
              ? 'bg-[var(--px-red)]'
              : 'bg-[var(--px-muted)]/60';

          return (
            <div
              key={member.id}
              className={`inline-flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[11px] transition ${
                isWorking
                  ? 'border-[var(--px-green)] bg-[#E7F6EC]/70'
                  : 'border-[var(--px-line)] bg-[var(--px-bg)] hover:border-[var(--px-border)]'
              }`}
            >
              <button
                type="button"
                onClick={() => insertCapsuleMention(member.handle)}
                title={`点击插入 @${member.handle}（${member.displayName} · 仓库 ${member.repoAlias} · ${member.writable ? '可写' : '只读'}）`}
                className="inline-flex items-center gap-1 text-left"
              >
                <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
                <PixelAvatar
                  adapter={engine?.adapterType ?? 'custom'}
                  status={isWorking ? 'working' : isQuota ? 'paused_quota' : 'idle'}
                  size={16}
                />
                <span className="font-mono font-bold text-[var(--px-maroon)]">@{member.handle}</span>
                <span className="text-[10px] text-[var(--px-muted)]">· {member.repoAlias}</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenMemberWindow(memberNodeId(member.id))}
                title={`打开 @${member.handle} 独立思考/工具详情窗`}
                className="ml-0.5 rounded px-1 text-[10px] font-semibold text-[var(--px-muted)] hover:bg-black/5 hover:text-[var(--px-ink)]"
              >
                详情
              </button>
              {isWorking ? (
                <button
                  type="button"
                  onClick={() => void stopCrewMember(member.id)}
                  title={`暂停 @${member.handle}`}
                  className="rounded px-1 text-[10px] font-bold text-[var(--px-red)] hover:bg-[#FDE7E7]"
                >
                  停
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* 可折叠：快速添加临时成员表单 */}
      {showAddMember ? (
        <div className="shrink-0 space-y-2 border-b-2 border-[var(--px-border)] bg-[var(--px-surface-2)] p-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="text"
              value={newHandle}
              onChange={(e) => setNewHandle(e.target.value)}
              placeholder="@代号 (如 qa)"
              className="px-input w-28 font-mono"
            />
            <input
              type="text"
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              placeholder="显示名 (如 测试)"
              className="px-input w-28"
            />
            <select
              value={newEngineId}
              onChange={(e) => setNewEngineId(e.target.value)}
              className="px-input"
            >
              {engines.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.displayName}
                </option>
              ))}
            </select>
            <select
              value={newRepoAlias}
              onChange={(e) => setNewRepoAlias(e.target.value)}
              className="px-input font-mono"
            >
              {repoOptions.map((alias) => (
                <option key={alias} value={alias}>
                  @{alias}
                </option>
              ))}
            </select>
            <select
              value={newWritable ? 'write' : 'readonly'}
              onChange={(e) => setNewWritable(e.target.value === 'write')}
              className="px-input"
            >
              <option value="write">可写代码</option>
              <option value="readonly">只读顾问</option>
            </select>
            <button
              type="button"
              onClick={() => void handleCreateMember()}
              className="px-btn px-btn--primary px-2.5 py-1"
            >
              加入房间
            </button>
          </div>
        </div>
      ) : null}

      {/* 高信噪比群聊消息流 */}
      <div
        ref={containerRef}
        onScroll={onScroll}
        className="px-scroll relative min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5"
      >
        {messages.length === 0 ? (
          <div className="mx-auto mt-6 max-w-lg rounded-[6px] border-2 border-dashed border-[var(--px-line)] bg-[var(--px-surface)] p-5 text-center text-xs leading-relaxed text-[var(--px-muted)]">
            <div className="mb-1.5 text-sm font-extrabold text-[var(--px-maroon)]">
              全员已入座工位，当前全部休眠待命（0 Token 消耗）
            </div>
            <p>
              在下方输入框键入 <code className="font-mono text-[var(--px-maroon)]">@成员代号</code>{' '}
              即可精准唤醒对应角色协同讨论、改码或共创 <code className="font-mono">PLAN.md</code>。
              未含 <code className="font-mono">@</code> 的发言仅留存为备忘，不会触发任何 Agent。
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.senderType === 'system') {
              return (
                <div
                  key={msg.id}
                  className="mx-auto max-w-2xl rounded-[6px] border-2 border-[var(--px-amber)] bg-[#FFF8DB] px-3 py-2 text-xs font-semibold text-[#7A5200]"
                >
                  <div className="mb-0.5 flex items-center justify-between text-[10px] opacity-80">
                    <span>系统协调提示 · #{msg.seq}</span>
                    <span>{formatTime(msg.createdAt)}</span>
                  </div>
                  <div className="whitespace-pre-wrap">{msg.content}</div>
                </div>
              );
            }

            if (msg.senderType === 'human') {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-[8px] border-2 border-[var(--px-border)] bg-[var(--px-maroon)] px-3.5 py-2 text-xs text-[var(--px-surface)] shadow-[2px_2px_0_var(--px-border)]">
                    <div className="mb-1 flex items-center justify-between gap-3 text-[10px] opacity-80">
                      <span className="font-mono font-bold">@human</span>
                      <span>
                        #{msg.seq} · {formatTime(msg.createdAt)}
                      </span>
                    </div>
                    <div className="whitespace-pre-wrap leading-relaxed">{msg.content}</div>
                    {msg.mentions.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {msg.mentions.map((h) => (
                          <span
                            key={h}
                            className="rounded bg-black/25 px-1.5 py-0.5 font-mono text-[10px] text-[var(--px-gold)]"
                          >
                            已唤醒 @{h}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            }

            const sender = memberByHandle(msg.senderHandle);
            const senderEngine = sender === undefined ? undefined : engineById(sender.engineId);
            const linkedPlan = planById(msg.planId);

            return (
              <div key={msg.id} className="flex items-start gap-2.5">
                <button
                  type="button"
                  disabled={sender === undefined}
                  onClick={() => {
                    if (sender !== undefined) onOpenMemberWindow(memberNodeId(sender.id));
                  }}
                  title={sender !== undefined ? `查看 @${sender.handle} 独立思考与工具调用日志` : undefined}
                  className="mt-0.5 shrink-0 rounded-md border border-[var(--px-line)] bg-[var(--px-surface)] p-1 hover:border-[var(--px-border)]"
                >
                  <PixelAvatar adapter={senderEngine?.adapterType ?? 'custom'} status="idle" size={26} />
                </button>

                <div className="min-w-0 flex-1 rounded-[8px] border-2 border-[var(--px-line)] bg-white p-3 text-xs shadow-[1px_1px_0_var(--px-line)]">
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono font-extrabold text-[var(--px-maroon)]">
                        @{msg.senderHandle}
                      </span>
                      {sender !== undefined ? (
                        <>
                          <span className="font-semibold text-[var(--px-ink)]">{sender.displayName}</span>
                          <span className="px-chip px-chip--neutral font-mono">{sender.repoAlias}</span>
                        </>
                      ) : null}
                      {msg.hopCount > 1 ? (
                        <span className="px-chip px-chip--neutral">协作第 {msg.hopCount} 跳</span>
                      ) : null}
                    </div>
                    <span className="text-[10px] text-[var(--px-muted)]">
                      #{msg.seq} · {formatTime(msg.createdAt)}
                    </span>
                  </div>

                  <MarkdownContent content={msg.content} compact />

                  {linkedPlan !== undefined ? (
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[6px] border-2 border-[var(--px-gold)] bg-[#FFFBEF] px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 font-bold text-[var(--px-maroon)]">
                          <PixelIcon name="clipboard" size={12} />
                          <span className="font-mono">Plan #{linkedPlan.seq}</span>
                          <span className="truncate text-[var(--px-ink)]">{linkedPlan.title}</span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--px-muted)]">
                          {linkedPlan.markdownPath}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={openPlansDrawer}
                          className="px-btn px-2 py-1 text-[11px]"
                        >
                          查看/编辑
                        </button>
                        <button
                          type="button"
                          disabled={dispatchingPlan}
                          onClick={() => void dispatchPlanToWorkflow(task.id, linkedPlan.id)}
                          className="px-btn px-btn--primary px-2 py-1 text-[11px]"
                        >
                          {dispatchingPlan ? '转入中…' : '转入工作流'}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {msg.mentions.length > 0 ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-[var(--px-line)] pt-1.5 text-[10px] text-[var(--px-muted)]">
                      <span>已提及：</span>
                      {msg.mentions.map((h) => (
                        <span key={h} className="px-chip px-chip--info font-mono">
                          @{h}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })
        )}

        {hasUnread ? (
          <button
            type="button"
            onClick={scrollToBottom}
            className="px-btn px-btn--gold sticky bottom-2 left-1/2 -translate-x-1/2 shadow"
          >
            回到底部新消息
          </button>
        ) : null}
      </div>

      {errorBanner !== null ? (
        <div className="mx-3 mb-2 rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-3 py-1.5 text-xs font-bold text-[#9B2222]">
          {errorBanner}
        </div>
      ) : null}

      {/* 底部输入区 + @ 自动补全浮层 */}
      <div className="relative shrink-0 border-t-2 border-[var(--px-border)] bg-[var(--px-surface)] p-2.5">
        {mentionQuery !== null && mentionCandidates.length > 0 ? (
          <div className="absolute bottom-full left-2.5 z-30 mb-1.5 w-80 max-w-[92%] overflow-hidden rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-surface)] shadow-xl">
            <div className="border-b border-[var(--px-line)] bg-[var(--px-surface-2)] px-2.5 py-1 text-[10px] font-bold text-[var(--px-muted)]">
              选择要 @唤醒 的群聊成员（↑↓ 选择 · Enter/Tab 补全）
            </div>
            {mentionCandidates.map((cand, idx) => {
              const active = idx === activeMentionIdx;
              const engine = engineById(cand.engineId);
              return (
                <button
                  key={cand.id}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMentionCandidate(cand.handle);
                  }}
                  className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition ${
                    active ? 'bg-[var(--px-gold)]/55 font-bold' : 'hover:bg-[var(--px-bg)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status="idle" size={18} />
                    <span className="font-mono font-bold text-[var(--px-maroon)]">@{cand.handle}</span>
                    <span className="truncate text-[var(--px-ink)]">{cand.displayName}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--px-muted)]">
                    <span className="font-mono">{cand.repoAlias}</span>
                    <span>·</span>
                    <span>{cand.writable ? '可写' : '只读'}</span>
                  </div>
                </button>
              );
            })}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          rows={3}
          value={draft}
          onChange={(e) => {
            const val = e.target.value;
            setDraft(val);
            detectMentionTrigger(val, e.target.selectionStart ?? val.length);
          }}
          onClick={(e) => {
            detectMentionTrigger(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
          }}
          onKeyDown={handleKeyDown}
          placeholder="输入需求或消息，键入 @ 选择唤醒具体成员（⌘↵ 发送）…"
          className="px-input w-full resize-none"
        />

        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1 text-[var(--px-muted)]">
            {plannedWakeups.length > 0 ? (
              <>
                <span className="font-semibold text-[var(--px-maroon)]">本次将唤醒：</span>
                {plannedWakeups.map((h) => (
                  <span key={h} className="px-chip px-chip--info font-mono">
                    @{h}
                  </span>
                ))}
              </>
            ) : (
              <span>未带 @成员（消息只记录在共享面板，不会触发 Agent）</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="font-mono text-[10px] text-[var(--px-muted)]">⌘↵</span>
            <button
              type="button"
              disabled={postingBoardMessage || draft.trim().length === 0}
              onClick={() => void handleSubmit()}
              className="px-btn px-btn--primary px-3 py-1"
            >
              <PixelIcon name="send" size={11} />
              <span>{postingBoardMessage ? '发送中…' : '发送'}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
