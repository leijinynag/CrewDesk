import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react';

import { useCrewStore } from '../stores/useCrewStore';
import { LiveDiffPane } from './LiveDiffPane';
import { PixelIcon } from './ui/PixelIcon';

/**
 * 右侧挤压式 Diff 抽屉：
 * - 默认收起，右边缘露出竖排「Diff」按钮与未读脉冲红点；
 * - 展开后以 flex 兄弟元素挤窄主内容区（非遮挡浮层），左边缘支持拖拽调宽；
 * - 全局支持 ⌘/Ctrl + D 快捷切换。
 */
export function DiffDrawer(): ReactElement | null {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const diffByTask = useCrewStore((state) => state.diffByTask);
  const diffDrawerOpen = useCrewStore((state) => state.diffDrawerOpen);
  const diffDrawerWidth = useCrewStore((state) => state.diffDrawerWidth);
  const diffUnseenByTask = useCrewStore((state) => state.diffUnseenByTask);
  const toggleDiffDrawer = useCrewStore((state) => state.toggleDiffDrawer);
  const setDiffDrawerWidth = useCrewStore((state) => state.setDiffDrawerWidth);

  const dragStartRef = useRef<{ x: number; width: number } | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        toggleDiffDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleDiffDrawer]);

  if (activeTaskId === null) return null;

  const diff = diffByTask[activeTaskId];
  const hasUnseen = diffUnseenByTask[activeTaskId] === true;
  const totalChanges = (diff?.totalAdditions ?? 0) + (diff?.totalDeletions ?? 0);
  const fileCount = diff?.isGitRepo ? (diff.files.length ?? 0) : (diff?.workspaceFiles?.length ?? 0);

  const onPointerDownResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = { x: event.clientX, width: diffDrawerWidth };
  };

  const onPointerMoveResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const start = dragStartRef.current;
    if (start === null) return;
    setDiffDrawerWidth(start.width + (start.x - event.clientX));
  };

  const onPointerUpResize = (): void => {
    dragStartRef.current = null;
  };

  return (
    <div className="flex h-full shrink-0">
      {/* 展开时的挤压抽屉本体 */}
      {diffDrawerOpen ? (
        <aside
          className="relative flex h-full shrink-0 border-l-2 border-[var(--px-border)] bg-[var(--px-surface)]"
          style={{ width: `min(${diffDrawerWidth}px, 50vw)` }}
        >
          {/* 左边缘调宽手柄 */}
          <div
            onPointerDown={onPointerDownResize}
            onPointerMove={onPointerMoveResize}
            onPointerUp={onPointerUpResize}
            title="拖拽调整 Diff 宽度"
            className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-ew-resize hover:bg-[var(--px-gold)]/70"
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <LiveDiffPane onClose={toggleDiffDrawer} />
          </div>
        </aside>
      ) : null}

      {/* 右侧边缘竖排唤出/收起按钮 */}
      <button
        type="button"
        onClick={toggleDiffDrawer}
        title={diffDrawerOpen ? '收起改动面板 (⌘D)' : '展开改动面板 (⌘D)'}
        aria-expanded={diffDrawerOpen}
        className={`relative flex w-8 shrink-0 flex-col items-center justify-center gap-2 border-l-2 border-[var(--px-border)] transition ${
          diffDrawerOpen
            ? 'bg-[var(--px-maroon)] text-[var(--px-surface)]'
            : 'bg-[var(--px-surface-2)] text-[var(--px-ink)] hover:bg-[var(--px-gold)]/55'
        }`}
      >
        {hasUnseen && !diffDrawerOpen ? (
          <span
            aria-label="有新改动"
            className="anim-pulse absolute right-1.5 top-2.5 h-2 w-2 rounded-full bg-[var(--px-red)]"
          />
        ) : null}

        <PixelIcon name="diff" size={14} />

        <span
          className="font-mono text-[11px] font-extrabold tracking-widest"
          style={{ writingMode: 'vertical-rl' }}
        >
          DIFF
        </span>

        {totalChanges > 0 ? (
          <span className="rounded bg-[var(--px-green)] px-1 py-0.5 font-mono text-[10px] font-bold text-white">
            +{diff?.totalAdditions ?? 0}
          </span>
        ) : fileCount > 0 ? (
          <span className="rounded bg-[var(--px-border)]/15 px-1 py-0.5 font-mono text-[10px] font-bold">
            {fileCount}
          </span>
        ) : null}
      </button>
    </div>
  );
}
