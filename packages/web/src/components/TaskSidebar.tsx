import { useEffect, useRef, useState, type ReactElement } from 'react';

import type { AdapterType, Task, TaskStatus } from '@crewdesk/shared';

import {
  filterProjectGroups,
  groupTasksByProject,
  useCrewStore,
  type SidebarStatusFilter,
} from '../stores/useCrewStore';
import { countAttentionTasks } from '../platform/notificationCenter';
import { ENGINE_STATUS_META, TASK_STATUS_META, type ChipTone } from '../utils/statusMeta';
import { PixelAvatar, type AvatarStatus } from './PixelAvatar';
import { PixelIcon } from './ui/PixelIcon';

function dotClassForTone(tone: ChipTone): string {
  switch (tone) {
    case 'success':
      return 'bg-[var(--px-green)]';
    case 'warn':
      return 'bg-[var(--px-amber)]';
    case 'danger':
      return 'bg-[var(--px-red)]';
    case 'info':
      return 'bg-[var(--px-maroon)]';
    case 'neutral':
    default:
      return 'bg-[var(--px-muted)]';
  }
}

function isAnimatedTaskStatus(status: TaskStatus): boolean {
  return (
    status === 'running' ||
    status === 'planning' ||
    status === 'merging' ||
    status === 'reviewing'
  );
}

