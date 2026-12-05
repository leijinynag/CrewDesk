import { useMemo, useState, type ReactElement } from 'react';

import type { NormalizedEvent, TaskNode } from '@crewdesk/shared';

import { useCrewStore } from '../stores/useCrewStore';
import { buildToolDisplayItems, mergeThinkingEvents, type ToolDisplayItem } from '../utils/formatStream';
import { MarkdownContent } from './MarkdownContent';
import { PixelAvatar } from './PixelAvatar';

type StreamBlock =
  | { kind: 'user'; event: NormalizedEvent }
  | { kind: 'node'; nodeId: string; events: NormalizedEvent[] };

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function textFromDelta(event: NormalizedEvent): string {
  const delta = asString(event.payload?.delta);
  return delta ?? event.summary;
}

function contentFromUserMessage(event: NormalizedEvent): string {
  const content = asString(event.payload?.content);
  return content ?? event.summary;
}

function finalTextFromCompleted(event: NormalizedEvent | undefined): string | undefined {
  if (event === undefined) return undefined;
  const finalText = asString(event.payload?.finalText);
  return finalText ?? event.summary;
}

/**
 * 将任务事件流按“用户消息气泡 + 节点执行组”归并。
 *
 * 为什么按 nodeId 归并而不是按时间平铺：
 * - 多轮单 Agent 与未来的多 Agent 节点会交错产生事件，若按时间平铺，
 *   用户无法分清哪句话属于哪个节点、哪段 delta 组成完整回复；
 * - 按 nodeId 归并后，每个节点内再按 seq 顺序展示，既保留因果顺序又便于折叠降噪。
 */
function buildStreamBlocks(events: NormalizedEvent[]): StreamBlock[] {
  const blocks: StreamBlock[] = [];
  const nodeIndex = new Map<string, number>();

  for (const event of events) {
    // diff.updated 已由右侧 LiveDiffPane 实时展示，不作为左侧 Agent 节点卡片渲染。
    if (event.type === 'diff.updated') {
      continue;
    }
    if (event.type === 'user.message') {
      blocks.push({ kind: 'user', event });
      continue;
    }

    const index = nodeIndex.get(event.nodeId);
    if (index === undefined) {
      nodeIndex.set(event.nodeId, blocks.length);
      blocks.push({ kind: 'node', nodeId: event.nodeId, events: [event] });
      continue;
    }

    const block = blocks[index];
    if (block !== undefined && block.kind === 'node') {
      block.events = [...block.events, event];
    }
  }

  return blocks;
}

interface StepBadgeProps {
  item: ToolDisplayItem;
  expanded: boolean;
  onToggle: () => void;
}

