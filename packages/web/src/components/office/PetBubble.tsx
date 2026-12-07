import { useEffect, useRef, useState, type ReactElement } from 'react';

import type { LiveBubble } from '../../utils/officeActivity';

interface PetBubbleProps {
  bubble: LiveBubble | null;
  fallbackText?: string;
  /** 'top' 悬浮于角色头顶（完整办公室）；'right' 悬浮于角色右侧（单 Agent 迷你条防裁切）。 */
  placement?: 'top' | 'right';
}

const THROTTLE_MS = 300;
const IDLE_COLLAPSE_MS = 8000;

const KIND_STYLE: Record<LiveBubble['kind'], string> = {
  cmd: 'border-[var(--px-border)] bg-[#241C18] text-[#A7F3D0] font-mono',
  say: 'border-[var(--px-border)] bg-[var(--px-surface)] text-[var(--px-ink)]',
  think: 'border-[var(--px-border)]/50 bg-[var(--px-bg)] text-[var(--px-muted)] italic',
  tool: 'border-[var(--px-border)] bg-[#FFF8E6] text-[var(--px-ink)]',
  error: 'border-[var(--px-red)] bg-[#FDE7E7] text-[#9B2222] font-bold',
  warn: 'border-[var(--px-amber)] bg-[#FEF0D5] text-[#9A4E04] font-bold',
  done: 'border-[var(--px-green)] bg-[#E4F5EA] text-[#1B5E38] font-semibold',
};

/**
 * 桌宠式头顶实时 SSE 气泡：
 * - 300ms 节流避免高频流式 delta 造成视觉闪烁；
 * - 连续 8 秒无新事件时自动收拢成低调小点（悬停可展开），新事件到来时重新弹出。
 */
export function PetBubble({ bubble, fallbackText, placement = 'top' }: PetBubbleProps): ReactElement | null {
  const [displayed, setDisplayed] = useState<LiveBubble | null>(bubble);
  const [staleCollapsed, setStaleCollapsed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const lastUpdateRef = useRef<number>(0);

  useEffect(() => {
    if (bubble === null) {
      setDisplayed(null);
      return;
    }

    const now = Date.now();
    const elapsed = now - lastUpdateRef.current;

    const apply = (): void => {
      lastUpdateRef.current = Date.now();
      setDisplayed(bubble);
      // 终态（完成/报错/告警）常驻可读，不缩成省略点；运行态 8 秒无更新后缩起。
      if (bubble.kind === 'error' || bubble.kind === 'warn' || bubble.kind === 'done') {
        setStaleCollapsed(false);
      } else {
        setStaleCollapsed(false);
      }
    };

    if (elapsed >= THROTTLE_MS || displayed?.kind !== bubble.kind) {
      apply();
      return;
    }

    const timer = window.setTimeout(apply, THROTTLE_MS - elapsed);
    return () => window.clearTimeout(timer);
  }, [bubble, displayed?.kind]);

  useEffect(() => {
    if (displayed === null) return;
    if (displayed.kind === 'error' || displayed.kind === 'warn' || displayed.kind === 'done') {
      return;
    }
    const timer = window.setTimeout(() => setStaleCollapsed(true), IDLE_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [displayed]);

  const text = displayed?.text ?? fallbackText;
  if (text === undefined || text.length === 0) return null;

  const kind = displayed?.kind ?? 'say';
  const collapsed = staleCollapsed && !hovered;

  if (collapsed) {
    return (
      <div
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        title={text}
        className={
          placement === 'right'
            ? 'pointer-events-auto absolute left-full top-1/2 ml-2 -translate-y-1/2 rounded-full border border-[var(--px-border)]/50 bg-[var(--px-surface)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--px-muted)] shadow-sm'
            : 'pointer-events-auto absolute bottom-full left-1/2 mb-1 -translate-x-1/2 rounded-full border border-[var(--px-border)]/50 bg-[var(--px-surface)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--px-muted)] shadow-sm'
        }
      >
        …
      </div>
    );
  }

  if (placement === 'right') {
    return (
      <div
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        title={text}
        className={`pointer-events-auto absolute left-full top-1/2 z-20 ml-2.5 w-max max-w-[260px] -translate-y-1/2 rounded-[5px] border-2 px-2.5 py-1 text-[11px] leading-tight shadow-[2px_2px_0px_var(--px-border)] ${KIND_STYLE[kind]}`}
      >
        <div className="line-clamp-2 break-words">
          {kind === 'cmd' ? <span className="mr-1 opacity-75">$</span> : null}
          {text}
        </div>
        <span
          aria-hidden="true"
          className="absolute -left-[6px] top-1/2 h-2 w-2 -translate-y-1/2 rotate-45 border-b-2 border-l-2 border-[var(--px-border)] bg-inherit"
        />
      </div>
    );
  }

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={text}
      className={`pet-bubble pointer-events-auto absolute bottom-full left-1/2 z-20 mb-1.5 w-max max-w-[172px] -translate-x-1/2 rounded-[5px] border-2 px-2 py-1 text-[11px] leading-tight shadow-[2px_2px_0px_var(--px-border)] ${KIND_STYLE[kind]}`}
    >
      <div className="line-clamp-2 break-words">
        {kind === 'cmd' ? <span className="mr-1 opacity-75">$</span> : null}
        {text}
      </div>
      {/* 像素气泡尖角 */}
      <span
        aria-hidden="true"
        className="absolute -bottom-[6px] left-1/2 h-2 w-2 -translate-x-1/2 rotate-45 border-b-2 border-r-2 border-[var(--px-border)] bg-inherit"
      />
    </div>
  );
}
