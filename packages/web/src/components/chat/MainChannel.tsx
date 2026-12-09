import { useMemo, type ReactElement } from 'react';

import type { DiffSnapshot, EngineProfile, LandTaskResponse, NormalizedEvent, Task, TaskNode } from '@crewdesk/shared';

import { useStickToBottom } from '../../hooks/useStickToBottom';
import type { SendMessageOptions } from '../../stores/useCrewStore';
import { deriveLiveBubble } from '../../utils/officeActivity';
import { chipClassForTone, NODE_STATUS_META, ROLE_LABEL } from '../../utils/statusMeta';
import { buildUnifiedTimeline } from '../../utils/timeline';
import { PixelAvatar } from '../PixelAvatar';
import { PlanApprovalCard } from '../stream/PlanApprovalCard';
import { ReviewSummaryCard } from '../stream/ReviewSummaryCard';
import { PixelIcon } from '../ui/PixelIcon';
import { Composer } from './Composer';
import { LandingBar } from './LandingBar';
import { NodeTranscript } from './NodeTranscript';

interface MainChannelProps {
  task: Task;
  engines: EngineProfile[];
  nodes: TaskNode[];
  events: NormalizedEvent[];
  diff: DiffSnapshot | undefined;
  openNodeIds: string[];
  sending: boolean;
  landingBusy: boolean;
  lastLandResult: LandTaskResponse | null;
  errorBanner: string | null;
  maximized: boolean;
  onSend: (content: string, options?: SendMessageOptions) => void;
  onSelectInitialEngine: (engineId: string) => void;
  onSelectModel: (model: string | null) => void;
  onOpenTeamConfig: () => void;
  onOpenReport: () => void;
  onLand: (
    action: 'merge_uncommitted' | 'export_patch' | 'keep_branch' | 'discard',
    allowDirtyTarget?: boolean,
  ) => Promise<LandTaskResponse | null>;
  onDismissLandResult: () => void;
  onToggleNodeWindow: (nodeId: string) => void;
  onToggleMaximize: () => void;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * 固定最左侧的「主频道」窗口：
 * 使用 `buildUnifiedTimeline` 按真实发生顺序一体渲染单人对话、Boss 直答与多 Agent 协作，
 * 确保单/多模式任意切换时对话时间线始终连贯不混乱。
 */
export function MainChannel({
  task,
  engines,
  nodes,
  events,
  diff,
  openNodeIds,
  sending,
  landingBusy,
  lastLandResult,
  errorBanner,
  maximized,
  onSend,
  onSelectInitialEngine,
  onSelectModel,
  onOpenTeamConfig,
  onOpenReport,
  onLand,
  onDismissLandResult,
  onToggleNodeWindow,
  onToggleMaximize,
}: MainChannelProps): ReactElement {
  const isMulti = task.orchestrationMode === 'multi';
  const timeline = useMemo(() => buildUnifiedTimeline(nodes, events), [nodes, events]);
  const hasHistory = nodes.length > 0 || events.length > 0;

  const { containerRef, hasUnread, scrollToBottom, onScroll } = useStickToBottom(
    events.length + nodes.length,
  );

  const engineById = (id: string): EngineProfile | undefined => engines.find((e) => e.id === id);

  return (
    <section
      className={`relative flex min-h-0 flex-col border-r-2 border-[var(--px-border)] bg-[var(--px-bg)] last:border-r-0 ${
        maximized ? 'min-w-full flex-1' : 'min-w-[320px] flex-1 basis-0'
      }`}
    >
      <div
        onDoubleClick={onToggleMaximize}
        title="双击最大化或还原主频道"
        className="px-panel__header cursor-pointer select-none"
      >
        <span className="text-xs font-extrabold text-[var(--px-maroon)]">
          {isMulti ? '主频道' : '对话'}
        </span>
        {isMulti && openNodeIds.length > 0 ? (
          <span className="px-chip px-chip--neutral">已开 {openNodeIds.length} 窗</span>
        ) : null}
      </div>

      <div ref={containerRef} onScroll={onScroll} className="px-scroll min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {timeline.length === 0 && task.status !== 'awaiting_approval' && task.reviewResult === null ? (
          <div className="rounded-[6px] border-2 border-dashed border-[var(--px-line)] p-5 text-center text-xs text-[var(--px-muted)]">
            {isMulti ? '输入需求，Boss 将自动研判直答或拆解协作' : '在下方输入指令开始'}
          </div>
        ) : null}

