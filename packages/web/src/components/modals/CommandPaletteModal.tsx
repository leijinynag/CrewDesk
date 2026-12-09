import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import { useCrewStore } from '../../stores/useCrewStore';
import { TASK_STATUS_META } from '../../utils/statusMeta';
import { PixelIcon, type PixelIconName } from '../ui/PixelIcon';

export interface CommandPaletteItem {
  id: string;
  category: 'session' | 'project' | 'action';
  title: string;
  subtitle?: string;
  badge?: string;
  icon: PixelIconName;
  keywords: string;
  run: () => void;
}

const CATEGORY_ORDER: Record<CommandPaletteItem['category'], number> = {
  session: 0,
  project: 1,
  action: 2,
};

const CATEGORY_LABELS: Record<CommandPaletteItem['category'], string> = {
  session: '会话',
  project: '项目',
  action: '快捷命令',
};

/**
 * 纯函数模糊排序命令面板候选条目，优先标题前缀匹配并按分类稳定排序。
 */
export function rankCommandItems(
  items: readonly CommandPaletteItem[],
  query: string,
): CommandPaletteItem[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) {
    return [...items];
  }

  const scored: Array<{ item: CommandPaletteItem; score: number }> = [];
  for (const item of items) {
    const titleLower = item.title.toLowerCase();
    const keywordsLower = `${titleLower} ${(item.subtitle ?? '').toLowerCase()} ${item.keywords.toLowerCase()}`;
    if (!keywordsLower.includes(q)) continue;

    let score = 10;
    if (titleLower === q) score = 0;
    else if (titleLower.startsWith(q)) score = 1;
    else if (titleLower.includes(q)) score = 2;

    scored.push({ item, score });
  }

  scored.sort(
    (a, b) =>
      a.score - b.score || CATEGORY_ORDER[a.item.category] - CATEGORY_ORDER[b.item.category],
  );
  return scored.map((entry) => entry.item);
}

