import { useCallback, useEffect, useState, type ReactElement } from 'react';

import type {
  CrewRoleTemplate,
  ProjectGitInfo,
  SecondaryRepo,
  WorktreeHooksConfig,
  WorktreeIsolationMode,
} from '@crewdesk/shared';

import { fetchProjectGitInfo, pickDirectory, pruneProjectWorktree } from '../../api/client';
import { useCrewStore } from '../../stores/useCrewStore';
import { ExternalOpenMenu } from '../ui/ExternalOpenMenu';
import { PixelIcon } from '../ui/PixelIcon';

type SettingsTab = 'general' | 'roles' | 'git' | 'hooks';

function makeClientId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

const CREWDESK_YAML_TEMPLATE = `copyFiles:
  - .env.local
symlinkDirs:
  - node_modules
setupCommands:
  - pnpm install --frozen-lockfile
env:
  NODE_ENV: development
`;

function hooksToDraft(hooks: WorktreeHooksConfig | null): {
  copyFilesText: string;
  symlinkDirsText: string;
  setupCommandsText: string;
  envText: string;
} {
  if (hooks === null) {
    return {
      copyFilesText: '',
      symlinkDirsText: '',
      setupCommandsText: '',
      envText: '',
    };
  }
  return {
    copyFilesText: hooks.copyFiles.join('\n'),
    symlinkDirsText: hooks.symlinkDirs.join('\n'),
    setupCommandsText: hooks.setupCommands.join('\n'),
    envText: Object.entries(hooks.env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
  };
}

function splitNonEmptyLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseEnvLines(raw: string): { ok: true; env: Record<string, string> } | { ok: false; error: string } {
  const env: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed.length === 0) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      return { ok: false, error: `环境变量第 ${i + 1} 行格式应为 KEY=VALUE` };
    }
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key.length === 0) {
      return { ok: false, error: `环境变量第 ${i + 1} 行缺少变量名` };
    }
    env[key] = value;
  }
  return { ok: true, env };
}

