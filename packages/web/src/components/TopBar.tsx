import type { ReactElement } from 'react';

import type { OrchestrationMode } from '@crewdesk/shared';

import { useCrewStore } from '../stores/useCrewStore';
import { PixelAvatar } from './PixelAvatar';

const SSE_STATUS_META: Record<'connecting' | 'connected' | 'reconnecting' | 'disconnected', { label: string; dotClass: string }> = {
  connecting: { label: '连接中', dotClass: 'bg-[var(--px-amber)] anim-pulse' },
  connected: { label: '实时', dotClass: 'bg-[var(--px-green)] anim-pulse' },
  reconnecting: { label: '重连中', dotClass: 'bg-[var(--px-amber)] anim-pulse' },
  disconnected: { label: '未连接', dotClass: 'bg-[var(--px-muted)]' },
};

export function TopBar(): ReactElement {
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const sseStatus = useCrewStore((state) => state.sseStatus);
  const toggleOrchestrationMode = useCrewStore((state) => state.toggleOrchestrationMode);
  const stopActiveTask = useCrewStore((state) => state.stopActiveTask);

  const task = tasks.find((item) => item.id === activeTaskId);
  const engine = task === undefined ? undefined : engines.find((item) => item.id === task.defaultEngineId);
  const isRunning = task?.status === 'running';

  const onToggleMode = (): void => {
    if (task === undefined) return;
    const next: OrchestrationMode = task.orchestrationMode === 'single' ? 'multi' : 'single';
    void toggleOrchestrationMode(next);
  };

  const sseMeta = SSE_STATUS_META[sseStatus] ?? SSE_STATUS_META.disconnected;

  return (
    <div className="shrink-0 border-b-2 border-[var(--px-border)] bg-[var(--px-maroon)] text-[var(--px-surface)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="min-w-0">
            <div className="truncate text-sm font-bold">
              {task === undefined ? 'CrewDesk 单 Agent 极简工作台' : task.title}
            </div>
            {task === undefined ? (
              <div className="text-xs opacity-80">从左侧选择或创建一个本地任务开始 Coding</div>
            ) : (
              <div className="flex items-center gap-1.5 text-xs opacity-85">
                {task.isGitRepo ? (
                  <span className="rounded border border-[var(--px-gold)]/60 bg-white/10 px-1.5 py-0.5 font-mono">
                    {task.branchName ?? 'git worktree'}
                  </span>
                ) : (
                  <span className="rounded border border-[var(--px-gold)]/60 bg-white/10 px-1.5 py-0.5">
                    📁 非 Git 目录
                  </span>
                )}
                <span className="hidden font-mono text-xs opacity-70 sm:inline">{task.targetDir}</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {task !== undefined ? (
            <>
              <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status="idle" size={30} />
              <div className="mr-1 hidden text-right sm:block">
                <div className="text-xs font-bold">{engine?.displayName ?? '本机 Agent'}</div>
                {task.defaultModel !== null && task.defaultModel !== 'default' ? (
                  <div className="max-w-[180px] truncate font-mono text-xs opacity-80">
                    {task.defaultModel}
                  </div>
                ) : null}
              </div>

              <button
                onClick={onToggleMode}
                aria-pressed={task.orchestrationMode === 'multi'}
                className="flex items-center gap-2 rounded border-2 border-[var(--px-gold)] px-2 py-1 text-xs font-bold"
                title="切换多 Agent 协作模式（Phase 2 编排即将启用）"
              >
                <span>多 Agent 模式</span>
                <span
                  className={`relative inline-flex h-4 w-8 items-center rounded-full border ${
                    task.orchestrationMode === 'multi'
                      ? 'border-[var(--px-gold)] bg-[var(--px-gold)]'
                      : 'border-[var(--px-surface)]/70 bg-white/20'
                  }`}
                >
                  <span
                    className={`inline-block h-3 w-3 rounded-full bg-[var(--px-maroon)] transition-transform ${
                      task.orchestrationMode === 'multi' ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </span>
              </button>
            </>
          ) : null}

          <div className="flex items-center gap-1.5 rounded border border-white/30 px-2 py-1 text-xs">
            <span className={`h-2 w-2 rounded-full ${sseMeta.dotClass}`} />
            <span>{sseMeta.label}</span>
          </div>

          {isRunning && task !== undefined ? (
            <button
              onClick={() => void stopActiveTask()}
              className="px-btn bg-[var(--px-gold)] px-3 py-1 text-xs font-extrabold text-[var(--px-ink)]"
            >
              ⏹ 停止执行
            </button>
          ) : null}
        </div>
      </div>

      {/* 多 Agent 模式开启时展示紧凑预告条；关闭时完全隐藏，保持单 Agent 极简高效。 */}
      {task !== undefined && task.orchestrationMode === 'multi' ? (
        <div className="border-t-2 border-[var(--px-border)] bg-[var(--px-gold)] px-4 py-1.5 text-xs font-bold text-[var(--px-ink)]">
          🏢 多 Agent 像素办公室 · Phase 2 编排即将启用（当前仍由单 Agent 直接执行）
        </div>
      ) : null}
    </div>
  );
}
