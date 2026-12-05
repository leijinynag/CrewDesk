import { useState, type ReactElement } from 'react';

import type { EngineStatus, Task, TaskStatus } from '@crewdesk/shared';

import { useCrewStore } from '../stores/useCrewStore';
import { PixelAvatar } from './PixelAvatar';

const TASK_STATUS_TEXT: Record<TaskStatus, string> = {
  idle: '空闲',
  planning: '规划中',
  awaiting_approval: '待确认',
  running: '执行中',
  merging: '合并中',
  reviewing: '审查中',
  paused_quota: '额度告急',
  awaiting_human: '等待人工',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
};

const ENGINE_STATUS_META: Record<EngineStatus, { label: string; dotClass: string }> = {
  available: { label: '在线', dotClass: 'bg-[var(--px-green)]' },
  unavailable: { label: '未安装', dotClass: 'bg-[var(--px-muted)]' },
  rate_limited: { label: '限流', dotClass: 'bg-[var(--px-amber)]' },
  unknown: { label: '未知', dotClass: 'bg-[var(--px-muted)]' },
};

function displayLocation(task: Task): string {
  if (task.branchName !== null && task.branchName.length > 0) return task.branchName;
  const parts = task.targetDir.split('/').filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? task.targetDir;
}

export function TaskSidebar(): ReactElement {
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const probing = useCrewStore((state) => state.probing);
  const selectTask = useCrewStore((state) => state.selectTask);
  const deleteTask = useCrewStore((state) => state.deleteTask);
  const probeEngines = useCrewStore((state) => state.probeEngines);
  const openNewTaskModal = useCrewStore((state) => state.openNewTaskModal);

  const [confirmingTaskId, setConfirmingTaskId] = useState<string | null>(null);

  return (
    <aside className="flex w-full shrink-0 flex-col gap-2.5 border-b-2 border-[var(--px-border)] bg-[var(--px-surface-2)] p-3 lg:h-full lg:w-64 lg:border-b-0 lg:border-r-2">
      <div className="flex items-center justify-between border-b-2 border-[var(--px-border)]/20 pb-2">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded border-2 border-[var(--px-border)] bg-[var(--px-maroon)] font-extrabold text-[var(--px-gold)]">
            CD
          </div>
          <span className="text-xs font-extrabold uppercase tracking-wide text-[var(--px-maroon)]">
            CrewDesk 任务池
          </span>
        </div>
        <button
          onClick={openNewTaskModal}
          className="px-btn bg-[var(--px-gold)] px-2 py-1 text-xs font-bold text-[var(--px-ink)]"
        >
          + 新建任务
        </button>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible">
        {tasks.map((task) => {
          const engine = engines.find((item) => item.id === task.defaultEngineId);
          const active = task.id === activeTaskId;
          const confirming = task.id === confirmingTaskId;

          return (
            <div
              key={task.id}
              className={`min-w-[220px] rounded-md border-2 p-2.5 transition lg:min-w-0 ${
                active
                  ? 'border-[var(--px-border)] bg-[var(--px-surface)] shadow-[3px_3px_0px_var(--px-border)]'
                  : 'border-[var(--px-border)]/35 bg-[var(--px-bg)]/70 hover:bg-[var(--px-surface)]'
              }`}
            >
              <button
                className="block w-full text-left"
                onClick={() => {
                  setConfirmingTaskId(null);
                  void selectTask(task.id);
                }}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate text-xs font-bold">{task.title}</span>
                  {task.status === 'paused_quota' ? (
                    <span className="anim-pulse h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--px-red)]" />
                  ) : null}
                </div>
                <div className="mt-0.5 truncate font-mono text-xs text-[var(--px-muted)]">
                  {displayLocation(task)}
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span
                    className={`text-xs font-semibold ${
                      task.status === 'paused_quota'
                        ? 'text-[var(--px-red)]'
                        : task.status === 'failed'
                          ? 'text-[var(--px-red)]'
                          : task.status === 'idle'
                            ? 'text-[var(--px-muted)]'
                            : 'text-[var(--px-maroon)]'
                    }`}
                  >
                    {TASK_STATUS_TEXT[task.status]}
                  </span>
                  <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status="idle" size={20} />
                </div>
              </button>

              <div className="mt-2 flex items-center justify-end gap-1.5">
                {confirming ? (
                  <>
                    <button
                      onClick={() => setConfirmingTaskId(null)}
                      className="px-btn bg-[var(--px-surface-2)] px-2 py-0.5 text-xs font-bold"
                    >
                      取消
                    </button>
                    <button
                      onClick={() => {
                        void deleteTask(task.id);
                        setConfirmingTaskId(null);
                      }}
                      className="px-btn bg-[var(--px-red)] px-2 py-0.5 text-xs font-bold text-white"
                    >
                      确认删除
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() => setConfirmingTaskId(task.id)}
                    className="px-btn bg-[var(--px-surface-2)] px-2 py-0.5 text-xs font-bold text-[var(--px-red)]"
                  >
                    删除
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {tasks.length === 0 ? (
          <div className="rounded-md border-2 border-dashed border-[var(--px-border)]/40 p-3 text-center text-xs text-[var(--px-muted)]">
            暂无并行任务，点击右上角「+ 新建任务」开始。
          </div>
        ) : null}
      </div>

      <div className="mt-auto hidden px-card bg-[var(--px-surface)] p-2.5 text-xs lg:block">
        <div className="flex items-center justify-between gap-2">
          <span className="font-bold text-[var(--px-maroon)]">🖥 本机 CLI 引擎状态</span>
          <button
            onClick={() => void probeEngines()}
            disabled={probing}
            className="px-btn bg-[var(--px-surface-2)] px-2 py-0.5 text-xs font-bold disabled:opacity-55"
          >
            {probing ? '探测中…' : '🔄 重新探测'}
          </button>
        </div>

        <div className="mt-2 space-y-1.5">
          {engines.length === 0 ? (
            <div className="text-[var(--px-muted)]">尚未探测到本机 CLI 引擎。</div>
          ) : (
            engines.map((engine) => {
              const meta = ENGINE_STATUS_META[engine.status];
              return (
                <div key={engine.id} className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dotClass}`} />
                    <PixelAvatar adapter={engine.adapterType} status="idle" size={16} />
                    <span className="truncate font-semibold">{engine.displayName}</span>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="text-xs leading-tight text-[var(--px-muted)]">{meta.label}</div>
                    <div className="max-w-[110px] truncate font-mono text-xs text-[var(--px-muted)]">
                      {engine.version ?? '未知版本'}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
}
