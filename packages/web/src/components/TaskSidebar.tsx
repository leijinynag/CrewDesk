import { useState, type ReactElement } from 'react';

import type { Task } from '@crewdesk/shared';

import { useCrewStore } from '../stores/useCrewStore';
import { chipClassForTone, ENGINE_STATUS_META, TASK_STATUS_META } from '../utils/statusMeta';
import { PixelAvatar } from './PixelAvatar';
import { PixelIcon } from './ui/PixelIcon';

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
  const sidebarCollapsed = useCrewStore((state) => state.sidebarCollapsed);
  const selectTask = useCrewStore((state) => state.selectTask);
  const deleteTask = useCrewStore((state) => state.deleteTask);
  const probeEngines = useCrewStore((state) => state.probeEngines);
  const openNewTaskModal = useCrewStore((state) => state.openNewTaskModal);
  const toggleSidebarCollapsed = useCrewStore((state) => state.toggleSidebarCollapsed);

  const [menuTaskId, setMenuTaskId] = useState<string | null>(null);

  // 折叠态：56px 紧凑图标栏
  if (sidebarCollapsed) {
    return (
      <aside className="hidden h-full w-14 shrink-0 flex-col items-center gap-2 border-r-2 border-[var(--px-border)] bg-[var(--px-surface-2)] py-2.5 lg:flex">
        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          title="展开侧栏"
          className="flex h-8 w-8 items-center justify-center rounded border-2 border-[var(--px-border)] bg-[var(--px-maroon)] text-xs font-extrabold text-[var(--px-gold)]"
        >
          CD
        </button>

        <button
          type="button"
          onClick={openNewTaskModal}
          title="新建任务"
          className="px-btn px-btn--gold px-btn--icon"
        >
          <PixelIcon name="plus" size={13} />
        </button>

        <div className="px-scroll flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto py-1">
          {tasks.map((task) => {
            const engine = engines.find((e) => e.id === task.defaultEngineId);
            const active = task.id === activeTaskId;
            return (
              <button
                key={task.id}
                type="button"
                onClick={() => void selectTask(task.id)}
                title={`${task.title} · ${TASK_STATUS_META[task.status].label}`}
                className={`rounded-md border-2 p-1 transition ${
                  active
                    ? 'border-[var(--px-maroon)] bg-[var(--px-surface)] shadow-[2px_2px_0px_var(--px-maroon)]'
                    : 'border-transparent hover:border-[var(--px-border)]/40 hover:bg-[var(--px-surface)]'
                }`}
              >
                <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status="idle" size={24} />
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          title="展开侧栏"
          className="px-btn px-btn--ghost px-btn--icon"
        >
          <PixelIcon name="chevronRight" size={13} />
        </button>
      </aside>
    );
  }

  return (
    <aside className="flex w-full shrink-0 flex-col gap-2.5 border-b-2 border-[var(--px-border)] bg-[var(--px-surface-2)] p-3 lg:h-full lg:w-60 lg:border-b-0 lg:border-r-2">
      {/* 头部：Logo + 新建 + 折叠 */}
      <div className="flex items-center justify-between border-b-2 border-[var(--px-line)] pb-2">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded border-2 border-[var(--px-border)] bg-[var(--px-maroon)] text-xs font-extrabold text-[var(--px-gold)]">
            CD
          </div>
          <span className="text-xs font-extrabold tracking-wide text-[var(--px-maroon)]">任务</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={openNewTaskModal}
            className="px-btn px-btn--gold px-2 py-1"
            title="新建任务"
          >
            <PixelIcon name="plus" size={11} />
            <span>新建</span>
          </button>
          <button
            type="button"
            onClick={toggleSidebarCollapsed}
            title="收起侧栏"
            className="px-btn px-btn--ghost px-btn--icon hidden lg:inline-flex"
          >
            <PixelIcon name="chevronLeft" size={12} />
          </button>
        </div>
      </div>

      {/* 任务列表 */}
      <div className="px-scroll flex min-h-0 flex-1 gap-2 overflow-x-auto pb-1 lg:flex-col lg:overflow-y-auto lg:overflow-x-hidden">
        {tasks.map((task) => {
          const engine = engines.find((item) => item.id === task.defaultEngineId);
          const active = task.id === activeTaskId;
          const menuOpen = task.id === menuTaskId;
          const statusMeta = TASK_STATUS_META[task.status];

          return (
            <div
              key={task.id}
              className={`group relative min-w-[200px] rounded-[6px] border-2 p-2.5 transition lg:min-w-0 ${
                active
                  ? 'border-[var(--px-border)] bg-[var(--px-surface)] shadow-[var(--px-shadow-sm)]'
                  : 'border-[var(--px-line)] bg-[var(--px-bg)]/75 hover:border-[var(--px-border)]/60 hover:bg-[var(--px-surface)]'
              }`}
            >
              <button
                type="button"
                className="block w-full pr-6 text-left"
                onClick={() => {
                  setMenuTaskId(null);
                  void selectTask(task.id);
                }}
              >
                <div className="truncate text-xs font-bold text-[var(--px-ink)]">{task.title}</div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--px-muted)]">
                  {displayLocation(task)}
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className={chipClassForTone(statusMeta.tone)}>{statusMeta.label}</span>
                  <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status="idle" size={18} />
                </div>
              </button>

              {/* 悬停更多操作按钮，替代常驻删除按钮 */}
              <button
                type="button"
                aria-label="更多操作"
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuTaskId(menuOpen ? null : task.id);
                }}
                className={`px-btn px-btn--ghost px-btn--icon absolute right-1.5 top-1.5 h-6 w-6 transition-opacity ${
                  menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                }`}
              >
                <PixelIcon name="more" size={12} />
              </button>

              {menuOpen ? (
                <div className="mt-2 flex items-center justify-end gap-1.5 border-t border-[var(--px-line)] pt-2">
                  <button
                    type="button"
                    onClick={() => setMenuTaskId(null)}
                    className="px-btn px-2 py-0.5 text-[11px]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void deleteTask(task.id);
                      setMenuTaskId(null);
                    }}
                    className="px-btn px-btn--danger px-2 py-0.5 text-[11px]"
                  >
                    <PixelIcon name="trash" size={10} />
                    删除
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}

        {tasks.length === 0 ? (
          <div className="rounded-[6px] border-2 border-dashed border-[var(--px-line)] p-4 text-center text-xs text-[var(--px-muted)]">
            还没有任务
          </div>
        ) : null}
      </div>

      {/* 底部引擎紧凑条：一排头像 + 状态点，悬停显示版本号 */}
      <div className="mt-auto hidden rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-surface)] p-2 shadow-[var(--px-shadow-sm)] lg:block">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-extrabold text-[var(--px-maroon)]">引擎</span>
          <button
            type="button"
            onClick={() => void probeEngines()}
            disabled={probing}
            title="重新探测"
            className="px-btn px-btn--ghost px-btn--icon h-6 w-6"
          >
            <PixelIcon name="refresh" size={11} className={probing ? 'anim-pulse' : ''} />
          </button>
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          {engines.length === 0 ? (
            <span className="text-[11px] text-[var(--px-muted)]">无可用引擎</span>
          ) : (
            engines.map((engine) => {
              const meta = ENGINE_STATUS_META[engine.status];
              return (
                <div
                  key={engine.id}
                  title={`${engine.displayName} · ${meta.label}${engine.version ? ` (${engine.version})` : ''}`}
                  className="relative flex items-center gap-1 rounded border border-[var(--px-line)] bg-[var(--px-bg)] px-1.5 py-1"
                >
                  <PixelAvatar adapter={engine.adapterType} status="idle" size={18} />
                  <span className="text-[11px] font-bold">{engine.id}</span>
                  <span className={`h-2 w-2 rounded-full ${meta.dotClass}`} />
                </div>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
}
