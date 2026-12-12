import { useRef, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react';

import type { EngineProfile, Task, TaskNode } from '@crewdesk/shared';

import { useOfficeEffects } from '../../hooks/useOfficeEffects';
import { useCrewStore } from '../../stores/useCrewStore';
import {
  computeGroupChatLayout,
  computeOfficeLayout,
  deriveAgentActivity,
  deriveCrewLiveBubble,
  deriveCrewMemberActivity,
  deriveLiveBubble,
} from '../../utils/officeActivity';
import { ROLE_LABEL } from '../../utils/statusMeta';
import { PixelAvatar } from '../PixelAvatar';
import { PixelIcon } from '../ui/PixelIcon';
import { AgentDesk } from './AgentDesk';
import { OfficeDecor } from './OfficeDecor';
import { OfficeEffects } from './OfficeEffects';

/**
 * 像素办公室舞台：
 * - 多 Agent 模式：完整办公室场景（可拖拽调整高度 120..380px，或折叠为 52px 迷你条）；
 * - 单 Agent 模式：紧凑 88px 迷你单工位条（可折叠），保持双模式视觉同源不割裂。
 */
export function OfficeScene(): ReactElement | null {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const nodesByTask = useCrewStore((state) => state.nodesByTask);
  const eventsByTask = useCrewStore((state) => state.eventsByTask);
  const crewByTask = useCrewStore((state) => state.crewByTask);
  const boardMessagesByTask = useCrewStore((state) => state.boardMessagesByTask);
  const openChatNodeIdsByTask = useCrewStore((state) => state.openChatNodeIdsByTask);
  const officeHeight = useCrewStore((state) => state.officeHeight);
  const officeCollapsed = useCrewStore((state) => state.officeCollapsed);
  const toggleChatWindow = useCrewStore((state) => state.toggleChatWindow);
  const setOfficeHeight = useCrewStore((state) => state.setOfficeHeight);
  const toggleOfficeCollapsed = useCrewStore((state) => state.toggleOfficeCollapsed);
  const openTeamConfigModal = useCrewStore((state) => state.openTeamConfigModal);

  const dragStartRef = useRef<{ y: number; height: number } | null>(null);

  const task = tasks.find((item) => item.id === activeTaskId);
  const nodes = activeTaskId === null ? [] : (nodesByTask[activeTaskId] ?? []);
  const events = activeTaskId === null ? [] : (eventsByTask[activeTaskId] ?? []);
  const crewMembers = activeTaskId === null ? [] : (crewByTask[activeTaskId] ?? []);
  const boardMessages = activeTaskId === null ? [] : (boardMessagesByTask[activeTaskId] ?? []);
  const openIds = activeTaskId === null ? [] : (openChatNodeIdsByTask[activeTaskId] ?? []);

  const isMulti = task?.orchestrationMode === 'multi';
  const isGroupChat = isMulti && task?.teamSubMode === 'group_chat';
  const slots =
    task === undefined || !isMulti
      ? []
      : isGroupChat
        ? computeGroupChatLayout(crewMembers, nodes)
        : computeOfficeLayout(nodes, task.multiAgentConfig);
  const effects = useOfficeEffects(isMulti ? activeTaskId : null, events, slots);

  if (task === undefined || activeTaskId === null) return null;

  const engineById = (id: string): EngineProfile | undefined => engines.find((e) => e.id === id);

  // 折叠态：52px 紧凑状态条，仍显示角色头像和关键气泡
  if (officeCollapsed) {
    return (
      <CompactCollapsedBar
        task={task}
        nodes={nodes}
        events={events}
        openIds={openIds}
        engineById={engineById}
        onToggleNode={(nodeId) => toggleChatWindow(task.id, nodeId)}
        onExpand={toggleOfficeCollapsed}
      />
    );
  }

  // 单 Agent 模式：88px 迷你单工位条
  if (!isMulti) {
    const latestSingleNode = [...nodes].reverse().find((n) => n.role === 'single') ?? null;
    const engine = engineById(latestSingleNode?.engineId ?? task.defaultEngineId);
    const activity =
      latestSingleNode !== null ? deriveAgentActivity(task, latestSingleNode, events) : 'idle';
    const bubble = latestSingleNode !== null ? deriveLiveBubble(events, latestSingleNode.id) : null;

    return (
      <section className="office-scene office-floor-grid relative h-[92px] shrink-0 overflow-hidden border-b-2 border-[var(--px-border)]">
        <OfficeDecor isPlanning={false} compact />
        <div className="relative z-10 flex h-full items-end justify-center pb-1">
          <AgentDesk
            role="single"
            engine={engine}
            node={latestSingleNode}
            standbyLabel={engine?.displayName ?? 'Agent'}
            activity={activity}
            bubble={bubble}
            isOpen={false}
            compact
          />
        </div>
        <button
          type="button"
          onClick={toggleOfficeCollapsed}
          title="收起办公室"
          className="px-btn px-btn--icon absolute right-2 top-2 z-20 bg-[var(--px-surface)]/90"
        >
          <PixelIcon name="chevronUp" size={12} />
        </button>
      </section>
    );
  }

  // 多 Agent 模式：完整像素办公室 + 底部高度拖拽条
  const onPointerDownResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = { y: event.clientY, height: officeHeight };
  };

  const onPointerMoveResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const start = dragStartRef.current;
    if (start === null) return;
    setOfficeHeight(start.height + (event.clientY - start.y));
  };

  const onPointerUpResize = (): void => {
    dragStartRef.current = null;
  };

  return (
    <section
      className="office-scene office-floor-grid relative shrink-0 border-b-2 border-[var(--px-border)]"
      style={{ height: `${officeHeight}px` }}
    >
      <OfficeDecor isPlanning={task.status === 'planning'} />

      {/* 折叠按钮 */}
      <button
        type="button"
        onClick={toggleOfficeCollapsed}
        title="收起办公室"
        className="px-btn px-btn--icon absolute right-2 top-2 z-20 bg-[var(--px-surface)]/90"
      >
        <PixelIcon name="chevronUp" size={12} />
      </button>

      {/* 工位层 */}
      {slots.length === 0 ? (
        <div className="relative z-10 flex h-full items-center justify-center">
          <button
            type="button"
            onClick={openTeamConfigModal}
            className="px-btn px-btn--gold"
          >
            <PixelIcon name="gear" size={13} />
            配置编队
          </button>
        </div>
      ) : (
        <div className="relative z-10 h-full w-full">
          {slots.map((slot) => {
            const engine = engineById(slot.engineId);
            const slotMember = isGroupChat
              ? crewMembers.find((m) => m.id === slot.id)
              : undefined;
            const activity =
              slotMember !== undefined
                ? deriveCrewMemberActivity(task, slotMember, slot.node, events)
                : slot.node !== null
                  ? deriveAgentActivity(task, slot.node, events)
                  : 'idle';
            const bubble =
              slotMember !== undefined
                ? deriveCrewLiveBubble(slotMember, slot.node, events, boardMessages)
                : slot.node !== null
                  ? deriveLiveBubble(events, slot.node.id)
                  : null;
            const isOpen = slot.node !== null && openIds.includes(slot.node.id);

            return (
              <div
                key={slot.id}
                className="absolute -translate-x-1/2 -translate-y-1/2"
                style={{ left: `${slot.xPct}%`, top: `${slot.yPct}%` }}
              >
                <AgentDesk
                  role={slot.role}
                  engine={engine}
                  node={slot.node}
                  standbyLabel={slot.standbyLabel}
                  handleBadge={slot.handleBadge}
                  activity={activity}
                  bubble={bubble}
                  isOpen={isOpen}
                  onClick={slot.node !== null ? () => toggleChatWindow(task.id, slot.node!.id) : undefined}
                />
              </div>
            );
          })}
        </div>
      )}

      {/* 纸飞机与纸屑特效层 */}
      <OfficeEffects effects={effects} />

      {/* 底部高度拖拽条 */}
      <div
        onPointerDown={onPointerDownResize}
        onPointerMove={onPointerMoveResize}
        onPointerUp={onPointerUpResize}
        title="拖拽调整办公室高度"
        className="absolute inset-x-0 bottom-0 z-20 flex h-2.5 cursor-ns-resize items-center justify-center hover:bg-[var(--px-border)]/10"
      >
        <span className="h-1 w-10 rounded-full bg-[var(--px-border)]/35" />
      </div>
    </section>
  );
}

