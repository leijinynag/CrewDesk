import { useEffect, useState, type ReactElement } from 'react';

import type { TaskPlan, TaskPlanStatus } from '@crewdesk/shared';

import { useCrewStore } from '../../stores/useCrewStore';
import { chipClassForTone, type ChipTone } from '../../utils/statusMeta';
import { MarkdownContent } from '../MarkdownContent';
import { PixelIcon } from '../ui/PixelIcon';

const PLAN_STATUS_META: Record<TaskPlanStatus, { label: string; tone: ChipTone }> = {
  draft: { label: '草稿', tone: 'neutral' },
  approved: { label: '已批准', tone: 'info' },
  executing: { label: '执行中', tone: 'warn' },
  completed: { label: '已完成', tone: 'success' },
  superseded: { label: '已替代', tone: 'neutral' },
};

/**
 * 会话级版本化 PLAN.md 抽屉：
 * - 支持查看本会话下全部 Plan 版本（#1, #2...）、主方案标识与所属状态；
 * - 支持 Markdown 渲染预览与源码实时编辑保存，以及手动起草新版本。
 */
export function PlansDrawer(): ReactElement {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const plansDrawerOpen = useCrewStore((state) => state.plansDrawerOpen);
  const savingPlan = useCrewStore((state) => state.savingPlan);
  const dispatchingPlan = useCrewStore((state) => state.dispatchingPlan);
  const postingBoardMessage = useCrewStore((state) => state.postingBoardMessage);
  const tasks = useCrewStore((state) => state.tasks);
  const plansByTask = useCrewStore((state) => state.plansByTask);
  const closePlansDrawer = useCrewStore((state) => state.closePlansDrawer);
  const createTaskPlan = useCrewStore((state) => state.createTaskPlan);
  const updateTaskPlan = useCrewStore((state) => state.updateTaskPlan);
  const requestPlanReviewInChat = useCrewStore((state) => state.requestPlanReviewInChat);
  const dispatchPlanToWorkflow = useCrewStore((state) => state.dispatchPlanToWorkflow);

  const task = tasks.find((t) => t.id === activeTaskId);
  const plans: TaskPlan[] = activeTaskId === null ? [] : (plansByTask[activeTaskId] ?? []);

  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftMarkdown, setDraftMarkdown] = useState('');
  const [savedTip, setSavedTip] = useState<string | null>(null);

  const selectedPlan =
    plans.find((p) => p.id === selectedPlanId) ??
    plans.find((p) => p.id === task?.activePlanId) ??
    plans[0] ??
    null;

  useEffect(() => {
    if (!plansDrawerOpen) {
      setCreating(false);
      setEditMode(false);
      setSavedTip(null);
      return;
    }
    if (selectedPlan !== null && !creating) {
      setDraftTitle(selectedPlan.title);
      setDraftMarkdown(selectedPlan.markdownContent);
    }
  }, [plansDrawerOpen, selectedPlan?.id, creating]);

  if (!plansDrawerOpen || task === undefined) {
    return <></>;
  }

  const startCreate = (): void => {
    setCreating(true);
    setEditMode(true);
    setSavedTip(null);
    setDraftTitle(`方案 v${plans.length + 1}`);
    setDraftMarkdown(
      [
        `# ${task.title} - 实施计划 v${plans.length + 1}`,
        '',
        '## 目标与范围',
        '- 请描述本轮改造范围与边界。',
        '',
        '## 切片规划',
        '### slice-1',
        '- 负责人 / 仓库: primary',
        '- 验证命令: pnpm test',
      ].join('\n'),
    );
  };

  const handleSave = async (): Promise<void> => {
    setSavedTip(null);
    const title = draftTitle.trim() || '未命名实施计划';
    if (creating) {
      const created = await createTaskPlan(task.id, {
        title,
        markdownContent: draftMarkdown,
        setActive: true,
      });
      if (created !== null) {
        setCreating(false);
        setEditMode(false);
        setSelectedPlanId(created.id);
        setSavedTip('已保存并设为当前主方案');
      }
      return;
    }
    if (selectedPlan === null) return;
    const updated = await updateTaskPlan(task.id, selectedPlan.id, {
      title,
      markdownContent: draftMarkdown,
    });
    if (updated !== null) {
      setEditMode(false);
      setSavedTip('已写回 PLAN.md');
    }
  };

  const handleSetActive = async (planId: string): Promise<void> => {
    setSavedTip(null);
    const updated = await updateTaskPlan(task.id, planId, { setActive: true });
    if (updated !== null) {
      setSelectedPlanId(updated.id);
      setSavedTip('已切换为主方案');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45"
      onClick={(e) => {
        if (e.target === e.currentTarget) closePlansDrawer();
      }}
    >
      <aside className="flex h-full w-full max-w-5xl flex-col border-l-2 border-[var(--px-border)] bg-[var(--px-surface)] shadow-2xl">
        {/* 顶栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-maroon)] px-4 py-2.5 text-[var(--px-surface)]">
          <div className="flex min-w-0 items-center gap-2">
            <PixelIcon name="clipboard" size={14} />
            <span className="truncate text-sm font-extrabold">
              PLAN.md 文档库 · {task.title}
            </span>
            <span className="rounded bg-black/25 px-1.5 py-0.5 font-mono text-[11px]">
              {plans.length} 份
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={startCreate}
              className="px-btn px-btn--gold py-1"
            >
              <PixelIcon name="plus" size={11} />
              <span>新建 Plan</span>
            </button>
            <button
              type="button"
              onClick={closePlansDrawer}
              aria-label="关闭 Plans 抽屉"
              className="px-btn py-1"
            >
              <PixelIcon name="close" size={12} />
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* 左侧版本列表 */}
          <div className="px-scroll flex max-h-48 shrink-0 flex-col gap-1.5 overflow-y-auto border-b-2 border-[var(--px-border)] bg-[var(--px-surface-2)] p-2.5 md:max-h-none md:w-64 md:border-b-0 md:border-r-2">
            {plans.length === 0 ? (
              <div className="rounded-[5px] border border-dashed border-[var(--px-line)] p-3 text-xs text-[var(--px-muted)]">
                暂无版本化 PLAN.md
              </div>
            ) : (
              plans.map((plan) => {
                const isSelected = !creating && selectedPlan?.id === plan.id;
                const isActive = task.activePlanId === plan.id;
                const statusMeta = PLAN_STATUS_META[plan.status];
                return (
                  <button
                    key={plan.id}
                    type="button"
                    onClick={() => {
                      setCreating(false);
                      setEditMode(false);
                      setSavedTip(null);
                      setSelectedPlanId(plan.id);
                      setDraftTitle(plan.title);
                      setDraftMarkdown(plan.markdownContent);
                    }}
                    className={`rounded-[5px] border-2 p-2 text-left transition ${
                      isSelected
                        ? 'border-[var(--px-border)] bg-[var(--px-surface)] shadow-[2px_2px_0_var(--px-border)]'
                        : 'border-transparent bg-white/70 hover:border-[var(--px-line)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono text-[11px] font-bold text-[var(--px-maroon)]">
                        #{plan.seq}
                      </span>
                      <div className="flex items-center gap-1">
                        {isActive ? (
                          <span className="px-chip px-chip--info">主方案</span>
                        ) : null}
                        <span className={chipClassForTone(statusMeta.tone)}>
                          {statusMeta.label}
                        </span>
                      </div>
                    </div>
                    <div className="mt-1 truncate text-xs font-bold text-[var(--px-ink)]">
                      {plan.title}
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-[var(--px-muted)]">
                      <span>@{plan.createdByHandle}</span>
                      <span>
                        {plan.manifest !== null
                          ? `${plan.manifest.subtasks.length} 切片`
                          : '纯文本草稿'}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* 右侧内容与编辑区 */}
          <div className="flex min-h-0 flex-1 flex-col bg-[var(--px-bg)]">
            {!creating && selectedPlan === null ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <PixelIcon name="clipboard" size={28} className="text-[var(--px-muted)]" />
                <div className="max-w-md text-xs text-[var(--px-muted)]">
                  当前会话尚未生成版本化 `PLAN.md`。进入团队模式发送需求后 Boss 会自动生成，你也可以手动起草或导入一份工程计划。
                </div>
                <button type="button" onClick={startCreate} className="px-btn px-btn--primary">
                  <PixelIcon name="plus" size={12} />
                  <span>起草首份 PLAN.md</span>
                </button>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--px-line)] bg-[var(--px-surface)] px-4 py-2">
                  <div className="min-w-0 flex-1">
                    {editMode ? (
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        placeholder="方案标题"
                        className="px-input w-full max-w-md font-bold"
                      />
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-bold text-[var(--px-maroon)]">
                          #{selectedPlan?.seq}
                        </span>
                        <span className="truncate text-sm font-extrabold text-[var(--px-ink)]">
                          {selectedPlan?.title}
                        </span>
                        {selectedPlan !== null && task.activePlanId === selectedPlan.id ? (
                          <span className="px-chip px-chip--info">当前主方案</span>
                        ) : null}
                      </div>
                    )}
                    {!creating && selectedPlan !== null ? (
                      <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--px-muted)]">
                        {selectedPlan.markdownPath}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {savedTip !== null ? (
                      <span className="px-chip px-chip--success">{savedTip}</span>
                    ) : null}
                    {!creating && selectedPlan !== null && task.activePlanId !== selectedPlan.id ? (
                      <button
                        type="button"
                        disabled={savingPlan}
                        onClick={() => void handleSetActive(selectedPlan.id)}
                        className="px-btn py-1"
                      >
                        <PixelIcon name="check" size={11} />
                        <span>设为主方案</span>
                      </button>
                    ) : null}
                    {editMode ? (
                      <>
                        <button
                          type="button"
                          disabled={savingPlan}
                          onClick={() => void handleSave()}
                          className="px-btn px-btn--primary py-1"
                        >
                          <PixelIcon name="check" size={11} />
                          <span>{savingPlan ? '保存中…' : '保存'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={savingPlan}
                          onClick={() => {
                            setCreating(false);
                            setEditMode(false);
                            if (selectedPlan !== null) {
                              setDraftTitle(selectedPlan.title);
                              setDraftMarkdown(selectedPlan.markdownContent);
                            }
                          }}
                          className="px-btn py-1"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        {selectedPlan !== null ? (
                          <>
                            <button
                              type="button"
                              disabled={postingBoardMessage || dispatchingPlan}
                              onClick={() => void requestPlanReviewInChat(selectedPlan)}
                              className="px-btn py-1"
                              title="自动切入群聊并 @成员 评审本版方案"
                            >
                              <PixelIcon name="send" size={11} />
                              <span>{postingBoardMessage ? '发起中…' : '@ 成员评审'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={dispatchingPlan || postingBoardMessage}
                              onClick={() => void dispatchPlanToWorkflow(task.id, selectedPlan.id)}
                              className="px-btn px-btn--gold py-1"
                              title="将本版 PLAN.md 转入工作流审批并派发 DAG 执行"
                            >
                              <PixelIcon name="spark" size={11} />
                              <span>{dispatchingPlan ? '转入中…' : '转入工作流执行'}</span>
                            </button>
                          </>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => {
                            setSavedTip(null);
                            if (selectedPlan !== null) {
                              setDraftTitle(selectedPlan.title);
                              setDraftMarkdown(selectedPlan.markdownContent);
                            }
                            setEditMode(true);
                          }}
                        className="px-btn py-1"
                      >
                        <PixelIcon name="edit" size={11} />
                        <span>编辑源码</span>
                      </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="px-scroll min-h-0 flex-1 overflow-y-auto p-4">
                  {editMode ? (
                    <textarea
                      value={draftMarkdown}
                      onChange={(e) => setDraftMarkdown(e.target.value)}
                      spellCheck={false}
                      className="px-input h-full min-h-[420px] w-full resize-none font-mono text-xs leading-relaxed"
                    />
                  ) : (
                    <div className="space-y-3">
                      <div className="rounded-[6px] border border-[var(--px-line)] bg-white p-4">
                        <MarkdownContent content={selectedPlan?.markdownContent ?? ''} />
                      </div>
                      {selectedPlan?.manifest !== null && selectedPlan?.manifest !== undefined ? (
                        <div className="rounded-[6px] border border-[var(--px-line)] bg-[var(--px-surface)] p-3">
                          <div className="mb-2 text-[11px] font-extrabold text-[var(--px-maroon)]">
                            关联调度清单 ({selectedPlan.manifest.subtasks.length} 个切片)
                          </div>
                          <div className="space-y-1.5">
                            {selectedPlan.manifest.subtasks.map((sub) => (
                              <div
                                key={sub.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--px-line)] bg-white px-2.5 py-1.5 text-xs"
                              >
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono font-bold text-[var(--px-maroon)]">
                                    {sub.id}
                                  </span>
                                  <span className="font-semibold">{sub.title}</span>
                                  <span className="px-chip px-chip--neutral">
                                    @{sub.repoAlias ?? 'primary'}
                                  </span>
                                </div>
                                <span className="font-mono text-[10px] text-[var(--px-muted)]">
                                  {sub.expectedFiles.join(', ') || '（未声明文件）'}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
