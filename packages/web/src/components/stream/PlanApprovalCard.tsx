import { useEffect, useState, type ReactElement } from 'react';

import type { BossPlan, BossPlanSubtask, EngineProfile, Task } from '@crewdesk/shared';

import { useCrewStore } from '../../stores/useCrewStore';
import { chipClassForTone, ENGINE_STATUS_META, type ChipTone } from '../../utils/statusMeta';
import { MarkdownContent } from '../MarkdownContent';
import { PixelIcon } from '../ui/PixelIcon';

export function PlanApprovalCard({ task }: { task: Task }): ReactElement | null {
  const engines = useCrewStore((state) => state.engines);
  const plansByTask = useCrewStore((state) => state.plansByTask);
  const approvingPlan = useCrewStore((state) => state.approvingPlan);
  const approveTaskPlan = useCrewStore((state) => state.approveTaskPlan);
  const openPlansDrawer = useCrewStore((state) => state.openPlansDrawer);

  const [subtaskEngineOverrides, setSubtaskEngineOverrides] = useState<Record<string, string>>({});
  const [autoApprovePlan, setAutoApprovePlan] = useState(task.autoApprovePlan);
  const [feedback, setFeedback] = useState('');
  const [showFeedback, setShowFeedback] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setAutoApprovePlan(task.autoApprovePlan);
    setSubtaskEngineOverrides({});
    setFeedback('');
    setShowFeedback(false);
    setLocalError(null);
  }, [task.id, task.plan]);

  const plan: BossPlan | null = task.plan;
  if (task.status !== 'awaiting_approval' || plan === null) {
    return null;
  }

  const config = task.multiAgentConfig;
  const workerEngineIds = config?.workerEngineIds ?? [];

  const defaultEngineForSubtask = (subtask: BossPlanSubtask): string => {
    if (engines.some((engine) => engine.id === subtask.assignedRole)) return subtask.assignedRole;
    return workerEngineIds[0] ?? '';
  };

  const selectedEngineForSubtask = (subtask: BossPlanSubtask): string => {
    return subtaskEngineOverrides[subtask.id] ?? defaultEngineForSubtask(subtask);
  };

  const engineById = (id: string): EngineProfile | undefined => engines.find((engine) => engine.id === id);

  const approve = async (): Promise<void> => {
    setLocalError(null);
    if (engines.length === 0) {
      setLocalError('暂无可用引擎');
      return;
    }

    const subtaskAssignments: Record<string, { engineId: string }> = {};
    for (const subtask of plan.subtasks) {
      const engineId = selectedEngineForSubtask(subtask);
      if (engineId.length === 0) {
        setLocalError(`子任务 ${subtask.id} 未选择引擎`);
        return;
      }
      subtaskAssignments[subtask.id] = { engineId };
    }

    await approveTaskPlan({ action: 'approve', subtaskAssignments, autoApprovePlan });
  };

  const revise = async (): Promise<void> => {
    setLocalError(null);
    setShowFeedback(true);
    if (feedback.trim().length === 0) {
      setLocalError('请填写修改意见');
      return;
    }
    await approveTaskPlan({ action: 'revise', feedback: feedback.trim() });
  };

  const complexityMeta = COMPLEXITY_META[plan.complexity];
  const plans = plansByTask[task.id] ?? [];
  const activePlanDoc =
    plans.find((item) => item.id === task.activePlanId) ?? plans[0] ?? null;

  return (
    <div className="px-panel border-[var(--px-maroon)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--px-line)] pb-2">
        <div className="flex items-center gap-2">
          <PixelIcon name="clipboard" size={14} className="text-[var(--px-maroon)]" />
          <span className="text-xs font-extrabold text-[var(--px-maroon)]">执行方案</span>
          <span className={chipClassForTone(complexityMeta.tone)}>{complexityMeta.label}</span>
          {activePlanDoc !== null ? (
            <span className="font-mono text-[10px] text-[var(--px-muted)]">
              #{activePlanDoc.seq} · {activePlanDoc.markdownPath.split('/').slice(-2).join('/')}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={openPlansDrawer}
          className="px-btn py-0.5 text-[11px]"
        >
          <PixelIcon name="edit" size={11} />
          <span>查看/编辑完整 PLAN.md</span>
        </button>
      </div>

      <div className="mt-2.5 space-y-2.5">
        <section className="rounded-[5px] border border-[var(--px-line)] bg-[var(--px-bg)]/70 p-2.5">
          <MarkdownContent content={plan.goalSummary} compact />
        </section>

        {plan.architectureNotes.trim().length > 0 ? (
          <section className="rounded-[5px] border border-[var(--px-line)] bg-[var(--px-bg)]/50 p-2.5">
            <div className="mb-1 text-[11px] font-bold text-[var(--px-muted)]">架构</div>
            <MarkdownContent content={plan.architectureNotes} compact />
          </section>
        ) : null}

        <section className="space-y-1.5">
          <div className="text-[11px] font-bold text-[var(--px-muted)]">子任务</div>
          {plan.subtasks.map((subtask) => {
            const selectedEngineId = selectedEngineForSubtask(subtask);
            return (
              <div key={subtask.id} className="rounded-[5px] border border-[var(--px-line)] bg-white p-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold">
                      <span className="font-mono text-[var(--px-maroon)]">{subtask.id}</span>
                      <span className="ml-1.5">{subtask.title}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span className="px-chip px-chip--info">
                        @{subtask.repoAlias ?? 'primary'}
                      </span>
                      {subtask.dependsOn.length === 0 ? (
                        <span className="px-chip px-chip--success">并行</span>
                      ) : (
                        <span className="px-chip px-chip--neutral">依赖 {subtask.dependsOn.join(', ')}</span>
                      )}
                      {subtask.expectedFiles.map((file) => (
                        <span
                          key={file}
                          className="rounded border border-[var(--px-line)] bg-[var(--px-surface-2)] px-1.5 py-0.5 font-mono text-[11px]"
                        >
                          {file}
                        </span>
                      ))}
                    </div>
                  </div>

                  <select
                    value={selectedEngineId}
                    onChange={(event) =>
                      setSubtaskEngineOverrides((prev) => ({ ...prev, [subtask.id]: event.target.value }))
                    }
                    className="px-input py-1"
                  >
                    {engines.map((engine) => (
                      <option key={engine.id} value={engine.id}>
                        {engine.displayName} · {ENGINE_STATUS_META[engine.status].label}
                      </option>
                    ))}
                  </select>
                </div>

                {engineById(selectedEngineId) === undefined && selectedEngineId.length > 0 ? (
                  <div className="mt-1 text-[11px] font-bold text-[var(--px-red)]">
                    引擎 {selectedEngineId} 不可用
                  </div>
                ) : null}
              </div>
            );
          })}
        </section>

        {plan.acceptanceCriteria.length > 0 ? (
          <section className="rounded-[5px] border border-[var(--px-line)] bg-[var(--px-bg)]/50 p-2.5">
            <div className="mb-1 text-[11px] font-bold text-[var(--px-muted)]">验收</div>
            <ul className="list-disc space-y-0.5 pl-4 text-xs">
              {plan.acceptanceCriteria.map((criterion) => (
                <li key={criterion}>{criterion}</li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      <div className="mt-3 space-y-2 border-t border-[var(--px-line)] pt-2.5">
        <label className="flex items-center gap-2 text-xs font-semibold">
          <input
            type="checkbox"
            checked={autoApprovePlan}
            onChange={(event) => setAutoApprovePlan(event.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--px-maroon)]"
          />
          后续跳过方案审批
        </label>

        {localError !== null ? (
          <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-2.5 py-1.5 text-xs font-bold text-[#9B2222]">
            {localError}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void approve()}
            disabled={approvingPlan}
            className="px-btn px-btn--primary"
          >
            <PixelIcon name="check" size={12} />
            <span>{approvingPlan ? '提交中…' : '批准开工'}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowFeedback((prev) => !prev)}
            className="px-btn"
          >
            <PixelIcon name="edit" size={11} />
            <span>修改意见</span>
          </button>
        </div>

        {showFeedback ? (
          <div className="space-y-1.5">
            <textarea
              value={feedback}
              onChange={(event) => setFeedback(event.target.value)}
              rows={2}
              placeholder="需要 Boss 调整什么？"
              className="px-input w-full resize-none"
            />
            <button
              type="button"
              onClick={() => void revise()}
              disabled={approvingPlan}
              className="px-btn px-btn--gold"
            >
              重新规划
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const COMPLEXITY_META: Record<BossPlan['complexity'], { label: string; tone: ChipTone }> = {
  simple: { label: '简单', tone: 'success' },
  medium: { label: '中等', tone: 'warn' },
  complex: { label: '复杂', tone: 'danger' },
};
