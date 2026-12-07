import { useState, type ReactElement } from 'react';

import { BossPlanSchema, type EngineProfile, type NormalizedEvent, type TaskNode } from '@crewdesk/shared';

import { buildToolDisplayItems, mergeThinkingEvents } from '../../utils/formatStream';
import { ROLE_LABEL } from '../../utils/statusMeta';
import { MarkdownContent } from '../MarkdownContent';
import { PixelAvatar } from '../PixelAvatar';
import { PixelIcon } from '../ui/PixelIcon';
import { StepBadge } from './StepBadge';

interface NodeTranscriptProps {
  nodeId: string;
  node: TaskNode | undefined;
  engine: EngineProfile | undefined;
  events: NormalizedEvent[];
  /** 独立窗口模式下不重复渲染顶部头像卡片头（窗口标题栏已展示）。 */
  headless?: boolean;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function textFromDelta(event: NormalizedEvent): string {
  return asString(event.payload?.delta) ?? event.summary;
}

function finalTextFromCompleted(event: NormalizedEvent | undefined): string | undefined {
  if (event === undefined) return undefined;
  return asString(event.payload?.finalText) ?? event.summary;
}

/**
 * 单个 Agent 节点的完整事件渲染（异常提示 + Markdown 回复 + 可折叠思考 + 可展开工具卡）。
 * 单 Agent 主频道与多 Agent 独立窗口共用，保证视觉与解析行为完全一致。
 */
export function NodeTranscript({
  nodeId,
  node,
  engine,
  events,
  headless = false,
}: NodeTranscriptProps): ReactElement {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [rawJsonOpen, setRawJsonOpen] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  const deltas = events
    .filter((event) => event.type === 'node.text_delta')
    .map(textFromDelta)
    .join('');
  const completedEvent = events.find((event) => event.type === 'node.completed');
  const rawReplyText = deltas.length > 0 ? deltas : finalTextFromCompleted(completedEvent);
  const parsedBossPlan =
    node?.role === 'boss' && completedEvent?.payload?.directReply !== true
      ? BossPlanSchema.safeParse(completedEvent?.payload?.plan)
      : null;
  const replyText = rawReplyText;

  const thinkingEvents = events.filter((event) => event.type === 'node.thinking');
  const thinkingText = mergeThinkingEvents(thinkingEvents);
  const stepEvents = events.filter(
    (event) => event.type === 'node.step' || event.type === 'node.tool_call' || event.type === 'node.tool_result',
  );
  const toolItems = buildToolDisplayItems(stepEvents);

  const quotaEvent = events.find((event) => event.type === 'node.quota_exceeded');
  const failedEvent = events.find((event) => event.type === 'node.failed');
  const stoppedEvent = events.find((event) => event.type === 'node.stopped');

  const isQuota = node?.status === 'paused_quota' || quotaEvent !== undefined;
  const isFailed = node?.status === 'failed' || failedEvent !== undefined;
  const isStopped = node?.status === 'stopped' || stoppedEvent !== undefined;
  const failedDetail = asString(failedEvent?.payload?.errorMessage) ?? failedEvent?.summary ?? '执行失败';

  const body = (
    <div className="space-y-2">
      {isQuota ? (
        <div className="flex items-start gap-2 rounded-[5px] border-2 border-[var(--px-amber)] bg-[#FEF0D5] px-2.5 py-2 text-xs font-bold text-[#9A4E04]">
          <PixelIcon name="alert" size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap">
            {quotaEvent?.summary ?? '引擎触发限流，请稍后重试或切换引擎'}
          </span>
        </div>
      ) : null}

      {isFailed ? (
        <div className="flex items-start gap-2 rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-2.5 py-2 text-xs font-bold text-[#9B2222]">
          <PixelIcon name="alert" size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap">{failedDetail}</span>
        </div>
      ) : null}

      {isStopped ? (
        <div className="flex items-center gap-1.5 rounded-[5px] border border-[var(--px-line)] bg-[var(--px-surface-2)] px-2.5 py-1.5 text-xs font-semibold text-[var(--px-muted)]">
          <PixelIcon name="stop" size={11} />
          <span>{stoppedEvent?.summary ?? '已停止'}</span>
        </div>
      ) : null}

      {thinkingText.length > 0 ? (
        <div className="rounded-[5px] border border-[var(--px-line)] bg-[var(--px-bg)]/85 px-2.5 py-1.5">
          <button
            type="button"
            onClick={() => setThinkingOpen((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 text-left text-xs font-bold text-[var(--px-muted)] hover:text-[var(--px-ink)]"
          >
            <span className="flex items-center gap-1.5">
              <PixelIcon name="think" size={12} />
              <span>思考（{thinkingText.length} 字）</span>
            </span>
            <PixelIcon name={thinkingOpen ? 'chevronUp' : 'chevronDown'} size={11} />
          </button>
          {thinkingOpen ? (
            <div className="mt-2 border-t border-[var(--px-line)] pt-2">
              <MarkdownContent content={thinkingText} compact />
            </div>
          ) : null}
        </div>
      ) : null}

      {toolItems.length > 0 ? (
        <div className="space-y-1.5">
          {toolItems.map((item) => (
            <StepBadge
              key={item.key}
              item={item}
              expanded={expandedSteps[item.key] === true}
              onToggle={() =>
                setExpandedSteps((prev) => ({
                  ...prev,
                  [item.key]: !prev[item.key],
                }))
              }
            />
          ))}
        </div>
      ) : null}

      {parsedBossPlan !== null && parsedBossPlan.success ? (
        <div className="space-y-2 rounded-[5px] border border-[var(--px-line)] bg-white p-3">
          <div className="text-xs font-extrabold text-[var(--px-maroon)]">
            {parsedBossPlan.data.goalSummary}
          </div>
          {parsedBossPlan.data.subtasks.length > 0 ? (
            <ul className="space-y-1 text-xs">
              {parsedBossPlan.data.subtasks.map((st) => (
                <li
                  key={st.id}
                  className="flex flex-wrap items-center gap-1.5 rounded border border-[var(--px-line)] bg-[var(--px-bg)]/60 px-2 py-1"
                >
                  <span className="font-mono font-bold text-[var(--px-maroon)]">{st.id}</span>
                  <span className="font-semibold">{st.title}</span>
                  <span className="px-chip px-chip--neutral">{st.assignedRole}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {replyText ? (
            <div className="border-t border-[var(--px-line)] pt-1.5">
              <button
                type="button"
                onClick={() => setRawJsonOpen((prev) => !prev)}
                className="flex items-center gap-1 text-[11px] font-bold text-[var(--px-muted)] hover:text-[var(--px-ink)]"
              >
                <PixelIcon name={rawJsonOpen ? 'chevronUp' : 'chevronDown'} size={10} />
                <span>原始 JSON</span>
              </button>
              {rawJsonOpen ? (
                <pre className="px-scroll mt-1.5 max-h-52 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--px-line)] bg-[#241C18] p-2 font-mono text-[11px] text-[#F4EFE6]">
                  {replyText}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : replyText ? (
        <div className="rounded-[5px] border border-[var(--px-line)] bg-white px-3 py-2.5">
          <MarkdownContent content={replyText} />
        </div>
      ) : null}

      {!replyText && thinkingText.length === 0 && toolItems.length === 0 && !isFailed && !isQuota && !isStopped ? (
        <div className="text-xs text-[var(--px-muted)]">
          {node?.status === 'working' ? '处理中…' : '暂无输出'}
        </div>
      ) : null}
    </div>
  );

  if (headless) {
    return body;
  }

  const engineId = node?.engineId ?? events[0]?.agentId ?? nodeId;
  const avatarStatus =
    node?.status === 'paused_quota'
      ? 'paused_quota'
      : node?.status === 'done'
        ? 'done'
        : node?.status === 'failed'
          ? 'failed'
          : node?.status === 'working'
            ? 'working'
            : 'idle';

  return (
    <div className="px-card p-3">
      <div className="mb-2 flex items-center gap-2">
        <PixelAvatar adapter={engine?.adapterType ?? 'custom'} status={avatarStatus} size={26} />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-xs font-extrabold">{engine?.displayName ?? engineId}</span>
          {node !== undefined && node.role !== 'single' ? (
            <span className="px-chip px-chip--neutral">{ROLE_LABEL[node.role]}</span>
          ) : null}
        </div>
      </div>
      {body}
    </div>
  );
}
