import { useEffect, useState, type ReactElement } from 'react';

import { useCrewStore } from '../../stores/useCrewStore';
import { ENGINE_STATUS_META } from '../../utils/statusMeta';
import { PixelIcon } from '../ui/PixelIcon';

/**
 * 跨模式 / 跨引擎切换确认弹窗（有意图的轻度摩擦）。
 *
 * 为什么不直接一键无缝切换：
 * - 不同引擎、单/多模式之间的原生 CLI session 并不互通，强行切换只能注入增量摘要，会损失部分精细上下文；
 * - 已有对话历史后增加这一步确认并优先引导「新建任务」，能显著减少用户随手切换导致的上下文割裂。
 */
export function ContextSwitchModal(): ReactElement | null {
  const prompt = useCrewStore((state) => state.contextSwitchModal);
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const closeContextSwitchModal = useCrewStore((state) => state.closeContextSwitchModal);
  const confirmContextSwitch = useCrewStore((state) => state.confirmContextSwitch);
  const openNewTaskModal = useCrewStore((state) => state.openNewTaskModal);

  const task = tasks.find((t) => t.id === activeTaskId);
  const [selectedEngineId, setSelectedEngineId] = useState('');

  useEffect(() => {
    if (prompt?.kind === 'engine') {
      const fallback =
        engines.find((e) => e.id !== task?.defaultEngineId && e.status === 'available')?.id ??
        prompt.targetEngineId;
      setSelectedEngineId(fallback);
    }
  }, [prompt, engines, task?.defaultEngineId]);

  if (prompt === null || task === undefined) return null;

  const isMode = prompt.kind === 'mode';
  const engineUnchanged = !isMode && (selectedEngineId.length === 0 || selectedEngineId === task.defaultEngineId);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
      <div className="px-panel w-full max-w-md overflow-hidden">
        <div className="flex items-center justify-between border-b-2 border-[var(--px-border)] bg-[var(--px-gold)] px-4 py-2.5">
          <span className="flex items-center gap-1.5 text-sm font-extrabold text-[var(--px-ink)]">
            <PixelIcon name="alert" size={14} />
            <span>
              {isMode
                ? `切换到${prompt.targetMode === 'multi' ? '团队模式' : '单人模式'}`
                : '更换默认引擎'}
            </span>
          </span>
          <button
            type="button"
            onClick={closeContextSwitchModal}
            aria-label="关闭"
            className="px-btn px-btn--icon bg-[var(--px-surface)]"
          >
            <PixelIcon name="close" size={11} />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs leading-relaxed text-[var(--px-ink)]">
          <p className="text-[var(--px-muted)]">
            {isMode
              ? '当前任务已有对话记录。跨模式切换不会共享底层原生会话，仅带入工作区改动与近期行为摘要。'
              : '更换引擎后将断开当前引擎的原生会话记忆，仅自动带入工作区改动与近期摘要；建议仅在限流或卡住时切换。'}
          </p>

          {!isMode ? (
            <label className="block">
              <span className="mb-1 block font-bold">目标引擎</span>
              <select
                value={selectedEngineId}
                onChange={(e) => setSelectedEngineId(e.target.value)}
                className="px-input w-full"
              >
                {engines.map((engine) => (
                  <option key={engine.id} value={engine.id}>
                    {engine.displayName} · {ENGINE_STATUS_META[engine.status].label}
                    {engine.id === task.defaultEngineId ? '（当前）' : ''}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>

        <div className="flex flex-wrap justify-end gap-2 border-t-2 border-[var(--px-line)] bg-[var(--px-surface-2)] px-4 py-2.5">
          <button type="button" onClick={closeContextSwitchModal} className="px-btn">
            取消
          </button>
          <button
            type="button"
            onClick={() => {
              closeContextSwitchModal();
              openNewTaskModal();
            }}
            className="px-btn px-btn--gold"
          >
            <PixelIcon name="plus" size={11} />
            <span>新建任务（推荐）</span>
          </button>
          <button
            type="button"
            disabled={engineUnchanged}
            onClick={() => void confirmContextSwitch(isMode ? undefined : selectedEngineId)}
            className="px-btn px-btn--primary"
          >
            {isMode ? '仍然切换' : '确认更换'}
          </button>
        </div>
      </div>
    </div>
  );
}
