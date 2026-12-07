import type { ReactElement } from 'react';

import type { OrchestrationMode, TaskStatus } from '@crewdesk/shared';

import { useCrewStore } from '../stores/useCrewStore';
import { chipClassForTone, TASK_STATUS_META } from '../utils/statusMeta';
import { PixelAvatar } from './PixelAvatar';
import { PixelIcon } from './ui/PixelIcon';

const SSE_DOT_META: Record<'connecting' | 'connected' | 'reconnecting' | 'disconnected', { label: string; dotClass: string }> = {
  connecting: { label: '连接中', dotClass: 'bg-[var(--px-amber)] anim-pulse' },
  connected: { label: '已连接', dotClass: 'bg-[var(--px-green)] anim-pulse' },
  reconnecting: { label: '重连中', dotClass: 'bg-[var(--px-amber)] anim-pulse' },
  disconnected: { label: '未连接', dotClass: 'bg-[var(--px-muted)]' },
};

const RUNNING_STATUSES: TaskStatus[] = ['planning', 'running', 'merging', 'reviewing'];

export function TopBar(): ReactElement {
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const sseStatus = useCrewStore((state) => state.sseStatus);
  const requestSwitchMode = useCrewStore((state) => state.requestSwitchMode);
  const requestSwitchEngine = useCrewStore((state) => state.requestSwitchEngine);
  const stopActiveTask = useCrewStore((state) => state.stopActiveTask);
  const openTeamConfigModal = useCrewStore((state) => state.openTeamConfigModal);

  const task = tasks.find((item) => item.id === activeTaskId);
  const engine = task === undefined ? undefined : engines.find((item) => item.id === task.defaultEngineId);
  const isMulti = task?.orchestrationMode === 'multi';
  const isRunning = task !== undefined && RUNNING_STATUSES.includes(task.status);
  const sseMeta = SSE_DOT_META[sseStatus] ?? SSE_DOT_META.disconnected;

  const setMode = (next: OrchestrationMode): void => {
    if (task === undefined || task.orchestrationMode === next) return;
    requestSwitchMode(next);
  };

  return (
    <header className="flex h-[50px] shrink-0 items-center justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-maroon)] px-3.5 text-[var(--px-surface)]">
      {/* 左侧：任务标题与分支/路径 */}
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-extrabold">
            {task === undefined ? 'CrewDesk' : task.title}
          </div>
          {task !== undefined ? (
            <div className="flex items-center gap-1.5 text-[11px] opacity-85">
              <span className="inline-flex items-center gap-1 rounded border border-[var(--px-gold)]/55 bg-white/10 px-1.5 py-0.5 font-mono">
                <PixelIcon name={task.isGitRepo ? 'branch' : 'folder'} size={10} />
                <span>{task.isGitRepo ? (task.branchName ?? 'worktree') : '目录'}</span>
              </span>
              <span className="hidden truncate font-mono opacity-75 md:inline">{task.targetDir}</span>
            </div>
          ) : null}
        </div>
      </div>

      {/* 右侧：模式切换 + 状态/编队 + 连接指示点 + 停止 */}
      <div className="flex shrink-0 items-center gap-2">
        {task !== undefined ? (
          <>
            {/* 单 Agent 模式点击可触发换引擎确认弹窗；多 Agent 模式隐藏避免误解 */}
            {!isMulti ? (
              <button
                type="button"
                onClick={() => requestSwitchEngine()}
                title="更换默认引擎"
                className="hidden items-center gap-1.5 rounded border border-white/25 bg-black/15 px-2 py-0.5 transition hover:border-[var(--px-gold)] sm:flex"
              >
                <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status="idle" size={20} />
                <span className="max-w-[120px] truncate text-xs font-bold">
                  {engine?.displayName ?? 'Agent'}
                </span>
                <PixelIcon name="chevronDown" size={10} className="opacity-75" />
              </button>
            ) : (
              <>
                <span className={chipClassForTone(TASK_STATUS_META[task.status].tone)}>
                  {TASK_STATUS_META[task.status].label}
                </span>
                <button
                  type="button"
                  onClick={openTeamConfigModal}
                  title="编队配置"
                  className="px-btn px-btn--icon bg-[var(--px-maroon-dark)] text-[var(--px-gold)] border-[var(--px-gold)]/70"
                >
                  <PixelIcon name="gear" size={13} />
                </button>
              </>
            )}

            {/* 分段切换：单人 | 团队 */}
            <div
              role="group"
              aria-label="协作模式"
              className="flex overflow-hidden rounded-[5px] border-2 border-[var(--px-gold)] bg-[var(--px-maroon-dark)] text-xs font-bold"
            >
              <button
                type="button"
                aria-pressed={!isMulti}
                onClick={() => setMode('single')}
                className={`px-2 py-1 transition ${
                  !isMulti
                    ? 'bg-[var(--px-gold)] text-[var(--px-ink)]'
                    : 'text-[var(--px-surface)]/80 hover:text-white'
                }`}
              >
                单人
              </button>
              <button
                type="button"
                aria-pressed={isMulti}
                onClick={() => setMode('multi')}
                className={`px-2 py-1 transition ${
                  isMulti
                    ? 'bg-[var(--px-gold)] text-[var(--px-ink)]'
                    : 'text-[var(--px-surface)]/80 hover:text-white'
                }`}
              >
                团队
              </button>
            </div>
          </>
        ) : null}

        {/* 极简 SSE 状态指示点（悬停显示连接文案） */}
        <span
          title={`实时流：${sseMeta.label}`}
          aria-label={`实时流：${sseMeta.label}`}
          className="flex h-6 w-6 items-center justify-center rounded border border-white/25 bg-black/15"
        >
          <span className={`h-2 w-2 rounded-full ${sseMeta.dotClass}`} />
        </span>

        {isRunning && task !== undefined ? (
          <button
            type="button"
            onClick={() => void stopActiveTask()}
            className="px-btn px-btn--gold py-1"
          >
            <PixelIcon name="stop" size={11} />
            <span>停止</span>
          </button>
        ) : null}
      </div>
    </header>
  );
}
