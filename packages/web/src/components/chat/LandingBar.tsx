import { useState, type ReactElement } from 'react';

import type { DiffSnapshot, LandTaskResponse, Task, TaskStatus } from '@crewdesk/shared';

import { PixelIcon } from '../ui/PixelIcon';

interface LandingBarProps {
  task: Task;
  diff: DiffSnapshot | undefined;
  landingBusy: boolean;
  lastLandResult: LandTaskResponse | null;
  errorBanner: string | null;
  onOpenReport: () => void;
  onLand: (action: 'merge_uncommitted' | 'export_patch' | 'keep_branch' | 'discard', allowDirtyTarget?: boolean) => Promise<LandTaskResponse | null>;
  onDismissResult: () => void;
}

const RUNNING_STATUSES: TaskStatus[] = ['planning', 'running', 'merging', 'reviewing'];

/**
 * 安全代码落地操作条：
 * - 绝不自动 commit 或 push，全部动作由用户显式点击；
 * - 提供「验收报告」、「合并到主工作区（未提交）」、「导出 .patch」、「保留分支」、「丢弃清理」。
 */
export function LandingBar({
  task,
  diff,
  landingBusy,
  lastLandResult,
  errorBanner,
  onOpenReport,
  onLand,
  onDismissResult,
}: LandingBarProps): ReactElement | null {
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const isRunning = RUNNING_STATUSES.includes(task.status);
  const fileCount = diff?.files.length ?? 0;
  const hasChanges = fileCount > 0;
  const shouldShow =
    !isRunning &&
    (hasChanges ||
      task.status === 'completed' ||
      task.reportPath !== null ||
      lastLandResult !== null);

  if (!shouldShow) return null;

  const handleExportPatch = async (): Promise<void> => {
    const res = await onLand('export_patch');
    if (res !== null && typeof res.patchContent === 'string') {
      const blob = new Blob([res.patchContent], { type: 'text/x-diff;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `crewdesk-${task.id.slice(0, 8)}.patch`;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  const canLandGit = task.isGitRepo && task.worktreePath !== null;
  const showDirtyOverride =
    errorBanner !== null && errorBanner.includes('主工作区存在未提交改动') && canLandGit;

  return (
    <div className="shrink-0 space-y-1.5 border-t-2 border-[var(--px-line)] bg-[var(--px-surface-2)] px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 font-bold">
          <PixelIcon name="branch" size={12} className="text-[var(--px-maroon)]" />
          <span className="truncate">
            {hasChanges
              ? `${fileCount} 个文件待落地 (+${diff?.totalAdditions ?? 0} / -${diff?.totalDeletions ?? 0})`
              : task.worktreePath === null && task.isGitRepo
                ? 'Worktree 已收口'
                : '交付与代码落地'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onOpenReport}
            className="px-btn px-btn--gold py-1"
            title="打开离线单文件图文 HTML 验收报告"
          >
            <PixelIcon name="file" size={11} />
            验收报告
          </button>

          {canLandGit ? (
            <>
              <button
                type="button"
                disabled={landingBusy}
                onClick={() => void onLand('merge_uncommitted')}
                className="px-btn px-btn--primary py-1"
                title="应用回主仓库工作区，保留未提交状态（绝不自动 commit）"
              >
                <PixelIcon name="check" size={11} />
                合并到主工作区
              </button>

              <button
                type="button"
                disabled={landingBusy}
                onClick={() => void handleExportPatch()}
                className="px-btn py-1"
              >
                导出 .patch
              </button>

              <button
                type="button"
                disabled={landingBusy}
                onClick={() => void onLand('keep_branch')}
                className="px-btn py-1"
              >
                保留分支
              </button>

              {confirmDiscard ? (
                <button
                  type="button"
                  disabled={landingBusy}
                  onClick={() => {
                    setConfirmDiscard(false);
                    void onLand('discard');
                  }}
                  className="px-btn border-[var(--px-red)] bg-[var(--px-red)] py-1 text-white"
                >
                  确认丢弃？
                </button>
              ) : (
                <button
                  type="button"
                  disabled={landingBusy}
                  onClick={() => setConfirmDiscard(true)}
                  className="px-btn py-1 text-[#9B2222]"
                >
                  <PixelIcon name="trash" size={11} />
                  丢弃
                </button>
              )}
            </>
          ) : null}
        </div>
      </div>

      {showDirtyOverride ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--px-amber)] bg-[#FEF3C7] px-2 py-1 text-[11px] font-semibold text-[#92400E]">
          <span>检测到主工作区有未提交改动，为防误覆盖已保护性拦截。</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={landingBusy}
              onClick={() => void onLand('merge_uncommitted', true)}
              className="px-btn py-0.5 text-[11px]"
            >
              强制尝试应用
            </button>
            <button
              type="button"
              disabled={landingBusy}
              onClick={() => void handleExportPatch()}
              className="px-btn px-btn--gold py-0.5 text-[11px]"
            >
              改为导出 .patch
            </button>
          </div>
        </div>
      ) : null}

      {lastLandResult !== null ? (
        <div className="flex items-center justify-between gap-2 rounded border border-[var(--px-green)] bg-[#E4F5EA] px-2.5 py-1 text-[11px] font-semibold text-[#1B5E38]">
          <span className="min-w-0 truncate">{lastLandResult.summary}</span>
          <button
            type="button"
            onClick={onDismissResult}
            aria-label="关闭落地结果提示"
            className="shrink-0 opacity-75 hover:opacity-100"
          >
            <PixelIcon name="close" size={10} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