export function CommandPaletteModal(): ReactElement {
  const open = useCrewStore((state) => state.commandPaletteOpen);
  const projects = useCrewStore((state) => state.projects);
  const tasks = useCrewStore((state) => state.tasks);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const notificationsEnabled = useCrewStore((state) => state.notificationsEnabled);

  const closeCommandPalette = useCrewStore((state) => state.closeCommandPalette);
  const toggleCommandPalette = useCrewStore((state) => state.toggleCommandPalette);
  const selectTask = useCrewStore((state) => state.selectTask);
  const openProjectSettings = useCrewStore((state) => state.openProjectSettings);
  const openNewTaskModalForProject = useCrewStore((state) => state.openNewTaskModalForProject);
  const openNewTaskModal = useCrewStore((state) => state.openNewTaskModal);
  const addProjectViaPicker = useCrewStore((state) => state.addProjectViaPicker);
  const toggleDiffDrawer = useCrewStore((state) => state.toggleDiffDrawer);
  const toggleNotifications = useCrewStore((state) => state.toggleNotifications);
  const openExternal = useCrewStore((state) => state.openExternal);

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // 全局注册 ⌘K / Ctrl+K 快捷键切换命令面板。
  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        toggleCommandPalette();
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => {
      window.removeEventListener('keydown', onGlobalKeyDown);
    };
  }, [toggleCommandPalette]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const activeTask = tasks.find((t) => t.id === activeTaskId);

    const sessionItems: CommandPaletteItem[] = [...tasks]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((task) => {
        const proj = task.projectId !== undefined && task.projectId !== null ? projectMap.get(task.projectId) : undefined;
        return {
          id: `session:${task.id}`,
          category: 'session',
          title: task.title,
          subtitle: `${proj?.name ?? task.targetDir}${task.branchName ? ` · ${task.branchName}` : ''}`,
          badge: TASK_STATUS_META[task.status].label,
          icon: task.isGitRepo ? 'branch' : 'terminal',
          keywords: `${task.targetDir} ${task.branchName ?? ''} ${proj?.name ?? ''}`,
          run: () => {
            void selectTask(task.id);
          },
        };
      });

    const projectItems: CommandPaletteItem[] = projects.flatMap((project) => [
      {
        id: `project-new:${project.id}`,
        category: 'project',
        title: `在 ${project.name} 中新建会话`,
        subtitle: project.rootPath,
        badge: project.pinned ? '置顶' : '项目',
        icon: 'plus',
        keywords: `new session ${project.name} ${project.rootPath}`,
        run: () => {
          openNewTaskModalForProject(project.id);
        },
      },
      {
        id: `project-settings:${project.id}`,
        category: 'project',
        title: `项目设置：${project.name}`,
        subtitle: project.rootPath,
        badge: project.isGitRepo ? 'Git' : '目录',
        icon: 'gear',
        keywords: `settings git worktree hooks ${project.name} ${project.rootPath}`,
        run: () => {
          openProjectSettings(project.id);
        },
      },
    ]);

    const actionItems: CommandPaletteItem[] = [
      {
        id: 'action:new-session',
        category: 'action',
        title: '新建会话',
        subtitle: '打开新建会话弹窗',
        icon: 'plus',
        keywords: 'new task session create',
        run: () => {
          openNewTaskModal();
        },
      },
      {
        id: 'action:import-project',
        category: 'action',
        title: '导入本地项目目录',
        subtitle: '调起系统文件夹选择器登记新项目',
        icon: 'folderOpen',
        keywords: 'import project folder',
        run: () => {
          void addProjectViaPicker();
        },
      },
      {
        id: 'action:toggle-diff',
        category: 'action',
        title: '展开 / 收起 Diff 抽屉',
        subtitle: '快捷键 ⌘D',
        icon: 'diff',
        keywords: 'diff drawer compare',
        run: () => {
          toggleDiffDrawer();
        },
      },
      {
        id: 'action:toggle-notif',
        category: 'action',
        title: notificationsEnabled ? '静音桌面通知' : '开启桌面通知',
        subtitle: notificationsEnabled ? '暂停后台事件弹窗提醒' : '启用审批、限流与完成通知',
        icon: notificationsEnabled ? 'bellOff' : 'bell',
        keywords: 'notification mute bell',
        run: () => {
          void toggleNotifications();
        },
      },
    ];

    if (activeTask !== undefined) {
      actionItems.unshift({
        id: 'action:open-external',
        category: 'action',
        title: `外部打开当前工作区：${activeTask.title}`,
        subtitle: activeTask.worktreePath ?? activeTask.targetDir,
        icon: 'externalLink',
        keywords: 'open devin vscode cursor terminal finder worktree editor',
        run: () => {
          void openExternal(activeTask.worktreePath ?? activeTask.targetDir);
        },
      });
    }

    return [...sessionItems, ...projectItems, ...actionItems];
  }, [
    projects,
    tasks,
    activeTaskId,
    notificationsEnabled,
    selectTask,
    openNewTaskModalForProject,
    openProjectSettings,
    openNewTaskModal,
    addProjectViaPicker,
    toggleDiffDrawer,
    toggleNotifications,
    openExternal,
  ]);

  const rankedItems = useMemo(() => rankCommandItems(allItems, query), [allItems, query]);

  useEffect(() => {
    if (selectedIndex >= rankedItems.length) {
      setSelectedIndex(Math.max(0, rankedItems.length - 1));
    }
  }, [rankedItems.length, selectedIndex]);

  if (!open) return <></>;

  const executeItem = (item: CommandPaletteItem): void => {
    closeCommandPalette();
    item.run();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-20"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeCommandPalette();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="快速跳转与命令面板"
        className="px-panel flex max-h-[72vh] w-full max-w-xl flex-col overflow-hidden"
      >
        {/* 顶部搜索输入栏 */}
        <div className="flex items-center gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-surface)] px-3 py-2.5">
          <PixelIcon name="search" size={14} className="shrink-0 text-[var(--px-maroon)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeCommandPalette();
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                setSelectedIndex((prev) =>
                  rankedItems.length === 0 ? 0 : (prev + 1) % rankedItems.length,
                );
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setSelectedIndex((prev) =>
                  rankedItems.length === 0
                    ? 0
                    : (prev - 1 + rankedItems.length) % rankedItems.length,
                );
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const target = rankedItems[selectedIndex];
                if (target !== undefined) {
                  executeItem(target);
                }
              }
            }}
            placeholder="跳转会话、项目设置、外部打开或快捷命令…"
            aria-label="命令面板搜索"
            className="min-w-0 flex-1 bg-transparent text-xs font-bold text-[var(--px-ink)] outline-none placeholder:font-normal placeholder:text-[var(--px-muted)]"
          />
          <button
            type="button"
            onClick={closeCommandPalette}
            className="rounded border border-[var(--px-line)] bg-[var(--px-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--px-muted)]"
          >
            ESC
          </button>
        </div>

        {/* 候选列表 */}
        <div className="px-scroll min-h-0 flex-1 overflow-y-auto p-2 text-xs">
          {rankedItems.length === 0 ? (
            <div className="py-8 text-center text-[var(--px-muted)]">没有匹配的会话或命令</div>
          ) : (
            <div className="space-y-1">
              {rankedItems.map((item, idx) => {
                const active = idx === selectedIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`flex w-full items-center gap-2.5 rounded-[5px] border px-2.5 py-2 text-left transition ${
                      active
                        ? 'border-[var(--px-maroon)] bg-[var(--px-gold)]/45 shadow-[var(--px-shadow-sm)]'
                        : 'border-transparent hover:bg-[var(--px-surface)]'
                    }`}
                  >
                    <PixelIcon
                      name={item.icon}
                      size={13}
                      className={active ? 'shrink-0 text-[var(--px-maroon)]' : 'shrink-0 text-[var(--px-muted)]'}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-extrabold text-[var(--px-ink)]">{item.title}</span>
                        <span className="shrink-0 rounded bg-[var(--px-surface-2)] px-1 text-[10px] font-bold text-[var(--px-muted)]">
                          {CATEGORY_LABELS[item.category]}
                        </span>
                      </div>
                      {item.subtitle ? (
                        <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--px-muted)]">
                          {item.subtitle}
                        </div>
                      ) : null}
                    </div>
                    {item.badge ? (
                      <span className="px-chip px-chip--neutral shrink-0">{item.badge}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--px-line)] bg-[var(--px-surface-2)] px-3 py-1.5 text-[10px] font-bold text-[var(--px-muted)]">
          <span>↑↓ 选择 · Enter 执行</span>
          <span>⌘K / Ctrl+K 快速唤起</span>
        </div>
      </div>
    </div>
  );
}
