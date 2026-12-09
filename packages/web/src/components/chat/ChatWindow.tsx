import type { ReactElement } from 'react';

import type { EngineProfile, NormalizedEvent, TaskNode } from '@crewdesk/shared';

import { useStickToBottom } from '../../hooks/useStickToBottom';
import { chipClassForTone, NODE_STATUS_META, ROLE_LABEL } from '../../utils/statusMeta';
import { PixelAvatar } from '../PixelAvatar';
import { PixelIcon } from '../ui/PixelIcon';
import { NodeTranscript } from './NodeTranscript';

interface ChatWindowProps {
  node: TaskNode;
  engine: EngineProfile | undefined;
  events: NormalizedEvent[];
  maximized: boolean;
  onHandoff: () => void;
  onClose: () => void;
  onToggleMaximize: () => void;
}

/**
 * 独立 Agent 对话窗口：
 * - 挤压并排布局（min-width 320px，双击标题栏可最大化/还原）；
 * - 独立像素滚动条 + 智能吸底；
 * - Worker 窗口顶部展示 Boss 派发的「任务单」，还原真实工作对话感。
 */
export function ChatWindow({
  node,
  engine,
  events,
  maximized,
  onHandoff,
  onClose,
  onToggleMaximize,
}: ChatWindowProps): ReactElement {
  const { containerRef, hasUnread, scrollToBottom, onScroll } = useStickToBottom(events.length);

  const statusMeta = NODE_STATUS_META[node.status];
  const engineName = engine?.displayName ?? node.engineId;
  const avatarStatus =
    node.status === 'paused_quota'
      ? 'paused_quota'
      : node.status === 'done'
        ? 'done'
        : node.status === 'failed'
          ? 'failed'
          : node.status === 'working'
            ? 'working'
            : 'idle';

  return (
    <section
      className={`anim-chat-in relative flex min-h-0 flex-col border-r-2 border-[var(--px-border)] bg-[var(--px-bg)] last:border-r-0 ${
        maximized ? 'min-w-full flex-1' : 'min-w-[320px] flex-1 basis-0'
      }`}
    >
      {/* 窗口标题栏：双击最大化 / 还原 */}
      <div
        onDoubleClick={onToggleMaximize}
        title="双击最大化或还原窗口"
        className="px-panel__header cursor-pointer select-none"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status={avatarStatus} size={20} />
          <span className="truncate text-xs font-extrabold text-[var(--px-ink)]">{engineName}</span>
          <span className="px-chip px-chip--neutral">{ROLE_LABEL[node.role]}</span>
          <span className={chipClassForTone(statusMeta.tone)}>{statusMeta.label}</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onHandoff}
            title="导出 Handoff 快照或切换引擎接管该节点"
            className={`px-btn py-0.5 text-[11px] ${
              node.status === 'paused_quota'
                ? 'border-[var(--px-red)] bg-[var(--px-red)] text-white'
                : 'px-btn--ghost'
            }`}
          >
            <PixelIcon name="refresh" size={10} />
            <span>接管</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            title="关闭窗口"
            className="px-btn px-btn--ghost px-btn--icon h-6 w-6"
          >
            <PixelIcon name="close" size={11} />
          </button>
        </div>
      </div>

      {/* 独立滚动内容区 */}
      <div ref={containerRef} onScroll={onScroll} className="px-scroll min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {node.role === 'worker' && node.brief.trim().length > 0 ? (
          <div className="rounded-[6px] border-2 border-[var(--px-border)] bg-[#FFF8E6] p-2.5 shadow-[2px_2px_0px_var(--px-border)]">
            <div className="mb-1 flex items-center gap-1.5 text-[11px] font-extrabold text-[var(--px-maroon)]">
              <PixelIcon name="clipboard" size={12} />
              <span>任务单</span>
            </div>
            <div className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--px-ink)]">{node.brief}</div>
          </div>
        ) : null}

        <NodeTranscript nodeId={node.id} node={node} engine={engine} events={events} headless />
      </div>

      {/* 向上翻阅时的未读回底提示 */}
      {hasUnread ? (
        <button
          type="button"
          onClick={scrollToBottom}
          className="px-btn px-btn--gold absolute bottom-3 right-4 z-10 py-1 text-[11px]"
        >
          ↓ 新消息
        </button>
      ) : null}
    </section>
  );
}