interface CompactCollapsedBarProps {
  task: Task;
  nodes: TaskNode[];
  events: ReturnType<typeof useCrewStore.getState>['eventsByTask'][string];
  openIds: string[];
  engineById: (id: string) => EngineProfile | undefined;
  onToggleNode: (nodeId: string) => void;
  onExpand: () => void;
}

function CompactCollapsedBar({
  task,
  nodes,
  events,
  openIds,
  engineById,
  onToggleNode,
  onExpand,
}: CompactCollapsedBarProps): ReactElement {
  const multiNodes = nodes.filter((n) => n.role !== 'single');
  let lastBossIdx = -1;
  for (let idx = multiNodes.length - 1; idx >= 0; idx -= 1) {
    if (multiNodes[idx]?.role === 'boss') {
      lastBossIdx = idx;
      break;
    }
  }
  const relevant =
    task.orchestrationMode === 'multi'
      ? (lastBossIdx >= 0 ? multiNodes.slice(lastBossIdx) : multiNodes)
      : nodes.filter((n) => n.role === 'single').slice(-1);

  return (
    <section className="flex h-[48px] shrink-0 items-center justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-surface-2)] px-3">
      <div className="px-scroll flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
        {relevant.length === 0 ? (
          <span className="text-xs font-semibold text-[var(--px-muted)]">办公室已收起</span>
        ) : (
          relevant.map((node) => {
            const engine = engineById(node.engineId);
            const bubble = deriveLiveBubble(events ?? [], node.id);
            const isOpen = openIds.includes(node.id);
            const interactive = task.orchestrationMode === 'multi';
            return (
              <button
                key={node.id}
                type="button"
                disabled={!interactive}
                onClick={interactive ? () => onToggleNode(node.id) : undefined}
                className={`flex shrink-0 items-center gap-1.5 rounded border-2 px-2 py-1 text-xs transition ${
                  isOpen
                    ? 'border-[var(--px-maroon)] bg-[var(--px-gold)]/40 font-bold'
                    : 'border-[var(--px-border)]/40 bg-[var(--px-surface)] hover:border-[var(--px-border)]'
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
                  size={20}
                />
                <span className="font-bold text-[var(--px-maroon)]">{ROLE_LABEL[node.role]}</span>
                {bubble !== null ? (
                  <span className="max-w-[160px] truncate text-[11px] text-[var(--px-muted)]">{bubble.text}</span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      <button
        type="button"
        onClick={onExpand}
        title="展开办公室"
        className="px-btn px-btn--icon shrink-0 bg-[var(--px-surface)]"
      >
        <PixelIcon name="chevronDown" size={12} />
      </button>
    </section>
  );
}
