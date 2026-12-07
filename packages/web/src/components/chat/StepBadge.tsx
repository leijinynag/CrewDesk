import type { ReactElement } from 'react';

import type { ToolDisplayItem } from '../../utils/formatStream';
import { PixelIcon, type PixelIconName } from '../ui/PixelIcon';

interface StepBadgeProps {
  item: ToolDisplayItem;
  expanded: boolean;
  onToggle: () => void;
}

function resolveToolIcon(item: ToolDisplayItem): PixelIconName {
  const tool =
    typeof item.callEvent.payload?.tool === 'string' ? item.callEvent.payload.tool.toLowerCase() : '';
  if (tool === 'bash' || tool === 'command_execution' || tool === 'run_command' || tool === 'shell') {
    return 'terminal';
  }
  if (tool === 'read' || tool === 'read_file' || tool === 'view_file' || tool === 'write' || tool === 'write_file') {
    return 'file';
  }
  if (tool === 'edit' || tool === 'edit_file') {
    return 'edit';
  }
  if (tool === 'grep' || tool === 'rg' || tool === 'glob' || tool === 'ls' || tool === 'list_dir') {
    return 'search';
  }
  return 'spark';
}

function cleanStatusLabel(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  return label.replace(/^[✅❌]\s*/, '').trim();
}

export function StepBadge({ item, expanded, onToggle }: StepBadgeProps): ReactElement {
  const canExpand = item.commandOrInput !== null || item.output !== null;
  const iconName = resolveToolIcon(item);
  const statusText = cleanStatusLabel(item.statusLabel);

  return (
    <div
      className={`rounded-[5px] border px-2.5 py-1.5 ${
        item.isError
          ? 'border-[var(--px-red)]/60 bg-[#FDE7E7]/70'
          : 'border-[var(--px-line)] bg-[var(--px-surface)]'
      }`}
    >
      <button
        type="button"
        onClick={canExpand ? onToggle : undefined}
        className={`flex w-full items-start justify-between gap-2 text-left ${
          canExpand ? 'cursor-pointer' : 'cursor-default'
        }`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <PixelIcon
            name={iconName}
            size={12}
            className={item.isError ? 'text-[var(--px-red)]' : 'text-[var(--px-muted)]'}
          />
          <span className="min-w-0 break-all font-mono text-xs font-semibold text-[var(--px-ink)]">
            {item.title}
          </span>
          {item.collapsedCount !== undefined && item.collapsedCount > 1 ? (
            <span className="px-chip px-chip--neutral">{item.collapsedCount} 项</span>
          ) : null}
        </span>

        <span className="flex shrink-0 items-center gap-1.5 text-[11px]">
          {statusText !== undefined ? (
            <span className={item.isError ? 'font-bold text-[var(--px-red)]' : 'font-semibold text-[var(--px-green)]'}>
              {statusText}
            </span>
          ) : null}
          {canExpand ? (
            <PixelIcon name={expanded ? 'chevronUp' : 'chevronDown'} size={11} className="text-[var(--px-muted)]" />
          ) : null}
        </span>
      </button>

      {expanded && canExpand ? (
        <div className="mt-2 space-y-2 border-t border-[var(--px-line)] pt-2">
          {item.commandOrInput !== null ? (
            <div>
              <div className="mb-1 text-[11px] font-bold text-[var(--px-muted)]">入参</div>
              <pre className="px-scroll max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--px-line)] bg-[var(--px-bg)] p-2 font-mono text-xs leading-relaxed text-[var(--px-ink)]">
                {item.commandOrInput}
              </pre>
            </div>
          ) : null}
          {item.output !== null ? (
            <div>
              <div className="mb-1 text-[11px] font-bold text-[var(--px-muted)]">输出</div>
              <pre className="px-scroll max-h-56 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--px-line)] bg-[#241C18] p-2 font-mono text-xs leading-relaxed text-[#F4EFE6]">
                {item.output}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
