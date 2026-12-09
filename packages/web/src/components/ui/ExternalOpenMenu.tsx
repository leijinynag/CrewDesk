import { useEffect, useState, type ReactElement } from 'react';

import type { ExternalAppInfo, ExternalAppKind } from '@crewdesk/shared';

import { useCrewStore } from '../../stores/useCrewStore';
import { PixelIcon } from './PixelIcon';

interface ExternalOpenMenuProps {
  path: string;
  variant?: 'topbar' | 'inline';
  align?: 'left' | 'right';
}

const KIND_LABELS: Record<ExternalAppKind, string> = {
  editor: '编辑器',
  terminal: '终端',
  file_manager: '文件管理器',
};

const KIND_ORDER: readonly ExternalAppKind[] = ['editor', 'terminal', 'file_manager'];

export function ExternalOpenMenu({
  path,
  variant = 'inline',
  align = 'right',
}: ExternalOpenMenuProps): ReactElement {
  const externalApps = useCrewStore((state) => state.externalApps);
  const preferredExternalApp = useCrewStore((state) => state.preferredExternalApp);
  const openExternal = useCrewStore((state) => state.openExternal);

  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-external-open-root="true"]')) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const fallbackApps: ExternalAppInfo[] =
    externalApps.length > 0
      ? externalApps
      : [{ id: 'finder', label: 'Finder', kind: 'file_manager', available: true }];

  const primaryApp =
    fallbackApps.find((item) => item.id === preferredExternalApp && item.available) ??
    fallbackApps.find((item) => item.available && item.kind === 'editor') ??
    fallbackApps.find((item) => item.available) ??
    fallbackApps[0]!;

  const triggerOpen = async (appId = primaryApp.id): Promise<void> => {
    setMenuOpen(false);
    setBusy(true);
    try {
      await openExternal(path, appId);
    } finally {
      setBusy(false);
    }
  };

  const handleCopyPath = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      // 剪贴板不可用时静默忽略。
    }
  };

  const mainBtnClass =
    variant === 'topbar'
      ? 'flex items-center gap-1 rounded-l border border-white/30 bg-black/20 px-2 py-0.5 text-[11px] font-bold text-[var(--px-surface)] transition hover:border-[var(--px-gold)] hover:text-white'
      : 'flex items-center gap-1 rounded-l border-2 border-[var(--px-border)] bg-[var(--px-surface)] px-2 py-0.5 text-[11px] font-bold text-[var(--px-ink)] hover:bg-[var(--px-gold)]';

  const caretBtnClass =
    variant === 'topbar'
      ? 'flex items-center justify-center rounded-r border border-l-0 border-white/30 bg-black/20 px-1 py-0.5 text-[var(--px-surface)] transition hover:border-[var(--px-gold)] hover:text-white'
      : 'flex items-center justify-center rounded-r border-2 border-l-0 border-[var(--px-border)] bg-[var(--px-surface)] px-1 py-0.5 text-[var(--px-ink)] hover:bg-[var(--px-surface-2)]';

  return (
    <div className="relative inline-flex items-stretch" data-external-open-root="true">
      <button
        type="button"
        disabled={busy}
        onClick={() => void triggerOpen(primaryApp.id)}
        title={`在 ${primaryApp.label} 中打开：${path}`}
        aria-label={`在 ${primaryApp.label} 中打开工作区`}
        className={mainBtnClass}
      >
        <PixelIcon name="externalLink" size={10} />
        <span>{busy ? '打开中…' : primaryApp.label}</span>
      </button>

      <button
        type="button"
        onClick={() => setMenuOpen((prev) => !prev)}
        title="选择编辑器、终端或文件管理器打开"
        aria-label="选择外部打开方式"
        aria-expanded={menuOpen}
        className={caretBtnClass}
      >
        <PixelIcon name="chevronDown" size={9} />
      </button>

      {menuOpen ? (
        <div
          className={`px-panel absolute top-full z-50 mt-1 w-52 overflow-hidden py-1 text-[11px] text-[var(--px-ink)] ${
            align === 'left' ? 'left-0' : 'right-0'
          }`}
        >
          <div className="border-b border-[var(--px-line)] px-2.5 py-1 text-[10px] font-extrabold text-[var(--px-muted)]">
            外部直达工作区
          </div>

          {KIND_ORDER.map((kind) => {
            const appsOfKind = fallbackApps.filter((item) => item.kind === kind);
            if (appsOfKind.length === 0) return null;
            return (
              <div key={kind} className="border-b border-[var(--px-line)]/60 py-1 last:border-b-0">
                <div className="px-2.5 py-0.5 text-[10px] font-bold text-[var(--px-muted)]">
                  {KIND_LABELS[kind]}
                </div>
                {appsOfKind.map((app) => (
                  <button
                    key={app.id}
                    type="button"
                    disabled={!app.available}
                    onClick={() => void triggerOpen(app.id)}
                    className={`flex w-full items-center justify-between px-2.5 py-1 text-left font-bold ${
                      app.available
                        ? 'hover:bg-[var(--px-gold)]/60'
                        : 'cursor-not-allowed text-[var(--px-muted)]/60'
                    }`}
                  >
                    <span>{app.label}</span>
                    {!app.available ? (
                      <span className="text-[10px] font-normal">未安装</span>
                    ) : app.id === primaryApp.id ? (
                      <PixelIcon name="check" size={10} className="text-[var(--px-maroon)]" />
                    ) : null}
                  </button>
                ))}
              </div>
            );
          })}

          <div className="border-t border-[var(--px-line)] pt-1">
            <button
              type="button"
              onClick={() => void handleCopyPath()}
              className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left font-bold hover:bg-[var(--px-surface-2)]"
            >
              <PixelIcon name="clipboard" size={10} />
              <span>{copiedPath ? '已复制目录路径' : '复制目录路径'}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