function StepBadge({ item, expanded, onToggle }: StepBadgeProps): ReactElement {
  const canExpand = item.commandOrInput !== null || item.output !== null;

  return (
    <div
      className={`rounded-md border px-2.5 py-1.5 ${
        item.isError
          ? 'border-[var(--px-red)]/60 bg-red-50/70'
          : 'border-[var(--px-border)]/35 bg-[var(--px-surface)]'
      }`}
    >
      <button
        type="button"
        onClick={canExpand ? onToggle : undefined}
        className={`flex w-full items-start justify-between gap-2 text-left ${canExpand ? 'cursor-pointer' : 'cursor-default'}`}
      >
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="shrink-0">{item.icon}</span>
          <span className="min-w-0 break-all font-mono text-xs font-semibold text-[var(--px-ink)]">
            {item.title}
          </span>
          {item.collapsedCount !== undefined && item.collapsedCount > 1 ? (
            <span className="rounded bg-[var(--px-surface-2)] px-1.5 py-0.5 text-xs font-medium text-[var(--px-muted)]">
              折叠 {item.collapsedCount} 项
            </span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs">
          {item.statusLabel !== undefined ? (
            <span className={item.isError ? 'font-bold text-[var(--px-red)]' : 'font-medium text-[var(--px-green)]'}>
              {item.statusLabel}
            </span>
          ) : null}
          {canExpand ? <span className="text-[var(--px-muted)]">{expanded ? '▲' : '▼'}</span> : null}
        </span>
      </button>

      {expanded && canExpand ? (
        <div className="mt-2 space-y-2 border-t border-[var(--px-border)]/20 pt-2">
          {item.commandOrInput !== null ? (
            <div>
              <div className="mb-1 text-xs font-bold text-[var(--px-muted)]">入参 / 命令</div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--px-border)]/25 bg-[var(--px-bg)] p-2 font-mono text-xs leading-relaxed text-[var(--px-ink)]">
                {item.commandOrInput}
              </pre>
            </div>
          ) : null}
          {item.output !== null ? (
            <div>
              <div className="mb-1 text-xs font-bold text-[var(--px-muted)]">执行输出</div>
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--px-border)]/25 bg-[#241C18] p-2 font-mono text-xs leading-relaxed text-[#F4EFE6]">
                {item.output}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function NodeStreamPane(): ReactElement {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const eventsByTask = useCrewStore((state) => state.eventsByTask);
  const nodesByTask = useCrewStore((state) => state.nodesByTask);
  const sending = useCrewStore((state) => state.sending);
  const sendMessage = useCrewStore((state) => state.sendMessage);

  const [draft, setDraft] = useState('');
  const [engineOverride, setEngineOverride] = useState('');
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  const task = tasks.find((item) => item.id === activeTaskId);
  const events = activeTaskId === null ? [] : (eventsByTask[activeTaskId] ?? []);
  const nodes = activeTaskId === null ? [] : (nodesByTask[activeTaskId] ?? []);
  const blocks = useMemo(() => buildStreamBlocks(events), [events]);

  const running = task?.status === 'running';

  const submit = (): void => {
    const content = draft.trim();
    if (content.length === 0 || running || sending) return;
    void sendMessage(content, engineOverride.length > 0 ? engineOverride : undefined);
    setDraft('');
  };

  if (task === undefined || activeTaskId === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-[var(--px-muted)]">
        选择左侧任务后，这里会显示对话气泡与实时节点流。
      </div>
    );
  }

  return (
    <section className="flex min-h-0 flex-col border-b-2 border-[var(--px-border)] bg-[var(--px-bg)] xl:col-span-5 xl:border-b-0 xl:border-r-2">
      <div className="flex shrink-0 items-center justify-between border-b-2 border-[var(--px-border)]/30 px-3 py-2">
        <span className="text-xs font-extrabold text-[var(--px-maroon)]">💬 对话气泡 + 适量 SSE 节点流</span>
        <span className="font-mono text-xs text-[var(--px-muted)]">{events.length} events</span>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {blocks.length === 0 ? (
          <div className="rounded-md border-2 border-dashed border-[var(--px-border)]/40 p-4 text-center text-xs text-[var(--px-muted)]">
            暂无消息。在下方输入指令，Agent 将开始在当前隔离工作区执行。
          </div>
        ) : null}

        {blocks.map((block, blockIndex) => {
          if (block.kind === 'user') {
            return (
              <div key={`user-${block.event.seq}-${blockIndex}`} className="flex justify-end">
                <div className="max-w-[85%] rounded-md border-2 border-[var(--px-border)] bg-[var(--px-gold)] px-3 py-2 text-xs font-semibold shadow-[2px_2px_0px_var(--px-border)]">
                  {contentFromUserMessage(block.event)}
                </div>
              </div>
            );
          }

          const node = nodes.find((item) => item.id === block.nodeId);
          const eventsForNode = block.events;
          const engineId = node?.engineId ?? eventsForNode[0]?.agentId ?? '';
          const engine = engines.find((item) => item.id === engineId);

          const deltas = eventsForNode
            .filter((event) => event.type === 'node.text_delta')
            .map(textFromDelta)
            .join('');
          const completedEvent = eventsForNode.find((event) => event.type === 'node.completed');
          const replyText = deltas.length > 0 ? deltas : finalTextFromCompleted(completedEvent);

          const thinkingEvents = eventsForNode.filter((event) => event.type === 'node.thinking');
          const thinkingText = mergeThinkingEvents(thinkingEvents);
          const stepEvents = eventsForNode.filter(
            (event) => event.type === 'node.step' || event.type === 'node.tool_call' || event.type === 'node.tool_result',
          );
          const toolItems = buildToolDisplayItems(stepEvents);
          const quotaEvent = eventsForNode.find((event) => event.type === 'node.quota_exceeded');
          const failedEvent = eventsForNode.find((event) => event.type === 'node.failed');
          const stoppedEvent = eventsForNode.find((event) => event.type === 'node.stopped');
          const isQuota = node?.status === 'paused_quota' || quotaEvent !== undefined;
          const isFailed = node?.status === 'failed' || failedEvent !== undefined;
          const isStopped = node?.status === 'stopped' || stoppedEvent !== undefined;
          const failedDetail =
            asString(failedEvent?.payload?.errorMessage) ?? failedEvent?.summary ?? '执行失败，请检查引擎输出或配置。';

          return (
            <div key={`node-${block.nodeId}-${blockIndex}`} className="px-card p-3">
              <div className="flex items-center gap-2">
                <PixelAvatar
                  adapter={engine?.adapterType ?? 'custom'}
                  status={node?.status === 'paused_quota' ? 'paused_quota' : node?.status === 'done' ? 'done' : node?.status === 'failed' ? 'failed' : node?.status === 'working' ? 'working' : 'idle'}
                  size={30}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-extrabold">{engine?.displayName ?? engineId}</div>
                </div>
              </div>

              {isQuota ? (
                <div className="mt-2 rounded border-2 border-[var(--px-amber)] bg-amber-100 px-2.5 py-2 text-xs font-bold text-[var(--px-amber)]">
                  ⚡ 额度告急提示条：{quotaEvent?.summary ?? '当前引擎触发限流，建议停止后切换引擎重试'}
                </div>
              ) : null}

              {isFailed ? (
                <div className="mt-2 whitespace-pre-wrap rounded border-2 border-[var(--px-red)] bg-red-50 px-2.5 py-2 text-xs font-bold text-[var(--px-red)]">
                  ❌ 执行失败：{failedDetail}
                </div>
              ) : null}

              {isStopped ? (
                <div className="mt-2 rounded border border-[var(--px-border)]/40 bg-[var(--px-surface-2)] px-2.5 py-1.5 text-xs font-semibold text-[var(--px-muted)]">
                  ⏹ {stoppedEvent?.summary ?? '执行已人工中止'}
                </div>
              ) : null}

              {replyText ? (
                <div className="mt-2.5 rounded-md border border-[var(--px-border)]/25 bg-white/95 px-3.5 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.8)]">
                  <MarkdownContent content={replyText} />
                </div>
              ) : null}

              {thinkingText.length > 0 ? (
                <div className="mt-2.5 rounded-md border border-[var(--px-border)]/25 bg-[var(--px-bg)]/85 px-3 py-2">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedThinking((prev) => ({
                        ...prev,
                        [block.nodeId]: !prev[block.nodeId],
                      }))
                    }
                    className="flex w-full items-center justify-between gap-2 text-left text-xs font-bold text-[var(--px-muted)] hover:text-[var(--px-ink)]"
                  >
                    <span>
                      💭 思考过程（约 {thinkingText.length} 字）
                    </span>
                    <span>{expandedThinking[block.nodeId] === true ? '收起 ▴' : '展开 ▾'}</span>
                  </button>
                  {expandedThinking[block.nodeId] === true ? (
                    <div className="mt-2 border-t border-[var(--px-border)]/20 pt-2">
                      <MarkdownContent content={thinkingText} compact />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {toolItems.length > 0 ? (
                <div className="mt-2 space-y-1.5">
                  {toolItems.map((item) => (
                    <StepBadge
                      key={item.key}
                      item={item}
                      expanded={expandedSteps[item.key] === true}
                      onToggle={() =>
                        setExpandedSteps((prev) => ({
                          ...prev,
                          [item.key]: !prev[item.key],
                        }))
                      }
                    />
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="shrink-0 border-t-2 border-[var(--px-border)]/30 bg-[var(--px-surface)] p-2.5">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-xs font-bold text-[var(--px-muted)]">本轮引擎覆盖</span>
          <select
            value={engineOverride}
            onChange={(event) => setEngineOverride(event.target.value)}
            className="rounded border-2 border-[var(--px-border)] bg-white px-2 py-1 text-xs"
          >
            <option value="">跟随任务默认引擎</option>
            {engines.map((engine) => (
              <option key={engine.id} value={engine.id}>
                {engine.displayName} · {engine.status === 'available' ? '在线' : engine.status}
              </option>
            ))}
          </select>
        </div>

        <div className="flex gap-2">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                submit();
              }
            }}
            disabled={running || sending}
            rows={2}
            placeholder={running || sending ? '正在执行，请稍候…' : '输入指令，Cmd/Ctrl + Enter 发送'}
            className="min-h-[46px] flex-1 resize-none rounded-md border-2 border-[var(--px-border)] bg-white px-3 py-2 text-xs focus:outline-none disabled:bg-[var(--px-surface-2)]"
          />
          <button
            onClick={submit}
            disabled={running || sending || draft.trim().length === 0}
            className="px-btn bg-[var(--px-maroon)] px-3 py-1.5 text-xs font-bold text-white"
          >
            {sending ? '发送中' : '发送'}
          </button>
        </div>
      </div>
    </section>
  );
}
