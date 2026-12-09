import { useState, type ReactElement } from 'react';

import { getTaskReportUrl } from '../../api/client';
import { useCrewStore } from '../../stores/useCrewStore';
import { PixelIcon } from '../ui/PixelIcon';

/**
 * 离线单文件 HTML 验收报告内嵌预览弹窗。
 *
 * 报告由 Daemon 确定性采集并内置纯矢量 SVG 与折叠式 Diff，断网也可直接在独立浏览器打开。
 */
export function ReportPreviewModal(): ReactElement {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const reportModalOpen = useCrewStore((state) => state.reportModalOpen);
  const generatingReport = useCrewStore((state) => state.generatingReport);
  const tasks = useCrewStore((state) => state.tasks);
  const closeReportModal = useCrewStore((state) => state.closeReportModal);
  const generateReport = useCrewStore((state) => state.generateReport);

  const [reloadTick, setReloadTick] = useState(0);

  const task = tasks.find((t) => t.id === activeTaskId);
  if (!reportModalOpen || task === undefined) {
    return <></>;
  }

  const previewUrl = getTaskReportUrl(task.id, { nonce: reloadTick });
  const downloadUrl = getTaskReportUrl(task.id, { download: true, nonce: reloadTick });

  const handleRegenerateWithAi = async (): Promise<void> => {
    const ok = await generateReport(true);
    if (ok) {
      setReloadTick((prev) => prev + 1);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-5">
      <div className="px-panel flex h-[88vh] w-full max-w-6xl flex-col overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-maroon)] px-4 py-2.5 text-[var(--px-surface)]">
          <span className="flex items-center gap-1.5 text-sm font-extrabold">
            <PixelIcon name="file" size={14} />
            离线 HTML 验收报告 · {task.title}
          </span>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={generatingReport}
              onClick={() => void handleRegenerateWithAi()}
              className="px-btn px-btn--gold py-1"
            >
              <PixelIcon name="spark" size={11} />
              {generatingReport ? '生成解读中…' : 'AI 语义重构报告'}
            </button>
            <a
              href={previewUrl}
              target="_blank"
              rel="noreferrer"
              className="px-btn py-1 no-underline"
            >
              新标签页打开
            </a>
            <a href={downloadUrl} download className="px-btn py-1 no-underline">
              下载离线 HTML
            </a>
            <button
              type="button"
              onClick={closeReportModal}
              aria-label="关闭报告预览"
              className="px-btn px-btn--icon bg-[var(--px-surface)] text-[var(--px-ink)]"
            >
              <PixelIcon name="close" size={11} />
            </button>
          </div>
        </div>

        <iframe
          key={`${task.id}-${reloadTick}`}
          src={previewUrl}
          title={`CrewDesk 验收报告 - ${task.title}`}
          sandbox="allow-scripts allow-same-origin"
          className="min-h-0 w-full flex-1 border-0 bg-[var(--px-bg)]"
        />
      </div>
    </div>
  );
}
