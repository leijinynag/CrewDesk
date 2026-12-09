import { useEffect, useState, type ReactElement } from 'react';

import type { EngineProfile, MultiAgentConfig, Task, UpdateTaskConfigRequest } from '@crewdesk/shared';

import { useCrewStore } from '../../stores/useCrewStore';
import { ENGINE_STATUS_META } from '../../utils/statusMeta';
import { PixelAvatar } from '../PixelAvatar';
import { PixelIcon } from '../ui/PixelIcon';

export function TeamConfigModal(): ReactElement {
  const open = useCrewStore((state) => state.teamConfigModalOpen);
  const engines = useCrewStore((state) => state.engines);
  const tasks = useCrewStore((state) => state.tasks);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const savingConfig = useCrewStore((state) => state.savingConfig);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const updateTaskConfig = useCrewStore((state) => state.updateTaskConfig);
  const closeTeamConfigModal = useCrewStore((state) => state.closeTeamConfigModal);

  const task = tasks.find((item) => item.id === activeTaskId);

  const [bossEngineId, setBossEngineId] = useState('');
  const [bossModel, setBossModel] = useState('');
  const [workerEngineIds, setWorkerEngineIds] = useState<string[]>([]);
  const [reviewerEngineId, setReviewerEngineId] = useState('');
  const [reviewerModel, setReviewerModel] = useState('');
  const [maxReviewRounds, setMaxReviewRounds] = useState(2);
  const [fallbackChain, setFallbackChain] = useState<string[]>([]);
  const [autoApprovePlan, setAutoApprovePlan] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSubmitError(null);
    const config = task?.multiAgentConfig ?? buildFallbackConfig(task, engines);
    setBossEngineId(config.bossEngineId);
    setBossModel(config.bossModel ?? '');
    setWorkerEngineIds(config.workerEngineIds);
    setReviewerEngineId(config.reviewerEngineId);
    setReviewerModel(config.reviewerModel ?? '');
    setMaxReviewRounds(config.maxReviewRounds);
    setFallbackChain(config.fallbackChain ?? task?.fallbackChain ?? []);
    setAutoApprovePlan(task?.autoApprovePlan ?? false);
  }, [open, task?.id, task?.multiAgentConfig, task?.fallbackChain, task?.autoApprovePlan, engines]);

  if (!open || task === undefined) return <></>;

  const toggleWorker = (engineId: string): void => {
    setWorkerEngineIds((prev) =>
      prev.includes(engineId) ? prev.filter((id) => id !== engineId) : [...prev, engineId],
    );
  };

  const toggleFallback = (engineId: string): void => {
    setFallbackChain((prev) =>
      prev.includes(engineId) ? prev.filter((id) => id !== engineId) : [...prev, engineId],
    );
  };

  const submit = async (): Promise<void> => {
    setSubmitError(null);

    if (bossEngineId.length === 0) {
      setSubmitError('请选择 Boss 引擎');
      return;
    }
    if (workerEngineIds.length === 0) {
      setSubmitError('至少选择一个 Worker 引擎');
      return;
    }
    if (reviewerEngineId.length === 0) {
      setSubmitError('请选择 Reviewer 引擎');
      return;
    }

    const req: UpdateTaskConfigRequest = {
      multiAgentConfig: {
        bossEngineId,
        bossModel: bossModel.trim().length > 0 ? bossModel.trim() : null,
        workerEngineIds,
        reviewerEngineId,
        reviewerModel: reviewerModel.trim().length > 0 ? reviewerModel.trim() : null,
        maxReviewRounds,
        fallbackChain,
      },
      fallbackChain,
      autoApprovePlan,
    };

    const ok = await updateTaskConfig(req);
    if (ok) {
      closeTeamConfigModal();
    } else {
      setSubmitError(useCrewStore.getState().errorBanner ?? '保存失败');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
      <div className="px-panel px-scroll max-h-[90vh] w-full max-w-xl overflow-y-auto">
        <div className="flex items-center justify-between border-b-2 border-[var(--px-border)] bg-[var(--px-gold)] px-4 py-2.5">
          <span className="flex items-center gap-1.5 text-sm font-extrabold text-[var(--px-ink)]">
            <PixelIcon name="gear" size={14} />
            编队配置
          </span>
          <button
            type="button"
            onClick={closeTeamConfigModal}
            className="px-btn px-btn--icon bg-[var(--px-surface)]"
            aria-label="关闭"
          >
            <PixelIcon name="close" size={11} />
          </button>
        </div>

        <div className="space-y-4 p-4 text-xs">
          <div>
            <span className="mb-1.5 block font-bold">Boss</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <select
                value={bossEngineId}
                onChange={(event) => setBossEngineId(event.target.value)}
                className="px-input"
              >
                {engines.map((engine) => (
                  <option key={engine.id} value={engine.id}>
                    {engine.displayName} · {ENGINE_STATUS_META[engine.status].label}
                  </option>
                ))}
              </select>
              <input
                value={bossModel}
                list="team-boss-model-options"
                onChange={(event) => setBossModel(event.target.value)}
                placeholder="模型（默认）"
                className="px-input font-mono"
              />
              <datalist id="team-boss-model-options">
                {(engines.find((e) => e.id === bossEngineId)?.models ?? []).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </datalist>
            </div>
          </div>

          <div>
            <span className="mb-1.5 block font-bold">Worker 池</span>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {engines.map((engine) => {
                const checked = workerEngineIds.includes(engine.id);
                const meta = ENGINE_STATUS_META[engine.status];
                return (
                  <button
                    key={engine.id}
                    type="button"
                    onClick={() => toggleWorker(engine.id)}
                    className={`flex items-center gap-2 rounded-[5px] border-2 p-2 text-left transition ${
                      checked
                        ? 'border-[var(--px-maroon)] bg-[var(--px-bg)]'
                        : 'border-[var(--px-line)] bg-white hover:border-[var(--px-border)]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      readOnly
                      className="h-3.5 w-3.5 shrink-0 accent-[var(--px-maroon)]"
                    />
                    <PixelAvatar adapter={engine.adapterType} status="idle" size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-bold">{engine.displayName}</span>
                      <span className="block truncate font-mono text-[11px] text-[var(--px-muted)]">
                        {meta.label}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <span className="mb-1.5 block font-bold">Reviewer</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <select
                value={reviewerEngineId}
                onChange={(event) => setReviewerEngineId(event.target.value)}
                className="px-input"
              >
                {engines.map((engine) => (
                  <option key={engine.id} value={engine.id}>
                    {engine.displayName} · {ENGINE_STATUS_META[engine.status].label}
                  </option>
                ))}
              </select>
              <input
                value={reviewerModel}
                list="team-reviewer-model-options"
                onChange={(event) => setReviewerModel(event.target.value)}
                placeholder="模型（默认）"
                className="px-input font-mono"
              />
              <datalist id="team-reviewer-model-options">
                {(engines.find((e) => e.id === reviewerEngineId)?.models ?? []).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </datalist>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 font-bold">
              <span>返工上限</span>
              <select
                value={maxReviewRounds}
                onChange={(event) => setMaxReviewRounds(Number(event.target.value))}
                className="px-input py-1"
              >
                {[1, 2, 3, 4, 5].map((round) => (
                  <option key={round} value={round}>
                    {round} 轮
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 font-semibold">
              <input
                type="checkbox"
                checked={autoApprovePlan}
                onChange={(event) => setAutoApprovePlan(event.target.checked)}
                className="h-4 w-4 accent-[var(--px-maroon)]"
              />
              跳过方案审批
            </label>
          </div>

          {/* 自动备选链：点击按序追加或移除，限流时无人值守依次接管 */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-bold">自动备选链（限流自动切换，按点击顺序）</span>
              {fallbackChain.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setFallbackChain([])}
                  className="text-[11px] font-semibold text-[var(--px-muted)] underline"
                >
                  清空
                </button>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {engines.map((engine) => {
                const order = fallbackChain.indexOf(engine.id);
                const selected = order >= 0;
                return (
                  <button
                    key={engine.id}
                    type="button"
                    onClick={() => toggleFallback(engine.id)}
                    className={`px-btn py-1 text-[11px] ${
                      selected
                        ? 'border-[var(--px-maroon)] bg-[#FFF8E6] text-[var(--px-maroon)]'
                        : 'bg-[var(--px-surface)] text-[var(--px-muted)]'
                    }`}
                  >
                    {selected ? `#${order + 1} ` : '+ '}
                    {engine.displayName}
                  </button>
                );
              })}
            </div>
          </div>

          {submitError !== null || errorBanner !== null ? (
            <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-2.5 py-2 font-bold text-[#9B2222]">
              {submitError ?? errorBanner}
            </div>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 border-t-2 border-[var(--px-line)] bg-[var(--px-surface-2)] px-4 py-2.5">
          <button type="button" onClick={closeTeamConfigModal} className="px-btn">
            取消
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={savingConfig}
            className="px-btn px-btn--primary px-4"
          >
            {savingConfig ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}

function buildFallbackConfig(task: Task | undefined, engines: EngineProfile[]): MultiAgentConfig {
  const firstAvailable = engines.find((engine) => engine.status === 'available') ?? engines[0];
  const defaultId = task?.defaultEngineId ?? firstAvailable?.id ?? '';

  return {
    bossEngineId: defaultId,
    bossModel: null,
    workerEngineIds: defaultId.length > 0 ? [defaultId] : [],
    reviewerEngineId: defaultId,
    reviewerModel: null,
    maxReviewRounds: 2,
  };
}