        {timeline.map((entry) => {
          if (entry.kind === 'orphan_user') {
            const content = asString(entry.userEvent.payload?.content) ?? entry.userEvent.summary;
            return (
              <div key={entry.key} className="flex justify-end">
                <div className="max-w-[85%] rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-gold)] px-3 py-2 text-xs font-semibold shadow-[2px_2px_0px_var(--px-border)]">
                  {content}
                </div>
              </div>
            );
          }

          if (entry.kind === 'single_turn' || entry.kind === 'boss_direct') {
            const engine = engineById(entry.node?.engineId ?? entry.events[0]?.agentId ?? '');
            const userContent =
              entry.userEvent !== undefined
                ? (asString(entry.userEvent.payload?.content) ?? entry.userEvent.summary)
                : undefined;

            return (
              <div key={entry.key} className="space-y-2.5">
                {userContent !== undefined ? (
                  <div className="flex justify-end">
                    <div className="max-w-[85%] rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-gold)] px-3 py-2 text-xs font-semibold shadow-[2px_2px_0px_var(--px-border)]">
                      {userContent}
                    </div>
                  </div>
                ) : null}
                <NodeTranscript
                  nodeId={entry.nodeId}
                  node={entry.node}
                  engine={engine}
                  events={entry.events}
                />
              </div>
            );
          }

          // 团队协作编排轮次
          return (
            <div key={entry.key} className="space-y-2">
              {entry.userEvents.map((uEv) => {
                const content = asString(uEv.payload?.content) ?? uEv.summary;
                return (
                  <div key={`u-${uEv.seq}`} className="flex justify-end">
                    <div className="max-w-[88%] rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-gold)] px-3 py-2 text-xs font-semibold shadow-[2px_2px_0px_var(--px-border)]">
                      {content}
                    </div>
                  </div>
                );
              })}

              {entry.systemEvents.map((ev) => (
                <div
                  key={`sys-${ev.seq}`}
                  className={`flex items-center gap-2 rounded-[5px] border px-2.5 py-1.5 text-xs font-semibold ${
                    ev.type === 'merge.conflict'
                      ? 'border-[var(--px-red)]/60 bg-[#FDE7E7] text-[#9B2222]'
                      : 'border-[var(--px-line)] bg-[var(--px-surface)] text-[var(--px-muted)]'
                  }`}
                >
                  <PixelIcon name={ev.type === 'merge.conflict' ? 'alert' : 'branch'} size={12} />
                  <span className="min-w-0 flex-1 truncate">{ev.summary}</span>
                </div>
              ))}

              <div className="space-y-1.5">
                {entry.nodes.map((node) => {
                  const engine = engineById(node.engineId);
                  const statusMeta = NODE_STATUS_META[node.status];
                  const bubble = deriveLiveBubble(events, node.id);
                  const isOpen = openNodeIds.includes(node.id);
                  return (
                    <button
                      key={node.id}
                      type="button"
                      onClick={() => onToggleNodeWindow(node.id)}
                      className={`flex w-full items-center gap-2 rounded-[6px] border-2 px-2.5 py-2 text-left transition ${
                        isOpen
                          ? 'border-[var(--px-maroon)] bg-[#FFF8E6] shadow-[2px_2px_0px_var(--px-maroon)]'
                          : 'border-[var(--px-border)]/45 bg-[var(--px-surface)] hover:border-[var(--px-border)]'
                      }`}
                    >
                      <PixelAvatar
                        adapter={engine?.adapterType ?? 'custom'}
                        status={
                          node.status === 'working'
                            ? 'working'
                            : node.status === 'done'
                              ? 'done'
                              : node.status === 'failed'
                                ? 'failed'
                                : node.status === 'paused_quota'
                                  ? 'paused_quota'
                                  : 'idle'
                        }
                        size={24}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-extrabold text-[var(--px-maroon)]">
                            {ROLE_LABEL[node.role]}
                          </span>
                          <span className="truncate text-xs font-bold text-[var(--px-ink)]">
                            {engine?.displayName ?? node.engineId}
                          </span>
                          <span className={chipClassForTone(statusMeta.tone)}>{statusMeta.label}</span>
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-[var(--px-muted)]">
                          {bubble?.text ?? (node.bubble || '点击查看详情')}
                        </div>
                      </div>
                      <PixelIcon
                        name="chevronRight"
                        size={12}
                        className={isOpen ? 'text-[var(--px-maroon)]' : 'text-[var(--px-muted)]'}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}

        <PlanApprovalCard task={task} />
        <ReviewSummaryCard task={task} />
      </div>

      {hasUnread ? (
        <button
          type="button"
          onClick={scrollToBottom}
          className="px-btn px-btn--gold absolute bottom-16 right-4 z-10 py-1 text-[11px]"
        >
          ↓ 新消息
        </button>
      ) : null}

      <LandingBar
        task={task}
        diff={diff}
        landingBusy={landingBusy}
        lastLandResult={lastLandResult}
        errorBanner={errorBanner}
        onOpenReport={onOpenReport}
        onLand={onLand}
        onDismissResult={onDismissLandResult}
      />

      <Composer
        task={task}
        engines={engines}
        hasHistory={hasHistory}
        sending={sending}
        onSend={onSend}
        onSelectInitialEngine={onSelectInitialEngine}
        onSelectModel={onSelectModel}
        onOpenTeamConfig={onOpenTeamConfig}
      />
    </section>
  );
}
