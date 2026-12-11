import type { ReactElement } from 'react';

import type { EngineProfile, NodeRole, TaskNode } from '@crewdesk/shared';

import type { AgentActivity, LiveBubble } from '../../utils/officeActivity';
import { useCrewStore } from '../../stores/useCrewStore';
import { ROLE_LABEL } from '../../utils/statusMeta';
import { AgentSprite } from './AgentSprite';
import { PetBubble } from './PetBubble';

interface AgentDeskProps {
  role: NodeRole;
  engine: EngineProfile | undefined;
  node: TaskNode | null;
  standbyLabel?: string;
  handleBadge?: string;
  activity: AgentActivity;
  bubble: LiveBubble | null;
  isOpen: boolean;
  onClick?: () => void;
  compact?: boolean;
}

/**
 * 互动工位单元：椅子 + 角色 + 像素办公桌 + 实时状态显示器 + 桌宠气泡 + 铭牌。
 * 点击打开/关闭该 Agent 的独立挤压对话窗口。
 */
export function AgentDesk({
  role,
  engine,
  node,
  standbyLabel,
  handleBadge,
  activity,
  bubble,
  isOpen,
  onClick,
  compact = false,
}: AgentDeskProps): ReactElement {
  const adapter = engine?.adapterType ?? 'custom';
  const name = standbyLabel ?? engine?.displayName ?? node?.engineId ?? ROLE_LABEL[role];
  const isStandby = node === null;
  const isQuota = activity === 'quota' && node !== null;
  const needsAttention = activity === 'awaiting_approval';

  const screenBg =
    activity === 'running_cmd'
      ? '#163020'
      : activity === 'typing' || activity === 'planning' || activity === 'reviewing'
        ? '#1E293B'
        : activity === 'failed'
          ? '#451A1A'
          : '#3B2D26';

  const interactive = !isStandby && onClick !== undefined;

  return (
    <div
      className={`group relative flex flex-col items-center select-none ${
        interactive ? 'cursor-pointer' : 'cursor-default'
      }`}
      onClick={interactive ? onClick : undefined}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onClick();
              }
            }
          : undefined
      }
      aria-pressed={interactive ? isOpen : undefined}
      title={interactive ? `${name} · 点击${isOpen ? '关闭' : '打开'}对话窗口` : `${name}（待命）`}
    >
      {/* 桌宠实时气泡 */}
      <PetBubble
        bubble={bubble}
        placement={compact ? 'right' : 'top'}
        fallbackText={
          isStandby
            ? undefined
            : activity === 'awaiting_approval'
              ? '方案已就绪，请审批'
              : node.bubble.length > 0
                ? node.bubble.slice(0, 40)
                : undefined
        }
      />

      {/* 选中 / 待审批地面光圈 */}
      <div
        className={`relative flex flex-col items-center rounded-lg px-2 pt-0.5 pb-1 transition-transform ${
          interactive ? 'group-hover:-translate-y-0.5' : ''
        } ${
          isOpen
            ? 'bg-[var(--px-gold)]/30 ring-2 ring-[var(--px-maroon)]'
            : needsAttention
              ? 'anim-gold-pulse bg-[var(--px-gold)]/25 ring-2 ring-[var(--px-gold)]'
              : ''
        }`}
      >
        {/* 角色 + 像素办公桌 */}
        <div className="relative flex flex-col items-center">
          <div className={isStandby ? 'opacity-70' : ''}>
            <AgentSprite adapter={adapter} role={role} activity={activity} size={compact ? 42 : 52} />
          </div>

          {/* 像素书桌 + 显示器（压在角色腰部下方，营造坐姿纵深） */}
          <svg
            width={compact ? 72 : 88}
            height={compact ? 22 : 28}
            viewBox="0 0 88 28"
            className="-mt-3"
            aria-hidden="true"
          >
            {/* 桌面与桌腿 */}
            <rect x="4" y="13" width="80" height="8" rx="1.5" fill="#C99E6B" stroke="#3B2D26" strokeWidth="1.8" />
            <rect x="9" y="21" width="6" height="6" fill="#9A7248" stroke="#3B2D26" strokeWidth="1.4" />
            <rect x="73" y="21" width="6" height="6" fill="#9A7248" stroke="#3B2D26" strokeWidth="1.4" />

            {/* 显示器 */}
            <rect x="26" y="1" width="32" height="16" rx="2" fill="#3B2D26" stroke="#2C211B" strokeWidth="1.4" />
            <rect x="28.5" y="3" width="27" height="11.5" rx="1" fill={screenBg} />
            <rect x="39" y="17" width="6" height="2.5" fill="#3B2D26" />

            {/* 屏幕动态内容 */}
            {activity === 'running_cmd' ? (
              <g className="desk-screen-scroll">
                <rect x="31" y="5" width="12" height="1.6" fill="#4ADE80" />
                <rect x="31" y="8" width="20" height="1.6" fill="#86EFAC" />
                <rect x="31" y="11" width="15" height="1.6" fill="#4ADE80" />
              </g>
            ) : activity === 'typing' || activity === 'planning' || activity === 'reviewing' ? (
              <g className="desk-screen-scroll">
                <rect x="31" y="5" width="14" height="1.5" fill="#93C5FD" />
                <rect x="31" y="8" width="21" height="1.5" fill="#FDE68A" />
                <rect x="31" y="11" width="10" height="1.5" fill="#FCA5A5" />
              </g>
            ) : activity === 'failed' ? (
              <>
                <circle cx="42" cy="8.5" r="3" fill="#EF4444" />
                <circle cx="46" cy="2" r="3" fill="#9CA3AF" className="desk-smoke" />
              </>
            ) : (
              /* 休眠小星星 */
              <>
                <rect x="35" y="7" width="2" height="2" fill="#F4C95D" opacity="0.65" />
                <rect x="47" y="9" width="2" height="2" fill="#FFFDF8" opacity="0.5" />
              </>
            )}

            {/* 键盘 */}
            <rect x="33" y="19" width="18" height="2.5" rx="0.5" fill="#F4EFE6" stroke="#3B2D26" strokeWidth="1" />
          </svg>
        </div>

        {/* 工位铭牌：角色/代号 + 显示名 */}
        <div className="mt-0.5 flex items-center gap-1 rounded border border-[var(--px-border)]/45 bg-[var(--px-surface)]/95 px-1.5 py-0.5 text-[10px] leading-none shadow-[1px_1px_0px_var(--px-border)]">
          <span className="font-extrabold text-[var(--px-maroon)]">{handleBadge ?? ROLE_LABEL[role]}</span>
          <span className="max-w-[74px] truncate font-semibold text-[var(--px-ink)]">{name}</span>
          {isOpen ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--px-maroon)]" /> : null}
          {isQuota ? (
            <span
              className="h-2 w-2 rounded-full bg-[var(--px-red)] anim-pulse"
              title="额度受限"
            />
          ) : null}
        </div>
        {isQuota && node !== null ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              useCrewStore.getState().openHandoffModal(node.id);
            }}
            className="mt-1 rounded border border-[var(--px-border)] bg-[var(--px-red)] px-1.5 py-0.5 text-[10px] font-extrabold text-white shadow-[1px_1px_0px_var(--px-border)] hover:brightness-110"
          >
            换人接管
          </button>
        ) : null}
      </div>
    </div>
  );
}