function avatarStatusForTask(status: TaskStatus): AvatarStatus {
  switch (status) {
    case 'running':
    case 'planning':
    case 'merging':
    case 'reviewing':
      return 'working';
    case 'completed':
      return 'done';
    case 'paused_quota':
      return 'paused_quota';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}

export function TaskSidebar(): ReactElement {
  const projects = useCrewStore((state) => state.projects);
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const probing = useCrewStore((state) => state.probing);
  const creatingProject = useCrewStore((state) => state.creatingProject);
  const sidebarCollapsed = useCrewStore((state) => state.sidebarCollapsed);
  const collapsedProjectIds = useCrewStore((state) => state.collapsedProjectIds);
  const sidebarQuery = useCrewStore((state) => state.sidebarQuery);
  const sidebarStatusFilter = useCrewStore((state) => state.sidebarStatusFilter);

  const toggleSidebarCollapsed = useCrewStore((state) => state.toggleSidebarCollapsed);
  const addProjectViaPicker = useCrewStore((state) => state.addProjectViaPicker);
  const openNewTaskModal = useCrewStore((state) => state.openNewTaskModal);
  const openNewTaskModalForProject = useCrewStore((state) => state.openNewTaskModalForProject);
  const openProjectSettings = useCrewStore((state) => state.openProjectSettings);
  const toggleProjectCollapsed = useCrewStore((state) => state.toggleProjectCollapsed);
  const selectTask = useCrewStore((state) => state.selectTask);
  const renameTask = useCrewStore((state) => state.renameTask);
  const deleteTask = useCrewStore((state) => state.deleteTask);
  const probeEngines = useCrewStore((state) => state.probeEngines);
  const setSidebarQuery = useCrewStore((state) => state.setSidebarQuery);
  const setSidebarStatusFilter = useCrewStore((state) => state.setSidebarStatusFilter);
  const openCommandPalette = useCrewStore((state) => state.openCommandPalette);

  const [menuTaskId, setMenuTaskId] = useState<string | null>(null);
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (renamingTaskId !== null) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingTaskId]);

  useEffect(() => {
    if (menuTaskId === null) return;
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-task-menu-root="true"]')) return;
      setMenuTaskId(null);
      setConfirmDeleteTaskId(null);
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [menuTaskId]);

  const resolveAdapter = (task: Task): AdapterType =>
    engines.find((item) => item.id === task.defaultEngineId)?.adapterType ?? 'claude';

  const startRename = (task: Task): void => {
    setMenuTaskId(null);
    setConfirmDeleteTaskId(null);
    setRenamingTaskId(task.id);
    setRenameDraft(task.title);
  };

  const commitRename = async (taskId: string): Promise<void> => {
    const trimmed = renameDraft.trim();
    if (trimmed.length === 0) {
      setRenamingTaskId(null);
      return;
    }
    const ok = await renameTask(taskId, trimmed);
    if (ok) {
      setRenamingTaskId(null);
    }
  };

  if (sidebarCollapsed) {
    return (
      <aside className="flex w-full shrink-0 items-center justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-surface-2)] p-2 lg:h-full lg:w-14 lg:flex-col lg:border-b-0 lg:border-r-2">
        <div className="flex items-center gap-1.5 lg:flex-col">
          <button
            type="button"
            onClick={toggleSidebarCollapsed}
            title="展开项目边栏"
            aria-label="展开项目边栏"
            className="px-btn px-btn--icon h-8 w-8 bg-[var(--px-surface)]"
          >
            <PixelIcon name="collapse" size={14} className="rotate-180" />
          </button>
          <button
            type="button"
            onClick={() => void addProjectViaPicker()}
            disabled={creatingProject}
            title="导入项目目录"
            aria-label="导入项目目录"
            className="px-btn px-btn--gold px-btn--icon h-8 w-8"
          >
            <PixelIcon name="plus" size={14} />
          </button>
        </div>

        <div className="hidden min-h-0 flex-1 flex-col items-center gap-1.5 overflow-y-auto py-1 lg:flex">
          {projects.map((project) => (
            <button
              key={project.id}
              type="button"
              title={`${project.name}（${project.rootPath}）`}
              onClick={() => {
                toggleSidebarCollapsed();
                if (collapsedProjectIds.includes(project.id)) {
                  toggleProjectCollapsed(project.id);
                }
              }}
              className="flex h-8 w-8 items-center justify-center rounded-[5px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] text-[11px] font-extrabold text-[var(--px-ink)] hover:border-[var(--px-border)]"
            >
              <PixelIcon name={project.pinned ? 'pin' : 'folder'} size={13} />
            </button>
          ))}
        </div>

        <div
          title={`可用引擎：${engines.filter((e) => e.status === 'available').length}/${engines.length}`}
          className="hidden rounded border border-[var(--px-line)] bg-[var(--px-surface)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--px-muted)] lg:block"
        >
          {engines.filter((e) => e.status === 'available').length}/{engines.length}
        </div>
      </aside>
    );
  }

  const projectGroups = groupTasksByProject(projects, tasks);
  const isFiltering = sidebarQuery.trim().length > 0 || sidebarStatusFilter !== 'all';
  const visibleGroups = filterProjectGroups(projectGroups, sidebarQuery, sidebarStatusFilter);
  const attentionCount = countAttentionTasks(tasks);

  return (
    <aside className="flex w-full shrink-0 flex-col gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-surface-2)] p-2.5 lg:h-full lg:w-64 lg:border-b-0 lg:border-r-2">
      {/* 顶栏：品牌标志 + 导入项目 + 折叠 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded border-2 border-[var(--px-border)] bg-[var(--px-maroon)] text-[11px] font-extrabold text-white shadow-[var(--px-shadow-sm)]">
            CD
          </span>
          <span className="text-sm font-extrabold tracking-tight text-[var(--px-ink)]">项目</span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void addProjectViaPicker()}
            disabled={creatingProject}
            title="选择本地目录添加为项目"
            className="px-btn px-btn--gold px-2 py-1 text-[11px]"
          >
            <PixelIcon name="plus" size={11} />
            <span>{creatingProject ? '选择中…' : '项目'}</span>
          </button>
          <button
            type="button"
            onClick={toggleSidebarCollapsed}
            title="收起项目边栏"
            aria-label="收起项目边栏"
            className="px-btn px-btn--ghost px-btn--icon hidden h-7 w-7 lg:inline-flex"
          >
            <PixelIcon name="collapse" size={13} />
          </button>
        </div>
      </div>

      {/* 全局搜索过滤 + 状态过滤胶囊 */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 rounded-[5px] border-2 border-[var(--px-border)] bg-[var(--px-surface)] px-2 py-1">
          <PixelIcon name="search" size={11} className="shrink-0 text-[var(--px-muted)]" />
          <input
            value={sidebarQuery}
            onChange={(event) => setSidebarQuery(event.target.value)}
            placeholder="过滤项目、会话或分支…"
            aria-label="过滤项目或会话"
            className="min-w-0 flex-1 bg-transparent text-[11px] font-bold text-[var(--px-ink)] outline-none placeholder:font-normal placeholder:text-[var(--px-muted)]"
          />
          {sidebarQuery.length > 0 ? (
            <button
              type="button"
              onClick={() => setSidebarQuery('')}
              aria-label="清空搜索"
              className="rounded p-0.5 text-[var(--px-muted)] hover:bg-[var(--px-surface-2)] hover:text-[var(--px-ink)]"
            >
              <PixelIcon name="close" size={9} />
            </button>
          ) : (
            <button
              type="button"
              onClick={openCommandPalette}
              title="打开快速跳转面板 (⌘K)"
              className="rounded border border-[var(--px-line)] bg-[var(--px-bg)] px-1 font-mono text-[10px] font-bold text-[var(--px-muted)] hover:border-[var(--px-border)] hover:text-[var(--px-ink)]"
            >
              ⌘K
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'active', label: '运行中' },
              { id: 'attention', label: attentionCount > 0 ? `需处理 ${attentionCount}` : '需处理' },
              { id: 'completed', label: '已完成' },
            ] as ReadonlyArray<{ id: SidebarStatusFilter; label: string }>
          ).map((pill) => {
            const selected = sidebarStatusFilter === pill.id;
            const isAlertPill = pill.id === 'attention' && attentionCount > 0;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={selected}
                onClick={() => setSidebarStatusFilter(pill.id)}
                className={`rounded border px-1.5 py-0.5 text-[10px] font-bold transition ${
                  selected
                    ? 'border-[var(--px-maroon)] bg-[var(--px-maroon)] text-white'
                    : isAlertPill
                      ? 'border-[var(--px-red)] bg-[#FDE7E7] text-[#9B2222] hover:bg-[#FAD2D2]'
                      : 'border-[var(--px-line)] bg-[var(--px-surface)] text-[var(--px-muted)] hover:border-[var(--px-border)] hover:text-[var(--px-ink)]'
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 项目树与多会话列表 */}
      <div className="px-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
        {projectGroups.length === 0 ? (
          <div className="rounded-[6px] border-2 border-dashed border-[var(--px-line)] bg-[var(--px-surface)] px-3 py-4 text-center text-xs text-[var(--px-muted)]">
            <p className="font-bold text-[var(--px-ink)]">暂无项目</p>
            <p className="mt-1 text-[11px]">点击右上角“+ 项目”导入仓库目录，或直接发起会话。</p>
            <button
              type="button"
              onClick={openNewTaskModal}
              className="px-btn px-btn--primary mt-2.5 px-3 py-1 text-[11px]"
            >
              <PixelIcon name="plus" size={11} />
              <span>新建会话</span>
            </button>
          </div>
        ) : visibleGroups.length === 0 ? (
          <div className="rounded-[6px] border-2 border-dashed border-[var(--px-line)] bg-[var(--px-surface)] px-3 py-4 text-center text-xs text-[var(--px-muted)]">
            <p className="font-bold text-[var(--px-ink)]">无匹配的项目或会话</p>
            <button
              type="button"
              onClick={() => {
                setSidebarQuery('');
                setSidebarStatusFilter('all');
              }}
              className="px-btn mt-2 px-2.5 py-1 text-[11px]"
            >
              重置筛选
            </button>
          </div>
        ) : (
          visibleGroups.map(({ project, tasks: projectTasks }) => {
            const isCollapsed = !isFiltering && collapsedProjectIds.includes(project.id);
            return (
              <section
                key={project.id}
                data-project-id={project.id}
                className="rounded-[6px] border border-[var(--px-line)] bg-[var(--px-bg)]/60"
              >
                {/* 一级项目文件夹行 */}
                <div className="group flex h-8 items-center gap-1 px-1.5">
                  <button
                    type="button"
                    onClick={() => toggleProjectCollapsed(project.id)}
                    aria-expanded={!isCollapsed}
                    title={`${project.name}\n${project.rootPath}`}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <PixelIcon
                      name={isCollapsed ? 'chevronRight' : 'chevronDown'}
                      size={11}
                      className="shrink-0 text-[var(--px-muted)]"
                    />
                    <PixelIcon
                      name={isCollapsed ? 'folder' : 'folderOpen'}
                      size={13}
                      className="shrink-0 text-[var(--px-maroon)]"
                    />
                    <span className="truncate text-[12px] font-extrabold text-[var(--px-ink)]">
                      {project.name}
                    </span>
                    {project.pinned ? (
                      <PixelIcon
                        name="pin"
                        size={10}
                        className="shrink-0 text-[var(--px-amber)]"
                      />
                    ) : null}
                    <span className="ml-auto shrink-0 rounded bg-[var(--px-surface-2)] px-1 text-[10px] font-bold text-[var(--px-muted)]">
                      {projectTasks.length}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity group-hover:opacity-100">
                    <button
                      type="button"
                      onClick={() => openNewTaskModalForProject(project.id)}
                      title={`在 ${project.name} 中新建会话`}
                      aria-label={`在 ${project.name} 中新建会话`}
                      className="flex h-6 w-6 items-center justify-center rounded text-[var(--px-ink)] hover:bg-[var(--px-gold)]"
                    >
                      <PixelIcon name="plus" size={11} />
                    </button>
                    <button
                      type="button"
                      onClick={() => openProjectSettings(project.id)}
                      title={`${project.name} 设置`}
                      aria-label={`${project.name} 设置`}
                      className="flex h-6 w-6 items-center justify-center rounded text-[var(--px-muted)] hover:bg-[var(--px-surface)] hover:text-[var(--px-ink)]"
                    >
                      <PixelIcon name="gear" size={11} />
                    </button>
                  </div>
                </div>

                {/* 二级会话行列表 */}
                {!isCollapsed ? (
                  <div className="space-y-0.5 border-t border-[var(--px-line)]/70 py-1 pl-3 pr-1">
                    {projectTasks.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => openNewTaskModalForProject(project.id)}
                        className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] font-bold text-[var(--px-muted)] hover:bg-[var(--px-surface)] hover:text-[var(--px-maroon)]"
                      >
                        <PixelIcon name="plus" size={10} />
                        <span>新建会话…</span>
                      </button>
                    ) : (
                      projectTasks.map((task) => {
                        const active = task.id === activeTaskId;
                        const statusMeta = TASK_STATUS_META[task.status];
                        const animated = isAnimatedTaskStatus(task.status);
                        const isMenuOpen = menuTaskId === task.id;
                        const isRenaming = renamingTaskId === task.id;
                        const adapter = resolveAdapter(task);

                        return (
                          <div key={task.id} className="relative" data-task-id={task.id}>
                            {isRenaming ? (
                              <div className="flex items-center gap-1 rounded border border-[var(--px-maroon)] bg-[var(--px-surface)] px-1.5 py-1">
                                <input
                                  ref={renameInputRef}
                                  value={renameDraft}
                                  onChange={(event) => setRenameDraft(event.target.value)}
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                      void commitRename(task.id);
                                    } else if (event.key === 'Escape') {
                                      setRenamingTaskId(null);
                                    }
                                  }}
                                  aria-label="重命名会话"
                                  className="min-w-0 flex-1 bg-transparent text-[11px] font-bold text-[var(--px-ink)] outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => void commitRename(task.id)}
                                  aria-label="确认重命名"
                                  className="rounded p-0.5 text-[var(--px-green)] hover:bg-[var(--px-surface-2)]"
                                >
                                  <PixelIcon name="check" size={10} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRenamingTaskId(null)}
                                  aria-label="取消重命名"
                                  className="rounded p-0.5 text-[var(--px-muted)] hover:bg-[var(--px-surface-2)]"
                                >
                                  <PixelIcon name="close" size={10} />
                                </button>
                              </div>
                            ) : (
                              <div
                                className={`group/task flex h-8 items-center gap-1.5 rounded-[4px] pl-2 pr-1 transition ${
                                  active
                                    ? 'border-l-[3px] border-l-[var(--px-maroon)] bg-[var(--px-surface)] font-extrabold text-[var(--px-ink)] shadow-[var(--px-shadow-sm)]'
                                    : 'text-[var(--px-ink)] hover:bg-[var(--px-surface)]/80'
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => void selectTask(task.id)}
                                  title={`${task.title} · ${statusMeta.label}${
                                    task.branchName ? ` · ${task.branchName}` : ''
                                  }`}
                                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                                >
                                  <span
                                    className={`h-2 w-2 shrink-0 rounded-full ${dotClassForTone(
                                      statusMeta.tone,
                                    )} ${animated ? 'anim-pulse' : ''}`}
                                  />
                                  <PixelAvatar
                                    adapter={adapter}
                                    status={avatarStatusForTask(task.status)}
                                    size={16}
                                    className="shrink-0"
                                  />
                                  <span className="truncate text-[12px] leading-tight">
                                    {task.title}
                                  </span>
                                </button>

                                {task.branchName !== null ? (
                                  <span
                                    title={`分支：${task.branchName}`}
                                    className="hidden shrink-0 text-[var(--px-muted)] sm:inline-flex"
                                  >
                                    <PixelIcon name="branch" size={10} />
                                  </span>
                                ) : null}

                                <div className="relative shrink-0" data-task-menu-root="true">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setConfirmDeleteTaskId(null);
                                      setMenuTaskId(isMenuOpen ? null : task.id);
                                    }}
                                    title="会话操作"
                                    aria-label={`${task.title} 更多操作`}
                                    className={`flex h-5 w-5 items-center justify-center rounded text-[var(--px-muted)] hover:bg-[var(--px-surface-2)] hover:text-[var(--px-ink)] ${
                                      isMenuOpen
                                        ? 'opacity-100'
                                        : 'opacity-65 group-hover/task:opacity-100'
                                    }`}
                                  >
                                    <PixelIcon name="more" size={11} />
                                  </button>

                                  {isMenuOpen ? (
                                    <div className="px-panel absolute right-0 top-6 z-30 w-28 overflow-hidden py-1 text-[11px]">
                                      <button
                                        type="button"
                                        onClick={() => startRename(task)}
                                        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left font-bold hover:bg-[var(--px-surface-2)]"
                                      >
                                        <PixelIcon name="edit" size={10} />
                                        <span>重命名</span>
                                      </button>
                                      {confirmDeleteTaskId === task.id ? (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setMenuTaskId(null);
                                            setConfirmDeleteTaskId(null);
                                            void deleteTask(task.id);
                                          }}
                                          className="flex w-full items-center gap-1.5 bg-[#FDE7E7] px-2.5 py-1.5 text-left font-extrabold text-[#9B2222] hover:bg-[#FAD2D2]"
                                        >
                                          <PixelIcon name="trash" size={10} />
                                          <span>确认删除</span>
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteTaskId(task.id)}
                                          className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left font-bold text-[#9B2222] hover:bg-[#FDE7E7]"
                                        >
                                          <PixelIcon name="trash" size={10} />
                                          <span>删除会话</span>
                                        </button>
                                      )}
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                ) : null}
              </section>
            );
          })
        )}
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