export function ProjectSettingsModal(): ReactElement {
  const projectSettingsModalId = useCrewStore((state) => state.projectSettingsModalId);
  const projects = useCrewStore((state) => state.projects);
  const engines = useCrewStore((state) => state.engines);
  const closeProjectSettings = useCrewStore((state) => state.closeProjectSettings);
  const updateProject = useCrewStore((state) => state.updateProject);
  const deleteProject = useCrewStore((state) => state.deleteProject);
  const selectTask = useCrewStore((state) => state.selectTask);
  const bootstrap = useCrewStore((state) => state.bootstrap);

  const project = projects.find((item) => item.id === projectSettingsModalId) ?? null;

  const [activeTab, setActiveTab] = useState<SettingsTab>('general');
  const [nameInput, setNameInput] = useState('');
  const [savingGeneral, setSavingGeneral] = useState(false);
  const [generalFeedback, setGeneralFeedback] = useState<string | null>(null);
  const [generalError, setGeneralError] = useState<string | null>(null);

  const [cleanupWorktrees, setCleanupWorktrees] = useState(true);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);
  const [secAliasInput, setSecAliasInput] = useState('');
  const [secPathInput, setSecPathInput] = useState('');
  const [pickingSecDir, setPickingSecDir] = useState(false);

  const [gitInfo, setGitInfo] = useState<ProjectGitInfo | null>(null);
  const [loadingGit, setLoadingGit] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [pruningPath, setPruningPath] = useState<string | null>(null);

  const [copyFilesText, setCopyFilesText] = useState('');
  const [symlinkDirsText, setSymlinkDirsText] = useState('');
  const [setupCommandsText, setSetupCommandsText] = useState('');
  const [envText, setEnvText] = useState('');
  const [savingHooks, setSavingHooks] = useState(false);
  const [hooksFeedback, setHooksFeedback] = useState<string | null>(null);
  const [hooksError, setHooksError] = useState<string | null>(null);
  const [copiedTemplate, setCopiedTemplate] = useState(false);

  const [roleTemplatesDraft, setRoleTemplatesDraft] = useState<CrewRoleTemplate[]>([]);
  const [savingRoles, setSavingRoles] = useState(false);
  const [rolesFeedback, setRolesFeedback] = useState<string | null>(null);
  const [rolesError, setRolesError] = useState<string | null>(null);

  const loadGitInfo = useCallback(async (projectId: string): Promise<void> => {
    setLoadingGit(true);
    setGitError(null);
    try {
      const res = await fetchProjectGitInfo(projectId);
      setGitInfo(res.git);
    } catch (error: unknown) {
      setGitError(error instanceof Error ? error.message : '读取项目 Git 状态失败');
    } finally {
      setLoadingGit(false);
    }
  }, []);

  useEffect(() => {
    if (!project) return;
    setActiveTab('general');
    setNameInput(project.name);
    setGeneralFeedback(null);
    setGeneralError(null);
    setCleanupWorktrees(true);
    setConfirmingDelete(false);
    setDeletingProject(false);
    setSecAliasInput('');
    setSecPathInput('');
    const draft = hooksToDraft(project.worktreeHooks);
    setCopyFilesText(draft.copyFilesText);
    setSymlinkDirsText(draft.symlinkDirsText);
    setSetupCommandsText(draft.setupCommandsText);
    setEnvText(draft.envText);
    setHooksFeedback(null);
    setHooksError(null);
    setCopiedTemplate(false);
    setRoleTemplatesDraft(project.roleTemplates ?? []);
    setRolesFeedback(null);
    setRolesError(null);
    void loadGitInfo(project.id);
  }, [project?.id, loadGitInfo]);

  useEffect(() => {
    if (!project) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        closeProjectSettings();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [project, closeProjectSettings]);

  if (!project) return <></>;

  const handleSaveName = async (): Promise<void> => {
    const trimmed = nameInput.trim();
    setGeneralFeedback(null);
    setGeneralError(null);
    if (trimmed.length === 0) {
      setGeneralError('项目名称不能为空');
      return;
    }
    setSavingGeneral(true);
    const ok = await updateProject(project.id, { name: trimmed });
    setSavingGeneral(false);
    if (ok) {
      setGeneralFeedback('项目名称已保存');
    } else {
      setGeneralError(useCrewStore.getState().errorBanner ?? '保存项目名称失败');
    }
  };

  const handleTogglePin = async (): Promise<void> => {
    setGeneralFeedback(null);
    setGeneralError(null);
    setSavingGeneral(true);
    const nextPinned = !project.pinned;
    const ok = await updateProject(project.id, { pinned: nextPinned });
    setSavingGeneral(false);
    if (ok) {
      setGeneralFeedback(nextPinned ? '已置顶项目' : '已取消置顶');
    } else {
      setGeneralError(useCrewStore.getState().errorBanner ?? '更新置顶状态失败');
    }
  };

  const handleIsolationChange = async (mode: WorktreeIsolationMode): Promise<void> => {
    if ((project.worktreeIsolationMode ?? 'worktree') === mode) return;
    setGeneralFeedback(null);
    setGeneralError(null);
    setSavingGeneral(true);
    const ok = await updateProject(project.id, { worktreeIsolationMode: mode });
    setSavingGeneral(false);
    if (ok) {
      setGeneralFeedback(
        mode === 'direct'
          ? '已切换为直改原仓库（单仓库单 Worker 免 Worktree，并发 ≥2 自动隔离）'
          : '已切换为每会话独立 Worktree 安全隔离',
      );
    } else {
      setGeneralError(useCrewStore.getState().errorBanner ?? '更新隔离策略失败');
    }
  };

  const pickDefaultEngine = (preferredId: string): string => {
    const preferred = engines.find((e) => e.id === preferredId && e.status === 'available');
    if (preferred !== undefined) return preferred.id;
    const anyAvailable = engines.find((e) => e.status === 'available');
    return anyAvailable?.id ?? engines[0]?.id ?? preferredId;
  };

  const applyRolePreset = (preset: 'fullstack' | 'compact'): void => {
    setRolesFeedback(null);
    setRolesError(null);
    const firstSecondaryAlias = project.secondaryRepos?.[0]?.alias ?? 'primary';
    if (preset === 'fullstack') {
      setRoleTemplatesDraft([
        {
          id: makeClientId('role'),
          handle: 'boss',
          displayName: '架构师',
          engineId: pickDefaultEngine('agy'),
          model: null,
          repoAlias: 'primary',
          writable: false,
          systemPrompt: '负责需求拆解、架构边界确认与编写/评审工程级 PLAN.md。',
          skillPaths: [],
        },
        {
          id: makeClientId('role'),
          handle: 'backend',
          displayName: '后端工程师',
          engineId: pickDefaultEngine('codex'),
          model: null,
          repoAlias: 'primary',
          writable: true,
          systemPrompt: '负责主仓库 API 契约、存储层与后端自动化单测。',
          skillPaths: [],
        },
        {
          id: makeClientId('role'),
          handle: 'frontend',
          displayName: '前端工程师',
          engineId: pickDefaultEngine('claude'),
          model: null,
          repoAlias: firstSecondaryAlias,
          writable: true,
          systemPrompt: '负责界面组件、交互状态与前端构建/浏览器验收。',
          skillPaths: [],
        },
        {
          id: makeClientId('role'),
          handle: 'reviewer',
          displayName: '审阅顾问',
          engineId: pickDefaultEngine('claude'),
          model: null,
          repoAlias: 'primary',
          writable: false,
          systemPrompt: '只读审阅方案完整性、跨仓库接口对齐与改动质量，绝不直接改源码。',
          skillPaths: [],
        },
      ]);
      return;
    }

    setRoleTemplatesDraft([
      {
        id: makeClientId('role'),
        handle: 'boss',
        displayName: '主理人',
        engineId: pickDefaultEngine('agy'),
        model: null,
        repoAlias: 'primary',
        writable: false,
        systemPrompt: '负责需求对齐与任务拆解。',
        skillPaths: [],
      },
      {
        id: makeClientId('role'),
        handle: 'dev',
        displayName: '开发者',
        engineId: pickDefaultEngine('codex'),
        model: null,
        repoAlias: 'primary',
        writable: true,
        systemPrompt: '负责实现具体功能与单测验证。',
        skillPaths: [],
      },
      {
        id: makeClientId('role'),
        handle: 'reviewer',
        displayName: '审阅员',
        engineId: pickDefaultEngine('claude'),
        model: null,
        repoAlias: 'primary',
        writable: false,
        systemPrompt: '只读审阅改动风险并核对验收命令。',
        skillPaths: [],
      },
    ]);
  };

  const handleSaveRoleTemplates = async (): Promise<void> => {
    setRolesFeedback(null);
    setRolesError(null);
    for (const item of roleTemplatesDraft) {
      const handle = item.handle.trim();
      if (!/^[a-zA-Z0-9_-]{2,24}$/.test(handle)) {
        setRolesError(`成员代号 "${handle}" 格式无效，需为 2~24 位字母/数字/_/-`);
        return;
      }
      if (item.displayName.trim().length === 0) {
        setRolesError(`成员 @${handle} 的显示名称不能为空`);
        return;
      }
    }
    setSavingRoles(true);
    const ok = await updateProject(project.id, { roleTemplates: roleTemplatesDraft });
    setSavingRoles(false);
    if (ok) {
      setRolesFeedback('团队角色模板已保存，新建或切入群聊时自动套用');
    } else {
      setRolesError(useCrewStore.getState().errorBanner ?? '保存团队角色模板失败');
    }
  };

  const handlePickSecondaryDir = async (): Promise<void> => {
    if (pickingSecDir) return;
    setPickingSecDir(true);
    setGeneralError(null);
    try {
      const picked = await pickDirectory();
      if (!picked.canceled && picked.path !== null) {
        setSecPathInput(picked.path);
        if (secAliasInput.trim().length === 0) {
          const base = picked.path.split(/[\\/]/).filter(Boolean).pop() ?? '';
          if (base.length > 0 && base !== 'primary') {
            setSecAliasInput(base);
          }
        }
      }
    } catch (error: unknown) {
      setGeneralError(error instanceof Error ? error.message : '选择次仓库目录失败');
    } finally {
      setPickingSecDir(false);
    }
  };

  const handleAddSecondaryRepo = async (): Promise<void> => {
    const alias = secAliasInput.trim();
    const rootPath = secPathInput.trim();
    setGeneralFeedback(null);
    setGeneralError(null);
    if (alias.length === 0 || rootPath.length === 0) {
      setGeneralError('请填写次仓库别名与目录路径');
      return;
    }
    const existing = project.secondaryRepos ?? [];
    const nextItem: SecondaryRepo = {
      id: `sec-${Date.now()}`,
      alias,
      rootPath,
      isGitRepo: false,
    };
    setSavingGeneral(true);
    const ok = await updateProject(project.id, { secondaryRepos: [...existing, nextItem] });
    setSavingGeneral(false);
    if (ok) {
      setSecAliasInput('');
      setSecPathInput('');
      setGeneralFeedback(`已关联次仓库 @${alias}`);
    } else {
      setGeneralError(useCrewStore.getState().errorBanner ?? '添加次仓库失败');
    }
  };

  const handleRemoveSecondaryRepo = async (repoId: string): Promise<void> => {
    setGeneralFeedback(null);
    setGeneralError(null);
    const nextList = (project.secondaryRepos ?? []).filter((item) => item.id !== repoId);
    setSavingGeneral(true);
    const ok = await updateProject(project.id, { secondaryRepos: nextList });
    setSavingGeneral(false);
    if (ok) {
      setGeneralFeedback('已移除次仓库关联');
    } else {
      setGeneralError(useCrewStore.getState().errorBanner ?? '移除次仓库失败');
    }
  };

  const handleDeleteProject = async (): Promise<void> => {
    setDeletingProject(true);
    setGeneralError(null);
    const ok = await deleteProject(project.id, cleanupWorktrees);
    setDeletingProject(false);
    if (!ok) {
      setGeneralError(useCrewStore.getState().errorBanner ?? '删除项目失败');
    }
  };

  const handlePruneWorktree = async (worktreePath: string): Promise<void> => {
    setPruningPath(worktreePath);
    setGitError(null);
    try {
      await pruneProjectWorktree(project.id, { worktreePath, deleteBranch: true });
      await Promise.all([loadGitInfo(project.id), bootstrap()]);
    } catch (error: unknown) {
      setGitError(error instanceof Error ? error.message : '清理 Worktree 失败');
    } finally {
      setPruningPath(null);
    }
  };

  const handleSaveHooks = async (): Promise<void> => {
    setHooksFeedback(null);
    setHooksError(null);
    const parsedEnv = parseEnvLines(envText);
    if (!parsedEnv.ok) {
      setHooksError(parsedEnv.error);
      return;
    }
    const copyFiles = splitNonEmptyLines(copyFilesText);
    const symlinkDirs = splitNonEmptyLines(symlinkDirsText);
    const setupCommands = splitNonEmptyLines(setupCommandsText);
    const isEmpty =
      copyFiles.length === 0 &&
      symlinkDirs.length === 0 &&
      setupCommands.length === 0 &&
      Object.keys(parsedEnv.env).length === 0;

    setSavingHooks(true);
    const ok = await updateProject(project.id, {
      worktreeHooks: isEmpty
        ? null
        : {
            copyFiles,
            symlinkDirs,
            setupCommands,
            env: parsedEnv.env,
          },
    });
    setSavingHooks(false);
    if (ok) {
      setHooksFeedback(isEmpty ? '已清空本地钩子覆盖配置' : 'Worktree 钩子配置已保存');
      await loadGitInfo(project.id);
    } else {
      setHooksError(useCrewStore.getState().errorBanner ?? '保存 Worktree 钩子失败');
    }
  };

  const handleCopyTemplate = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(CREWDESK_YAML_TEMPLATE);
      setCopiedTemplate(true);
      window.setTimeout(() => setCopiedTemplate(false), 1800);
    } catch {
      setHooksError('当前环境无法访问剪贴板');
    }
  };

  const isGitRepo = gitInfo?.isGitRepo ?? project.isGitRepo;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeProjectSettings();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`项目设置 · ${project.name}`}
        className="px-panel flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden"
      >
        {/* 弹窗顶栏 */}
        <div className="flex items-center justify-between border-b-2 border-[var(--px-border)] bg-[var(--px-gold)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <PixelIcon name="folderOpen" size={14} className="shrink-0 text-[var(--px-ink)]" />
            <span className="truncate text-sm font-extrabold text-[var(--px-ink)]">
              项目设置 · {project.name}
            </span>
          </div>
          <button
            type="button"
            onClick={closeProjectSettings}
            className="px-btn px-btn--icon bg-[var(--px-surface)]"
            aria-label="关闭项目设置"
          >
            <PixelIcon name="close" size={11} />
          </button>
        </div>

        {/* 选项卡导航 */}
        <div className="flex shrink-0 items-center gap-1.5 border-b-2 border-[var(--px-line)] bg-[var(--px-surface-2)] px-4 py-2 text-xs">
          {(
            [
              { id: 'general', label: '常规' },
              { id: 'roles', label: '团队角色模板' },
              { id: 'git', label: 'Git & Worktree' },
              { id: 'hooks', label: 'Worktree 钩子' },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-btn px-3 py-1 text-xs ${
                  active ? 'px-btn--primary' : 'bg-[var(--px-surface)]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* 内容滚动区 */}
        <div className="px-scroll min-h-0 flex-1 overflow-y-auto p-4 text-xs">
          {activeTab === 'general' ? (
            <div className="space-y-4">
              <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-bg)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-[var(--px-ink)]">工作区路径</span>
                  <span
                    className={`px-chip ${isGitRepo ? 'px-chip--success' : 'px-chip--neutral'}`}
                  >
                    {isGitRepo ? 'Git 仓库' : '普通目录'}
                  </span>
                </div>
                <p
                  title={project.rootPath}
                  className="mt-1.5 break-all rounded border border-[var(--px-line)] bg-[var(--px-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--px-ink)]"
                >
                  {project.rootPath}
                </p>
              </div>

              <div className="space-y-2 rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                <label className="block font-bold text-[var(--px-ink)]" htmlFor="project-rename-input">
                  项目显示名称
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="project-rename-input"
                    value={nameInput}
                    onChange={(event) => setNameInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        void handleSaveName();
                      }
                    }}
                    className="px-input min-w-[200px] flex-1"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSaveName()}
                    disabled={savingGeneral}
                    className="px-btn px-btn--primary px-3"
                  >
                    {savingGeneral ? '保存中…' : '保存名称'}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                <div>
                  <div className="font-bold text-[var(--px-ink)]">侧边栏置顶</div>
                  <p className="mt-0.5 text-[11px] text-[var(--px-muted)]">
                    置顶后项目将固定显示在左侧项目树顶部，便于多项目快速切换。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleTogglePin()}
                  disabled={savingGeneral}
                  className={`px-btn shrink-0 px-3 ${project.pinned ? 'px-btn--gold' : ''}`}
                >
                  <PixelIcon name="pin" size={12} />
                  <span>{project.pinned ? '已置顶 · 取消' : '置顶项目'}</span>
                </button>
              </div>

              {/* 工作区默认隔离策略（新会话） */}
              <div className="space-y-2 rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                <div className="font-bold text-[var(--px-ink)]">新会话工作区隔离策略</div>
                <p className="text-[11px] text-[var(--px-muted)]">
                  无论选择哪种默认方式，当同一仓库同时有 ≥ 2 个并发 Worker 写代码时，系统都会自动拉起临时子 Worktree 防冲突。
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(
                    [
                      {
                        id: 'direct',
                        title: '直改原仓库（本地联调推荐）',
                        desc: '单 Worker 或跨仓库直接修改原目录，免合并摩擦',
                      },
                      {
                        id: 'worktree',
                        title: '每会话独立 Worktree',
                        desc: '新建会话时创建独立分支与 Worktree，主工作区保持干净',
                      },
                    ] as const
                  ).map((opt) => {
                    const active = (project.worktreeIsolationMode ?? 'worktree') === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={savingGeneral}
                        onClick={() => void handleIsolationChange(opt.id)}
                        className={`rounded-[5px] border-2 p-2 text-left transition ${
                          active
                            ? 'border-[var(--px-maroon)] bg-[var(--px-bg)]'
                            : 'border-[var(--px-line)] bg-white hover:border-[var(--px-border)]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1 font-bold text-[var(--px-ink)]">
                          <span>{opt.title}</span>
                          {active ? (
                            <PixelIcon name="check" size={11} className="text-[var(--px-maroon)]" />
                          ) : null}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--px-muted)]">{opt.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 多仓库配置：可选次仓库列表 */}
              <div className="space-y-2.5 rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-[var(--px-ink)]">
                    关联次仓库（跨前后端协同 · {(project.secondaryRepos ?? []).length}）
                  </span>
                  <span className="px-chip px-chip--neutral">主仓库：primary</span>
                </div>

                {(project.secondaryRepos ?? []).length > 0 ? (
                  <div className="space-y-1.5">
                    {(project.secondaryRepos ?? []).map((sec) => (
                      <div
                        key={sec.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--px-line)] bg-[var(--px-bg)] px-2.5 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="px-chip px-chip--info font-mono">{sec.alias}</span>
                            <span
                              className={`px-chip ${
                                sec.isGitRepo ? 'px-chip--success' : 'px-chip--neutral'
                              }`}
                            >
                              {sec.isGitRepo ? 'Git' : '目录'}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--px-muted)]">
                            {sec.rootPath}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={savingGeneral}
                          onClick={() => void handleRemoveSecondaryRepo(sec.id)}
                          className="px-btn px-btn--danger px-2 py-0.5 text-[11px]"
                        >
                          移除
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-[var(--px-muted)]">
                    尚未绑定次仓库；如前后端分离，可在此添加 `frontend` / `shared` 等关联目录。
                  </p>
                )}

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[120px_1fr_auto_auto]">
                  <input
                    value={secAliasInput}
                    onChange={(event) => setSecAliasInput(event.target.value)}
                    placeholder="别名 (frontend)"
                    aria-label="次仓库别名"
                    className="px-input font-mono text-[11px]"
                  />
                  <input
                    value={secPathInput}
                    onChange={(event) => setSecPathInput(event.target.value)}
                    placeholder="次仓库绝对路径…"
                    aria-label="次仓库路径"
                    className="px-input font-mono text-[11px]"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickSecondaryDir()}
                    disabled={pickingSecDir || savingGeneral}
                    className="px-btn px-2.5 py-1 text-[11px]"
                  >
                    <PixelIcon name="folder" size={11} />
                    <span>{pickingSecDir ? '选择中…' : '浏览'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAddSecondaryRepo()}
                    disabled={savingGeneral}
                    className="px-btn px-btn--gold px-3 py-1 text-[11px]"
                  >
                    添加
                  </button>
                </div>
              </div>

              {generalFeedback !== null ? (
                <div className="rounded-[5px] border-2 border-[var(--px-green)] bg-[#E6F4EA] px-3 py-2 font-bold text-[#1F5A36]">
                  {generalFeedback}
                </div>
              ) : null}
              {generalError !== null ? (
                <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-3 py-2 font-bold text-[#9B2222]">
                  {generalError}
                </div>
              ) : null}

              {/* 危险区域：仅移除数据库记录与 CrewDesk 衍生 worktree，绝不删除源项目文件 */}
              <div className="space-y-2.5 rounded-[6px] border-2 border-[var(--px-red)] bg-[#FDF2F2] p-3">
                <div className="flex items-center gap-1.5 font-extrabold text-[#9B2222]">
                  <PixelIcon name="alert" size={13} />
                  <span>移除项目记录</span>
                </div>
                <p className="text-[11px] leading-relaxed text-[#7F2323]">
                  仅从 CrewDesk 移除该项目及其下所有会话记录，<strong>绝不会删除磁盘上的原始项目代码</strong>。
                </p>

                {isGitRepo ? (
                  <label className="flex cursor-pointer items-center gap-2 font-bold text-[#7F2323]">
                    <input
                      type="checkbox"
                      checked={cleanupWorktrees}
                      onChange={(event) => setCleanupWorktrees(event.target.checked)}
                    />
                    <span>同时清理 CrewDesk 隔离 Worktree 与 cd/task-* 分支</span>
                  </label>
                ) : null}

                {!confirmingDelete ? (
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(true)}
                    className="px-btn px-btn--danger px-3"
                  >
                    <PixelIcon name="trash" size={12} />
                    <span>删除项目记录…</span>
                  </button>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleDeleteProject()}
                      disabled={deletingProject}
                      className="px-btn px-btn--danger px-3"
                    >
                      {deletingProject ? '删除中…' : '确认删除'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(false)}
                      disabled={deletingProject}
                      className="px-btn px-3"
                    >
                      取消
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : activeTab === 'roles' ? (
            <div className="space-y-4">
              <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-[var(--px-ink)]">预设团队模板</div>
                    <p className="mt-0.5 text-[11px] text-[var(--px-muted)]">
                      切入「团队 · 群聊模式」时将按此处模板生成常驻成员工位，并注入各自仓库与 Skill 上下文。
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => applyRolePreset('fullstack')}
                      className="px-btn px-2.5 py-1 text-[11px]"
                    >
                      全栈跨仓库预设
                    </button>
                    <button
                      type="button"
                      onClick={() => applyRolePreset('compact')}
                      className="px-btn px-2.5 py-1 text-[11px]"
                    >
                      单仓库精简预设
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setRoleTemplatesDraft((prev) => [
                          ...prev,
                          {
                            id: makeClientId('role'),
                            handle: `member_${prev.length + 1}`,
                            displayName: `协作成员 ${prev.length + 1}`,
                            engineId: pickDefaultEngine('codex'),
                            model: null,
                            repoAlias: 'primary',
                            writable: true,
                            systemPrompt: '',
                            skillPaths: [],
                          },
                        ])
                      }
                      className="px-btn px-btn--gold px-2.5 py-1 text-[11px]"
                    >
                      + 添加角色
                    </button>
                  </div>
                </div>
              </div>

              {rolesError !== null ? (
                <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-3 py-2 font-bold text-[#9B2222]">
                  {rolesError}
                </div>
              ) : null}
              {rolesFeedback !== null ? (
                <div className="rounded-[5px] border-2 border-[var(--px-green)] bg-[#E7F6EC] px-3 py-2 font-bold text-[#1B6E36]">
                  {rolesFeedback}
                </div>
              ) : null}

              {roleTemplatesDraft.length === 0 ? (
                <div className="rounded-[6px] border-2 border-dashed border-[var(--px-line)] bg-[var(--px-bg)] p-5 text-center text-[var(--px-muted)]">
                  尚未配置项目级角色模板。可直接套用上方预设，或在群聊开启时使用系统默认名册。
                </div>
              ) : (
                <div className="space-y-3">
                  {roleTemplatesDraft.map((role, index) => {
                    const updateItem = (patch: Partial<CrewRoleTemplate>): void => {
                      setRoleTemplatesDraft((prev) =>
                        prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
                      );
                    };
                    const repoOptions = ['primary', ...(project.secondaryRepos ?? []).map((r) => r.alias)];
                    return (
                      <div
                        key={role.id}
                        className="space-y-2.5 rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--px-line)] pb-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-extrabold text-[var(--px-maroon)]">
                              @{role.handle || '...'}
                            </span>
                            <span className={`px-chip ${role.writable ? 'px-chip--info' : 'px-chip--neutral'}`}>
                              {role.writable ? '可写源码' : '只读顾问'}
                            </span>
                            <span className="px-chip px-chip--neutral font-mono">
                              {role.repoAlias}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setRoleTemplatesDraft((prev) => prev.filter((_, idx) => idx !== index))
                            }
                            className="px-btn px-btn--danger px-2 py-0.5 text-[11px]"
                          >
                            删除
                          </button>
                        </div>

                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <label className="space-y-1">
                            <span className="block text-[11px] font-bold text-[var(--px-muted)]">
                              @Handle（2~24 位字母/数字/_/-）
                            </span>
                            <input
                              type="text"
                              value={role.handle}
                              onChange={(e) => updateItem({ handle: e.target.value })}
                              className="px-input w-full font-mono"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="block text-[11px] font-bold text-[var(--px-muted)]">
                              显示名称
                            </span>
                            <input
                              type="text"
                              value={role.displayName}
                              onChange={(e) => updateItem({ displayName: e.target.value })}
                              className="px-input w-full"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="block text-[11px] font-bold text-[var(--px-muted)]">
                              绑定引擎
                            </span>
                            <select
                              value={role.engineId}
                              onChange={(e) => updateItem({ engineId: e.target.value })}
                              className="px-input w-full"
                            >
                              {engines.map((engine) => (
                                <option key={engine.id} value={engine.id}>
                                  {engine.displayName} ({engine.id})
                                </option>
                              ))}
                              {engines.every((e) => e.id !== role.engineId) ? (
                                <option value={role.engineId}>{role.engineId}</option>
                              ) : null}
                            </select>
                          </label>
                          <label className="space-y-1">
                            <span className="block text-[11px] font-bold text-[var(--px-muted)]">
                              归属仓库与权限
                            </span>
                            <div className="flex items-center gap-1.5">
                              <select
                                value={role.repoAlias}
                                onChange={(e) => updateItem({ repoAlias: e.target.value })}
                                className="px-input min-w-0 flex-1 font-mono"
                              >
                                {repoOptions.map((alias) => (
                                  <option key={alias} value={alias}>
                                    {alias === 'primary' ? 'primary（主仓库）' : alias}
                                  </option>
                                ))}
                              </select>
                              <select
                                value={role.writable ? 'write' : 'readonly'}
                                onChange={(e) => updateItem({ writable: e.target.value === 'write' })}
                                className="px-input w-28"
                              >
                                <option value="write">可写代码</option>
                                <option value="readonly">只读模式</option>
                              </select>
                            </div>
                          </label>
                        </div>

                        <label className="block space-y-1">
                          <span className="block text-[11px] font-bold text-[var(--px-muted)]">
                            角色专属提示词（System Prompt，首轮自动注入）
                          </span>
                          <textarea
                            rows={2}
                            value={role.systemPrompt}
                            onChange={(e) => updateItem({ systemPrompt: e.target.value })}
                            placeholder="说明该成员职责、编码边界与协作约束…"
                            className="px-input w-full resize-y"
                          />
                        </label>

                        <label className="block space-y-1">
                          <span className="block text-[11px] font-bold text-[var(--px-muted)]">
                            引用 Skill / 规范文件路径（每行一个，相对或绝对路径）
                          </span>
                          <textarea
                            rows={2}
                            value={role.skillPaths.join('\n')}
                            onChange={(e) => updateItem({ skillPaths: splitNonEmptyLines(e.target.value) })}
                            placeholder=".agent/skills/frontend/SKILL.md"
                            className="px-input w-full resize-y font-mono text-[11px]"
                          />
                        </label>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  disabled={savingRoles}
                  onClick={() => void handleSaveRoleTemplates()}
                  className="px-btn px-btn--primary px-4"
                >
                  {savingRoles ? '保存中…' : '保存角色模板'}
                </button>
              </div>
            </div>
          ) : activeTab === 'git' ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-[var(--px-ink)]">Git 仓库与 Worktree 实时状态</span>
                <button
                  type="button"
                  onClick={() => void loadGitInfo(project.id)}
                  disabled={loadingGit}
                  className="px-btn px-2.5 py-1"
                >
                  <PixelIcon name="refresh" size={11} className={loadingGit ? 'anim-pulse' : ''} />
                  <span>{loadingGit ? '刷新中…' : '刷新'}</span>
                </button>
              </div>

              {gitError !== null ? (
                <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-3 py-2 font-bold text-[#9B2222]">
                  {gitError}
                </div>
              ) : null}

              {!isGitRepo ? (
                <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-bg)] p-4 text-center text-[var(--px-muted)]">
                  当前目录尚未执行 `git init`，任务将直接在目录中运行，无分支或 Worktree 隔离记录。
                </div>
              ) : gitInfo === null ? (
                <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-bg)] p-4 text-center text-[var(--px-muted)]">
                  正在读取 Git 状态…
                </div>
              ) : (
                <>
                  {/* 仓库摘要 */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-bg)] p-2.5">
                      <div className="text-[11px] text-[var(--px-muted)]">当前主分支</div>
                      <div className="mt-1 flex items-center gap-1 font-mono font-bold text-[var(--px-ink)]">
                        <PixelIcon name="branch" size={12} />
                        <span className="truncate">{gitInfo.currentBranch ?? 'HEAD 游离'}</span>
                      </div>
                    </div>
                    <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-bg)] p-2.5">
                      <div className="text-[11px] text-[var(--px-muted)]">主工作区未提交变更</div>
                      <div className="mt-1 font-mono font-bold text-[var(--px-ink)]">
                        {gitInfo.dirtyCount} 项
                      </div>
                    </div>
                    <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-bg)] p-2.5">
                      <div className="text-[11px] text-[var(--px-muted)]">远程仓库</div>
                      <div className="mt-1 truncate font-mono text-[11px] text-[var(--px-ink)]">
                        {gitInfo.remotes.length === 0
                          ? '无 remote'
                          : gitInfo.remotes.map((r) => `${r.name}`).join(', ')}
                      </div>
                    </div>
                  </div>

                  {gitInfo.remotes.length > 0 ? (
                    <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-2.5">
                      <div className="mb-1.5 font-bold">Remote 地址</div>
                      <div className="space-y-1">
                        {gitInfo.remotes.map((remote) => (
                          <div
                            key={`${remote.name}-${remote.url}`}
                            className="flex flex-wrap items-center gap-2 font-mono text-[11px]"
                          >
                            <span className="px-chip px-chip--neutral">{remote.name}</span>
                            <span className="break-all text-[var(--px-muted)]">{remote.url}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {/* 分支列表 */}
                  <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="font-bold">本地分支（{gitInfo.branches.length}）</span>
                    </div>
                    {gitInfo.branches.length === 0 ? (
                      <p className="text-[var(--px-muted)]">尚无提交历史或本地分支。</p>
                    ) : (
                      <div className="space-y-1.5">
                        {gitInfo.branches.map((branch) => (
                          <div
                            key={branch.name}
                            className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--px-line)] bg-[var(--px-bg)] px-2.5 py-1.5"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <PixelIcon name="branch" size={11} className="shrink-0 text-[var(--px-muted)]" />
                              <span className="truncate font-mono font-bold text-[var(--px-ink)]">
                                {branch.name}
                              </span>
                              {branch.current ? <span className="px-chip px-chip--success">HEAD</span> : null}
                              {branch.isCrewBranch ? <span className="px-chip px-chip--info">CrewDesk</span> : null}
                            </div>

                            {branch.linkedTaskId !== null ? (
                              <button
                                type="button"
                                onClick={() => {
                                  void selectTask(branch.linkedTaskId as string);
                                  closeProjectSettings();
                                }}
                                className="px-btn px-2 py-0.5 text-[11px]"
                              >
                                跳转会话：{branch.linkedTaskTitle ?? branch.linkedTaskId}
                              </button>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Worktree 列表 */}
                  <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                    <div className="mb-2 font-bold">Worktree 列表（{gitInfo.worktrees.length}）</div>
                    {gitInfo.worktrees.length === 0 ? (
                      <p className="text-[var(--px-muted)]">未检测到 Worktree。</p>
                    ) : (
                      <div className="space-y-2">
                        {gitInfo.worktrees.map((wt) => (
                          <div
                            key={wt.path}
                            className="rounded border border-[var(--px-line)] bg-[var(--px-bg)] p-2.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`px-chip ${
                                    wt.isMain
                                      ? 'px-chip--neutral'
                                      : wt.isCrewWorktree
                                        ? 'px-chip--info'
                                        : 'px-chip--warn'
                                  }`}
                                >
                                  {wt.isMain ? '主工作区' : wt.isCrewWorktree ? 'CrewDesk 隔离' : '外部 Worktree'}
                                </span>
                                <span className="font-mono font-bold text-[var(--px-ink)]">
                                  {wt.branch ?? 'HEAD 游离'}
                                </span>
                                <span className="font-mono text-[11px] text-[var(--px-muted)]">
                                  @{wt.headSha.slice(0, 7)}
                                </span>
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                <ExternalOpenMenu path={wt.path} variant="inline" align="right" />
                                {wt.linkedTaskId !== null ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void selectTask(wt.linkedTaskId as string);
                                      closeProjectSettings();
                                    }}
                                    className="px-btn px-2 py-0.5 text-[11px]"
                                  >
                                    {wt.linkedTaskTitle ?? wt.linkedTaskId}
                                  </button>
                                ) : null}
                                {wt.canPrune ? (
                                  <button
                                    type="button"
                                    onClick={() => void handlePruneWorktree(wt.path)}
                                    disabled={pruningPath === wt.path}
                                    className="px-btn px-btn--danger px-2 py-0.5 text-[11px]"
                                  >
                                    {pruningPath === wt.path ? '清理中…' : '安全清理'}
                                  </button>
                                ) : null}
                              </div>
                            </div>

                            <div className="mt-1 break-all font-mono text-[11px] text-[var(--px-muted)]">
                              {wt.path}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* 仓库级 .crewdesk.yaml 检测状态 */}
              <div className="rounded-[6px] border-2 border-[var(--px-line)] bg-[var(--px-bg)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold">
                    <span>仓库级钩子文件</span>
                    <span
                      className={`px-chip ${
                        gitInfo?.yamlHooksDetected ? 'px-chip--success' : 'px-chip--neutral'
                      }`}
                    >
                      {gitInfo?.yamlHooksDetected ? '已检测到基线配置' : '未检测到 .crewdesk.yaml'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyTemplate()}
                    className="px-btn px-2.5 py-1 text-[11px]"
                  >
                    <PixelIcon name="clipboard" size={11} />
                    <span>{copiedTemplate ? '已复制模板' : '复制 .crewdesk.yaml 模板'}</span>
                  </button>
                </div>

                {gitInfo?.yamlHooksPath ? (
                  <p className="mt-1.5 break-all font-mono text-[11px] text-[var(--px-ink)]">
                    文件：{gitInfo.yamlHooksPath}
                  </p>
                ) : null}

                <p className="mt-1 text-[11px] text-[var(--px-muted)]">
                  新建任务 Worktree 与并行子 Worktree 初始化时自动执行：仓库 `.crewdesk.yaml` 为团队共享基线，下方本地配置会叠加覆盖到当前项目。
                </p>

                {gitInfo && gitInfo.hookWarnings.length > 0 ? (
                  <div className="mt-2 space-y-1 rounded border border-[var(--px-amber)] bg-[#FEF3C7] p-2 text-[11px] text-[#92400E]">
                    {gitInfo.hookWarnings.map((warn, idx) => (
                      <div key={idx}>{warn}</div>
                    ))}
                  </div>
                ) : null}
              </div>

              <label className="block">
                <span className="mb-1 block font-bold">复制文件（copyFiles，每行一个相对路径）</span>
                <textarea
                  rows={2}
                  value={copyFilesText}
                  onChange={(event) => setCopyFilesText(event.target.value)}
                  placeholder=".env.local&#10;.npmrc"
                  className="px-input w-full font-mono text-[11px]"
                />
              </label>

              <label className="block">
                <span className="mb-1 block font-bold">软链目录（symlinkDirs，每行一个相对目录）</span>
                <textarea
                  rows={2}
                  value={symlinkDirsText}
                  onChange={(event) => setSymlinkDirsText(event.target.value)}
                  placeholder="node_modules&#10;.venv"
                  className="px-input w-full font-mono text-[11px]"
                />
              </label>

              <label className="block">
                <span className="mb-1 block font-bold">初始化命令（setupCommands，每行一条命令）</span>
                <textarea
                  rows={2}
                  value={setupCommandsText}
                  onChange={(event) => setSetupCommandsText(event.target.value)}
                  placeholder="pnpm install --frozen-lockfile"
                  className="px-input w-full font-mono text-[11px]"
                />
              </label>

              <label className="block">
                <span className="mb-1 block font-bold">环境变量（env，每行一条 KEY=VALUE）</span>
                <textarea
                  rows={2}
                  value={envText}
                  onChange={(event) => setEnvText(event.target.value)}
                  placeholder="NODE_ENV=development"
                  className="px-input w-full font-mono text-[11px]"
                />
              </label>

              {gitInfo?.yamlHooksDetected ? (
                <div className="rounded-[6px] border border-[var(--px-line)] bg-[var(--px-surface)] p-2.5 text-[11px]">
                  <div className="font-bold text-[var(--px-ink)]">合并后生效规则预览</div>
                  <div className="mt-1 space-y-0.5 font-mono text-[var(--px-muted)]">
                    <div>copyFiles: {gitInfo.effectiveHooks.copyFiles.join(', ') || '（无）'}</div>
                    <div>symlinkDirs: {gitInfo.effectiveHooks.symlinkDirs.join(', ') || '（无）'}</div>
                    <div>setupCommands: {gitInfo.effectiveHooks.setupCommands.join(' && ') || '（无）'}</div>
                  </div>
                </div>
              ) : null}

              {hooksFeedback !== null ? (
                <div className="rounded-[5px] border-2 border-[var(--px-green)] bg-[#E6F4EA] px-3 py-2 font-bold text-[#1F5A36]">
                  {hooksFeedback}
                </div>
              ) : null}
              {hooksError !== null ? (
                <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-3 py-2 font-bold text-[#9B2222]">
                  {hooksError}
                </div>
              ) : null}

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void handleSaveHooks()}
                  disabled={savingHooks}
                  className="px-btn px-btn--primary px-4"
                >
                  {savingHooks ? '保存中…' : '保存钩子配置'}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 底栏 */}
        <div className="flex shrink-0 justify-end border-t-2 border-[var(--px-line)] bg-[var(--px-surface-2)] px-4 py-2.5">
          <button type="button" onClick={closeProjectSettings} className="px-btn px-4">
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
