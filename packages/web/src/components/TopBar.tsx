import type { ReactElement } from 'react';

import type { OrchestrationMode, TaskStatus, TeamSubMode } from '@crewdesk/shared';

import { useCrewStore } from '../stores/useCrewStore';
import { chipClassForTone, TASK_STATUS_META } from '../utils/statusMeta';
import { PixelAvatar } from './PixelAvatar';
import { ExternalOpenMenu } from './ui/ExternalOpenMenu';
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
  const nodesByTask = useCrewStore((state) => state.nodesByTask);
  const diffByTask = useCrewStore((state) => state.diffByTask);
  const plansByTask = useCrewStore((state) => state.plansByTask);
  const crewByTask = useCrewStore((state) => state.crewByTask);
  const sseStatus = useCrewStore((state) => state.sseStatus);
  const requestSwitchMode = useCrewStore((state) => state.requestSwitchMode);
  const switchTeamSubMode = useCrewStore((state) => state.switchTeamSubMode);
  const requestSwitchEngine = useCrewStore((state) => state.requestSwitchEngine);
  const stopActiveTask = useCrewStore((state) => state.stopActiveTask);
  const openTeamConfigModal = useCrewStore((state) => state.openTeamConfigModal);
  const openHandoffModal = useCrewStore((state) => state.openHandoffModal);
  const openReportModal = useCrewStore((state) => state.openReportModal);
  const openPlansDrawer = useCrewStore((state) => state.openPlansDrawer);
  const openCommandPalette = useCrewStore((state) => state.openCommandPalette);
  const notificationsEnabled = useCrewStore((state) => state.notificationsEnabled);
  const notificationPermission = useCrewStore((state) => state.notificationPermission);
  const toggleNotifications = useCrewStore((state) => state.toggleNotifications);

  const task = tasks.find((item) => item.id === activeTaskId);
  const nodes = activeTaskId === null ? [] : (nodesByTask[activeTaskId] ?? []);
  const taskPlans = activeTaskId === null ? [] : (plansByTask[activeTaskId] ?? []);
  const crewMembers = activeTaskId === null ? [] : (crewByTask[activeTaskId] ?? []);
  const diff = activeTaskId === null ? undefined : diffByTask[activeTaskId];
  const pausedQuotaNode =
    nodes.find((node) => node.status === 'paused_quota') ??
    (task?.status === 'paused_quota' ? nodes[nodes.length - 1] : undefined);
  const canPreviewReport =
    task !== undefined &&
    (task.status === 'completed' || task.reportPath !== null || (diff?.files.length ?? 0) > 0);
  const engine = task === undefined ? undefined : engines.find((item) => item.id === task.defaultEngineId);
  const isMulti = task?.orchestrationMode === 'multi';
  const teamSubMode: TeamSubMode = task?.teamSubMode ?? 'workflow';
  const isRunning =
    task !== undefined &&
    (RUNNING_STATUSES.includes(task.status) || crewMembers.some((m) => m.status === 'working'));
  const sseMeta = SSE_DOT_META[sseStatus] ?? SSE_DOT_META.disconnected;

  const setMode = (next: OrchestrationMode): void => {
    if (task === undefined || task.orchestrationMode === next) return;
    requestSwitchMode(next);
  };

  return (
    <header className="relative z-30 flex h-[50px] shrink-0 items-center justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-maroon)] px-3.5 text-[var(--px-surface)]">
      {/* 左侧：任务标题与分支/路径 */}
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-extrabold">
            {task === undefined ? 'CrewDesk' : task.title}
          </div>
          {task !== undefined ? (
            <div className="flex items-center gap-1.5 text-[11px]">
              <span className="inline-flex items-center gap-1 rounded border border-[var(--px-gold)]/55 bg-white/10 px-1.5 py-0.5 font-mono text-[var(--px-surface)]/90">
                <PixelIcon name={task.isGitRepo ? 'branch' : 'folder'} size={10} />
                <span>{task.isGitRepo ? (task.branchName ?? 'worktree') : '目录'}</span>
              </span>
              <ExternalOpenMenu path={task.worktreePath ?? task.targetDir} variant="topbar" align="left" />
              <span className="hidden truncate font-mono text-[var(--px-surface)]/70 lg:inline">{task.targetDir}</span>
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

            {isMulti ? (
              <div
                role="group"
                aria-label="团队子模式"
                className="flex overflow-hidden rounded-[5px] border-2 border-[var(--px-border)] bg-[var(--px-surface-2)] text-[11px] font-bold text-[var(--px-ink)]"
              >
                <button
                  type="button"
                  aria-pressed={teamSubMode === 'workflow'}
                  onClick={() => {
                    if (teamSubMode !== 'workflow') void switchTeamSubMode('workflow');
                  }}
                  className={`px-2 py-1 transition ${
                    teamSubMode === 'workflow'
                      ? 'bg-[var(--px-maroon)] text-[var(--px-surface)]'
                      : 'hover:bg-black/5'
                  }`}
                >
                  工作流
                </button>
                <button
                  type="button"
                  aria-pressed={teamSubMode === 'group_chat'}
                  onClick={() => {
                    if (teamSubMode !== 'group_chat') void switchTeamSubMode('group_chat');
                  }}
                  className={`px-2 py-1 transition ${
                    teamSubMode === 'group_chat'
                      ? 'bg-[var(--px-maroon)] text-[var(--px-surface)]'
                      : 'hover:bg-black/5'
                  }`}
                >
                  群聊
                </button>
              </div>
            ) : null}
          </>
        ) : null}

        {pausedQuotaNode !== undefined ? (
          <button
            type="button"
            onClick={() => openHandoffModal(pausedQuotaNode.id)}
            className="px-btn border-[var(--px-border)] bg-[var(--px-red)] py-1 text-white"
            title="节点因限流或异常冻结，点击导出快照或一键切换引擎接管"
          >
            <PixelIcon name="alert" size={11} />
            <span>额度受限 · 接管</span>
          </button>
        ) : null}

        {task !== undefined ? (
          <button
            type="button"
            onClick={openPlansDrawer}
            className="px-btn py-1"
            title="查看或编辑本会话的版本化 PLAN.md 文档"
          >
            <PixelIcon name="clipboard" size={11} />
            <span>Plans ({taskPlans.length})</span>
          </button>
        ) : null}

        {canPreviewReport ? (
          <button
            type="button"
            onClick={openReportModal}
            className="px-btn py-1"
            title="查看离线图文 HTML 验收报告"
          >
            <PixelIcon name="file" size={11} />
            <span className="hidden sm:inline">报告</span>
          </button>
        ) : null}

        {/* 极简快速跳转、桌面通知静音开关与 SSE 连接状态点 */}
        <button
          type="button"
          onClick={openCommandPalette}
          title="快速跳转与命令面板 (⌘K / Ctrl+K)"
          aria-label="快速跳转"
          className="hidden items-center gap-1 rounded border border-white/25 bg-black/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--px-surface)] hover:border-[var(--px-gold)] sm:inline-flex"
        >
          <PixelIcon name="search" size={10} />
          <span>⌘K</span>
        </button>

        <button
          type="button"
          onClick={() => void toggleNotifications()}
          title={
            !notificationsEnabled
              ? '通知已静音，点击恢复提醒'
              : notificationPermission === 'denied'
                ? '浏览器已禁用通知权限，可在站点设置中开启'
                : notificationPermission === 'default'
                  ? '点击授权开启桌面通知'
                  : '桌面通知已开启，点击静音'
          }
          aria-label={notificationsEnabled ? '静音通知' : '开启桌面通知'}
          className={`flex h-6 w-6 items-center justify-center rounded border transition ${
            notificationsEnabled && notificationPermission !== 'denied'
              ? 'border-white/25 bg-black/15 text-[var(--px-gold)] hover:border-[var(--px-gold)]'
              : 'border-white/20 bg-black/10 text-[var(--px-surface)]/55 hover:border-white/40'
          }`}
        >
          <PixelIcon
            name={notificationsEnabled && notificationPermission !== 'denied' ? 'bell' : 'bellOff'}
            size={11}
          />
        </button>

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
