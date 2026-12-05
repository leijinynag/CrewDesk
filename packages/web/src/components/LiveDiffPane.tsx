import { useMemo, useState, type ReactElement } from 'react';

import { useCrewStore } from '../stores/useCrewStore';

interface DiffRow {
  kind: 'hunk' | 'add' | 'del' | 'ctx' | 'meta';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

/**
 * 解析 Unified Diff 为可渲染行。
 *
 * 为什么不直接用 `white-space: pre` 平铺原始文本：
 * - 需求要求带行号/前缀高亮；统一解析后可为 add/del/ctx 行分别标出旧新行号，
 *   同时把 `diff --git`、`index`、`---`、`+++` 等头信息降级为 muted 元信息。
 */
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

export function LiveDiffPane(): ReactElement {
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

  if (task === undefined || activeTaskId === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-[var(--px-muted)]">
        选择左侧任务后，这里会显示实时代码 Diff 或产物文件列表。
      </div>
    );
  }

  return (
    <section className="flex min-h-0 flex-col bg-[var(--px-surface)] xl:col-span-7">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b-2 border-[var(--px-border)]/30 px-3 py-2">
        <div className="text-xs font-extrabold text-[var(--px-ink)]">📝 实时代码 Diff / 产物文件</div>
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs text-[var(--px-green)]">+{diff?.totalAdditions ?? 0}</span>
          <span className="font-mono text-xs text-[var(--px-red)]">-{diff?.totalDeletions ?? 0}</span>
          <button
            onClick={() => void refreshDiff()}
            className="px-btn bg-[var(--px-surface-2)] px-2 py-1 text-xs font-bold"
          >
            🔄 刷新
          </button>
        </div>
      </div>

      {diff?.isGitRepo === true ? (
        <>
          {files.length > 0 ? (
            <div className="flex shrink-0 flex-wrap gap-1.5 border-b-2 border-[var(--px-border)]/30 px-3 py-2">
              {files.map((file) => {
                const active = file.path === selectedFile?.path;
                return (
                  <button
                    key={file.path}
                    onClick={() => setSelectedPath(file.path)}
                    className={`rounded border px-2 py-1 font-mono text-xs ${
                      active
                        ? 'border-[var(--px-border)] bg-[var(--px-ink)] font-bold text-[var(--px-gold)]'
                        : 'border-[var(--px-border)]/40 bg-[var(--px-bg)] text-[var(--px-ink)]'
                    }`}
                  >
                    {file.path.split('/').pop() ?? file.path}{' '}
                    <span className="text-[var(--px-green)]">+{file.additions}</span>/
                    <span className="text-[var(--px-red)]">-{file.deletions}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-[var(--px-muted)]">
              当前隔离 worktree 无改动。
              {task.worktreePath !== null ? (
                <span className="mt-1 block font-mono text-xs">worktree: {task.worktreePath}</span>
              ) : null}
            </div>
          )}

          {selectedFile !== null ? (
            <div className="min-h-0 flex-1 overflow-auto bg-white">
              {rows.map((row, index) => {
                const className = ROW_CLASS[row.kind];
                return (
                  <div
                    key={`${row.kind}-${index}-${row.text.slice(0, 24)}`}
                    className={`flex whitespace-pre px-3 py-0.5 font-mono text-xs leading-relaxed ${className}`}
                  >
                    <span className="w-10 shrink-0 select-none pr-2 text-right text-[var(--px-muted)]">
                      {row.oldLine ?? ''}
                    </span>
                    <span className="w-10 shrink-0 select-none pr-2 text-right text-[var(--px-muted)]">
                      {row.newLine ?? ''}
                    </span>
                    <span className="min-w-0 flex-1">{row.text}</span>
                  </div>
                );
              })}
            </div>
          ) : null}
        </>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <div className="mb-2 rounded border-2 border-[var(--px-border)]/40 bg-[var(--px-bg)] px-2.5 py-2 text-xs font-bold">
            📁 非 Git 工作区 · 目录文件清单
            <span className="mt-0.5 block font-mono text-xs font-normal text-[var(--px-muted)]">{task.targetDir}</span>
          </div>
          {(diff?.workspaceFiles ?? []).length === 0 ? (
            <div className="rounded-md border-2 border-dashed border-[var(--px-border)]/40 p-4 text-center text-xs text-[var(--px-muted)]">
              未扫描到产物文件。
            </div>
          ) : (
            <ul className="space-y-1">
              {(diff?.workspaceFiles ?? []).map((file) => (
                <li key={file} className="rounded border border-[var(--px-border)]/25 bg-white px-2.5 py-1.5 font-mono text-xs">
                  {file}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
