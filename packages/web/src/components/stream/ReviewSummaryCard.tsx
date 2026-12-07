import type { ReactElement } from 'react';

import type { ReviewIssue, Task } from '@crewdesk/shared';

import { chipClassForTone, type ChipTone } from '../../utils/statusMeta';
import { MarkdownContent } from '../MarkdownContent';
import { PixelIcon } from '../ui/PixelIcon';

export function ReviewSummaryCard({ task }: { task: Task }): ReactElement | null {
  const reviewResult = task.reviewResult;
  if (reviewResult === null) return null;

  const passed = reviewResult.verdict === 'PASS';

  return (
    <div
      className={`px-panel p-3 ${passed ? 'border-[var(--px-green)]' : 'border-[var(--px-amber)]'}`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--px-line)] pb-2">
        <span
          className={`flex items-center gap-1.5 text-xs font-extrabold ${
            passed ? 'text-[var(--px-green)]' : 'text-[var(--px-amber)]'
          }`}
        >
          <PixelIcon name={passed ? 'check' : 'bug'} size={13} />
          <span>{passed ? '审阅通过' : '需要修改'}</span>
        </span>
        <span className="px-chip px-chip--neutral font-mono">{reviewResult.score} / 10</span>
      </div>

      <div className="mt-2.5 rounded-[5px] border border-[var(--px-line)] bg-[var(--px-bg)]/70 p-2.5">
        <MarkdownContent content={reviewResult.summary} compact />
      </div>

      {reviewResult.issues.length > 0 ? (
        <div className="mt-2.5 space-y-1.5">
          {reviewResult.issues.map((issue, index) => (
            <IssueRow key={`${issue.path}-${index}`} issue={issue} />
          ))}
        </div>
      ) : null}

      {task.status === 'awaiting_human' ? (
        <div className="mt-2.5 flex items-center gap-1.5 rounded-[5px] border-2 border-[var(--px-amber)] bg-[#FEF0D5] px-2.5 py-2 text-xs font-bold text-[#9A4E04]">
          <PixelIcon name="alert" size={13} />
          <span>已达返工上限，需人工处理</span>
        </div>
      ) : null}
    </div>
  );
}

const SEVERITY_TONE: Record<ReviewIssue['severity'], ChipTone> = {
  error: 'danger',
  warning: 'warn',
  info: 'neutral',
};

function IssueRow({ issue }: { issue: ReviewIssue }): ReactElement {
  return (
    <div className="rounded-[5px] border border-[var(--px-line)] bg-white p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={chipClassForTone(SEVERITY_TONE[issue.severity])}>{issue.severity}</span>
        <span className="min-w-0 flex-1 break-all font-mono text-xs font-semibold">{issue.path}</span>
      </div>
      <div className="mt-1 text-xs leading-relaxed text-[var(--px-ink)]">{issue.message}</div>
    </div>
  );
}
