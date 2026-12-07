import { useState, type ReactElement } from 'react';

import type { EngineProfile, Task, TaskStatus } from '@crewdesk/shared';

import type { SendMessageOptions } from '../../stores/useCrewStore';
import { PixelAvatar } from '../PixelAvatar';
import { PixelIcon } from '../ui/PixelIcon';

interface ComposerProps {
  task: Task;
  engines: EngineProfile[];
  hasHistory: boolean;
  sending: boolean;
  onSend: (content: string, options?: SendMessageOptions) => void;
  onSelectInitialEngine?: (engineId: string) => void;
  onSelectModel?: (model: string | null) => void;
  onOpenTeamConfig?: () => void;
}

const ACTIVE_STATUSES: TaskStatus[] = ['planning', 'running', 'merging', 'reviewing'];

export function Composer({
  task,
  engines,
  hasHistory,
  sending,
  onSend,
  onSelectInitialEngine,
  onSelectModel,
  onOpenTeamConfig,
}: ComposerProps): ReactElement {
  const [draft, setDraft] = useState('');
  const [forceOrchestrate, setForceOrchestrate] = useState(false);

  const isMulti = task.orchestrationMode === 'multi';
  const running = ACTIVE_STATUSES.includes(task.status);

  // 单人模式作用于任务默认引擎；团队模式由 Boss 接管首轮直答与规划
  const activeEngineId = isMulti
    ? (task.multiAgentConfig?.bossEngineId ?? task.defaultEngineId)
    : task.defaultEngineId;
  const activeEngine = engines.find((e) => e.id === activeEngineId);

  const rawModel = isMulti ? (task.multiAgentConfig?.bossModel ?? null) : task.defaultModel;
  const currentModel = rawModel === 'default' || rawModel === null ? '' : rawModel;
  const discoveredModels = activeEngine?.models ?? [];
  const hasCustomSelectedModel =
    currentModel.length > 0 && !discoveredModels.some((item) => item.id === currentModel);

  const submit = (): void => {
    const content = draft.trim();
    if (content.length === 0 || running || sending) return;
    onSend(content, {
      ...(currentModel.length > 0 ? { model: currentModel } : {}),
      ...(isMulti ? { forceOrchestrate } : {}),
    });
    setDraft('');
    if (isMulti && forceOrchestrate) {
      setForceOrchestrate(false);
    }
  };

  return (
    <div className="shrink-0 border-t-2 border-[var(--px-line)] bg-[var(--px-surface-2)]/55 px-3 py-2.5">
      <div className="overflow-hidden rounded-[8px] border-2 border-[var(--px-border)] bg-[var(--px-surface)] shadow-[2px_2px_0px_var(--px-border)] transition-shadow focus-within:ring-2 focus-within:ring-[var(--px-gold)]">
        {/* 上层：宽敞无边框输入区 */}
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
          disabled={running || sending}
          rows={2}
          placeholder={
            running || sending
              ? '正在执行中…'
              : isMulti && forceOrchestrate
                ? '已开启强化协作：本轮必走完整多 Agent 编排…'
                : '输入需求或问题…'
          }
          className="px-scroll min-h-[54px] max-h-[160px] w-full resize-none bg-transparent px-3 pt-2.5 pb-1.5 text-xs leading-relaxed text-[var(--px-ink)] placeholder:text-[var(--px-muted)] focus:outline-none disabled:opacity-60"
        />

        {/* 下层：Agent / 模型 / 模式增强工具条 + 发送 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--px-line)] bg-[var(--px-bg)]/75 px-2.5 py-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {/* Agent 徽章 / 首发选择器 */}
            {!isMulti ? (
              hasHistory ? (
                <div
                  title={`${activeEngine?.displayName ?? activeEngineId}（已有历史，更换引擎请从顶部栏操作）`}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-[var(--px-line)] bg-[var(--px-surface)] px-2 text-[11px] font-bold text-[var(--px-ink)]"
                >
                  <PixelAvatar adapter={activeEngine?.adapterType ?? 'custom'} status="idle" size={16} />
                  <span>{activeEngine?.displayName ?? activeEngineId}</span>
                </div>
              ) : (
                <label className="inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-[var(--px-border)]/70 bg-[var(--px-surface)] px-2 text-[11px] font-bold text-[var(--px-ink)] focus-within:ring-1 focus-within:ring-[var(--px-gold)]">
                  <PixelAvatar adapter={activeEngine?.adapterType ?? 'custom'} status="idle" size={16} />
                  <select
                    value={task.defaultEngineId}
                    onChange={(event) => onSelectInitialEngine?.(event.target.value)}
                    aria-label="选择首发引擎"
                    className="bg-transparent text-[11px] font-bold text-[var(--px-ink)] focus:outline-none"
                  >
                    {engines.map((engine) => (
                      <option key={engine.id} value={engine.id}>
                        {engine.displayName}
                      </option>
                    ))}
                  </select>
                </label>
              )
            ) : (
              <button
                type="button"
                onClick={onOpenTeamConfig}
                title="Boss 引擎（点击调整团队编队）"
                className="inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-[var(--px-line)] bg-[var(--px-surface)] px-2 text-[11px] font-bold text-[var(--px-ink)] transition hover:border-[var(--px-border)]"
              >
                <PixelAvatar adapter={activeEngine?.adapterType ?? 'custom'} status="idle" size={16} />
                <span className="text-[var(--px-maroon)]">Boss</span>
                <span>{activeEngine?.displayName ?? activeEngineId}</span>
              </button>
            )}

            {/* 通用模型选择器（识别本机 CLI 可用模型，单人/团队均可用） */}
            <label
              title={`切换 ${activeEngine?.displayName ?? activeEngineId} 模型`}
              className="inline-flex h-7 max-w-[230px] items-center gap-1 rounded-[5px] border border-[var(--px-border)]/45 bg-[var(--px-surface)] px-2 text-[11px] font-semibold text-[var(--px-ink)] transition hover:border-[var(--px-border)] focus-within:ring-1 focus-within:ring-[var(--px-gold)]"
            >
              <span className="shrink-0 text-[10px] font-bold text-[var(--px-muted)]">模型</span>
              <select
                value={currentModel}
                onChange={(event) => {
                  const val = event.target.value;
                  onSelectModel?.(val.length > 0 ? val : null);
                }}
                disabled={running || sending}
                aria-label="选择模型"
                className="min-w-0 max-w-[175px] truncate bg-transparent font-mono text-[11px] font-semibold text-[var(--px-ink)] focus:outline-none"
              >
                <option value="">默认</option>
                {hasCustomSelectedModel ? <option value={currentModel}>{currentModel}</option> : null}
                {discoveredModels.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>

            {/* 团队模式强化按钮 */}
            {isMulti ? (
              <button
                type="button"
                aria-pressed={forceOrchestrate}
                onClick={() => setForceOrchestrate((prev) => !prev)}
                disabled={running || sending}
                title="开启后强制 Boss 拆分子任务并走完审批、Worker 与 Reviewer"
                className={`inline-flex h-7 items-center gap-1 rounded-[5px] border px-2 text-[11px] font-bold transition ${
                  forceOrchestrate
                    ? 'border-[var(--px-border)] bg-[var(--px-gold)] text-[var(--px-ink)] shadow-[1px_1px_0px_var(--px-border)]'
                    : 'border-[var(--px-line)] bg-[var(--px-surface)] text-[var(--px-muted)] hover:border-[var(--px-border)] hover:text-[var(--px-ink)]'
                }`}
              >
                <PixelIcon name="spark" size={11} />
                <span>强化协作</span>
              </button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="hidden font-mono text-[10px] text-[var(--px-muted)] sm:inline">⌘↵</span>
            <button
              type="button"
              onClick={submit}
              disabled={running || sending || draft.trim().length === 0}
              className="px-btn px-btn--primary h-7 px-3"
              title="发送 (⌘↵)"
            >
              <PixelIcon name="send" size={12} />
              <span>{sending ? '发送中' : '发送'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
