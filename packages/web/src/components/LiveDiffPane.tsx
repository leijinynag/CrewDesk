import { useMemo, useState, type ReactElement } from 'react';

import { useCrewStore } from '../stores/useCrewStore';
import { PixelIcon } from './ui/PixelIcon';

interface DiffRow {
  kind: 'hunk' | 'add' | 'del' | 'ctx' | 'meta';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

interface LiveDiffPaneProps {
  onClose?: () => void;
}

function parseUnifiedDiff(diff: string): DiffRow[] {
  const lines = diff.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const rows: DiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match !== null) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
      rows.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (
      line.startsWith('diff --git') ||
      line.startsWith('index ') ||
      line.startsWith('---') ||
      line.startsWith('+++') ||
      line.startsWith('\\ No newline')
    ) {
      rows.push({ kind: 'meta', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (line.startsWith('+')) {
      rows.push({ kind: 'add', oldLine: null, newLine, text: line });
      newLine += 1;
      continue;
    }

    if (line.startsWith('-')) {
      rows.push({ kind: 'del', oldLine, newLine: null, text: line });
      oldLine += 1;
      continue;
    }

    if (line.startsWith(' ')) {
      rows.push({ kind: 'ctx', oldLine, newLine, text: line });
      oldLine += 1;
      newLine += 1;
      continue;
    }

    rows.push({ kind: 'meta', oldLine: null, newLine: null, text: line });
  }

  return rows;
}

const ROW_CLASS: Record<DiffRow['kind'], string> = {
  add: 'diff-add',
  del: 'diff-del',
  hunk: 'diff-hunk font-semibold',
  ctx: '',
  meta: 'diff-meta',
};

export function LiveDiffPane({ onClose }: LiveDiffPaneProps): ReactElement | null {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const tasks = useCrewStore((state) => state.tasks);
  const diffByTask = useCrewStore((state) => state.diffByTask);
  const refreshDiff = useCrewStore((state) => state.refreshDiff);

  const task = tasks.find((item) => item.id === activeTaskId);
  const diff = activeTaskId === null ? undefined : diffByTask[activeTaskId];

  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const files = diff?.files ?? [];
  const selectedFile = files.find((file) => file.path === selectedPath) ?? files[0] ?? null;
  const rows = useMemo(() => (selectedFile === null ? [] : parseUnifiedDiff(selectedFile.unifiedDiff)), [selectedFile]);

  if (task === undefined || activeTaskId === null) return null;

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-[var(--px-surface)]">
      <div className="px-panel__header">
        <div className="flex items-center gap-2">
          <span className="text-xs font-extrabold text-[var(--px-ink)]">改动</span>
          <span className="font-mono text-xs font-bold text-[var(--px-green)]">+{diff?.totalAdditions ?? 0}</span>
          <span className="font-mono text-xs font-bold text-[var(--px-red)]">−{diff?.totalDeletions ?? 0}</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void refreshDiff()}
            title="刷新"
            className="px-btn px-btn--ghost px-btn--icon h-6 w-6"
          >
            <PixelIcon name="refresh" size={12} />
          </button>
          {onClose !== undefined ? (
            <button
              type="button"
              onClick={onClose}
              title="收起"
              className="px-btn px-btn--ghost px-btn--icon h-6 w-6"
            >
              <PixelIcon name="close" size={11} />
            </button>
          ) : null}
        </div>
      </div>

      {task.isGitRepo && task.worktreePath === null ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--px-line)] bg-[#FFF8DB] px-3 py-1.5 text-[11px] font-semibold text-[#7A5200]">
          <PixelIcon name="folder" size={12} className="shrink-0" />
          <span className="min-w-0 truncate">
            直改原仓库模式：改动直接落在 {task.targetDir} 工作区
          </span>
        </div>
      ) : null}

      {diff !== undefined && !diff.isGitRepo ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--px-line)] bg-[var(--px-bg)] px-3 py-1.5 text-xs">
          <PixelIcon name="folder" size={12} className="text-[var(--px-muted)]" />
          <span className="min-w-0 truncate font-mono text-[11px] text-[var(--px-muted)]">
            {task.targetDir}
          </span>
        </div>
      ) : null}

      {files.length > 0 ? (
        <>
          <div className="px-scroll flex shrink-0 flex-wrap gap-1.5 border-b border-[var(--px-line)] px-3 py-2">
            {files.map((file) => {
              const active = file.path === selectedFile?.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => setSelectedPath(file.path)}
                  className={`rounded-[4px] border px-2 py-0.5 font-mono text-xs transition ${
                    active
                      ? 'border-[var(--px-border)] bg-[var(--px-ink)] font-bold text-[var(--px-gold)]'
                      : 'border-[var(--px-line)] bg-[var(--px-bg)] text-[var(--px-ink)] hover:border-[var(--px-border)]'
                  }`}
                >
                  {file.path.split('/').pop() ?? file.path}{' '}
                  <span className="text-[var(--px-green)]">+{file.additions}</span>/
                  <span className="text-[var(--px-red)]">-{file.deletions}</span>
                </button>
              );
            })}
          </div>

          {selectedFile !== null ? (
            <div className="px-scroll min-h-0 flex-1 overflow-auto bg-white">
              {rows.map((row, index) => (
                <div
                  key={`${row.kind}-${index}-${row.text.slice(0, 24)}`}
                  className={`flex whitespace-pre px-3 py-0.5 font-mono text-xs leading-relaxed ${ROW_CLASS[row.kind]}`}
                >
                  <span className="w-9 shrink-0 select-none pr-2 text-right text-[var(--px-muted)]">
                    {row.oldLine ?? ''}
                  </span>
                  <span className="w-9 shrink-0 select-none pr-2 text-right text-[var(--px-muted)]">
                    {row.newLine ?? ''}
                  </span>
                  <span className="min-w-0 flex-1">{row.text}</span>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : diff?.isGitRepo === false && (diff.workspaceFiles ?? []).length > 0 ? (
        <div className="px-scroll min-h-0 flex-1 overflow-y-auto p-3">
          <div className="mb-2 text-[11px] font-bold text-[var(--px-muted)]">目录已有文件（无新改动）</div>
          <ul className="space-y-1">
            {(diff.workspaceFiles ?? []).map((file) => (
              <li
                key={file}
                className="rounded border border-[var(--px-line)] bg-white px-2.5 py-1.5 font-mono text-xs"
              >
                {file}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-[var(--px-muted)]">
          暂无改动
        </div>
      )}
    </section>
  );
}
