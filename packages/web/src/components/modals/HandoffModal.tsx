import { useEffect, useState, type ReactElement } from 'react';

import { useCrewStore } from '../../stores/useCrewStore';
import { ENGINE_STATUS_META, ROLE_LABEL } from '../../utils/statusMeta';
import { PixelAvatar } from '../PixelAvatar';
import { PixelIcon } from '../ui/PixelIcon';

/**
 * 像素风限流 / 手动接管弹窗：
 * - 支持在同一个 Worktree 一键切换到健康引擎 + 本地探测模型继续执行；
 * - 支持生成/刷新标准化 `HANDOFF.md` 快照并一键复制或下载带走；
 * - 展示当前任务的跨引擎 Handoff 历史记录。
 */
export function HandoffModal(): ReactElement {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const handoffModalNodeId = useCrewStore((state) => state.handoffModalNodeId);
  const handoffBusy = useCrewStore((state) => state.handoffBusy);
  const tasks = useCrewStore((state) => state.tasks);
  const engines = useCrewStore((state) => state.engines);
  const nodesByTask = useCrewStore((state) => state.nodesByTask);
  const handoffsByTask = useCrewStore((state) => state.handoffsByTask);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const closeHandoffModal = useCrewStore((state) => state.closeHandoffModal);
  const handoffNode = useCrewStore((state) => state.handoffNode);
  const openTeamConfigModal = useCrewStore((state) => state.openTeamConfigModal);

  const task = tasks.find((t) => t.id === activeTaskId);
  const nodes = activeTaskId === null ? [] : (nodesByTask[activeTaskId] ?? []);
  const handoffs = activeTaskId === null ? [] : (handoffsByTask[activeTaskId] ?? []);
  const targetNode = nodes.find((n) => n.id === handoffModalNodeId);

  const [toEngineId, setToEngineId] = useState('');
  const [toModel, setToModel] = useState('');
  const [additionalInstruction, setAdditionalInstruction] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (handoffModalNodeId === null || targetNode === undefined) return;
    setCopied(false);
    setAdditionalInstruction('');
    const candidate =
      engines.find((e) => e.id !== targetNode.engineId && e.status === 'available') ??
      engines.find((e) => e.id !== targetNode.engineId) ??
      engines[0];
    setToEngineId(candidate?.id ?? '');
    setToModel('');
  }, [handoffModalNodeId, targetNode?.id, targetNode?.engineId, engines]);

  if (handoffModalNodeId === null || task === undefined || targetNode === undefined) {
    return <></>;
  }

  const fromEngine = engines.find((e) => e.id === targetNode.engineId);
  const selectedEngine = engines.find((e) => e.id === toEngineId);
  const discoveredModels = selectedEngine?.models ?? [];
  const nodeHandoffs = handoffs.filter((h) => h.nodeId === targetNode.id);
  const latestHandoff = nodeHandoffs[nodeHandoffs.length - 1];
  const isQuota = targetNode.status === 'paused_quota';

  const handleSnapshot = async (): Promise<void> => {
    await handoffNode(targetNode.id, {
      mode: 'snapshot_only',
      reason: isQuota ? targetNode.bubble || '触发限流' : '手动导出接管快照',
    });
  };

  const handleTakeover = async (): Promise<void> => {
    if (toEngineId.length === 0) return;
    await handoffNode(targetNode.id, {
      mode: 'takeover',
      toEngineId,
      toModel: toModel.length > 0 ? toModel : null,
      reason: isQuota ? targetNode.bubble || '额度受限，切换接管' : '手动换人接管',
      ...(additionalInstruction.trim().length > 0
        ? { additionalInstruction: additionalInstruction.trim() }
        : {}),
    });
  };

  const handleCopyMarkdown = async (): Promise<void> => {
    if (latestHandoff === undefined) return;
    await navigator.clipboard.writeText(latestHandoff.snapshotMarkdown);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadMarkdown = (): void => {
    if (latestHandoff === undefined) return;
    const blob = new Blob([latestHandoff.snapshotMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `HANDOFF-${task.id.slice(0, 8)}-${targetNode.engineId}.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
      <div className="px-panel px-scroll max-h-[90vh] w-full max-w-2xl overflow-y-auto">
        <div
          className={`flex items-center justify-between border-b-2 border-[var(--px-border)] px-4 py-2.5 ${
            isQuota ? 'bg-[var(--px-red)] text-white' : 'bg-[var(--px-gold)] text-[var(--px-ink)]'
          }`}
        >
          <span className="flex items-center gap-1.5 text-sm font-extrabold">
            <PixelIcon name={isQuota ? 'alert' : 'refresh'} size={14} />
            {isQuota ? '额度/异常冻结 · 跨引擎接管' : '手动换人接管 · Handoff 快照'}
          </span>
          <button
            type="button"
            onClick={closeHandoffModal}
            className="px-btn px-btn--icon bg-[var(--px-surface)] text-[var(--px-ink)]"
            aria-label="关闭接管弹窗"
          >
            <PixelIcon name="close" size={11} />
          </button>
        </div>

        <div className="space-y-4 p-4 text-xs">
          {/* 当前暂停/被接管节点摘要 */}
          <div className="flex items-start gap-3 rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-surface-2)] p-3">
            <PixelAvatar
              adapter={fromEngine?.adapterType ?? 'custom'}
              status={isQuota ? 'paused_quota' : 'idle'}
              size={34}
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-extrabold text-[var(--px-maroon)]">{ROLE_LABEL[targetNode.role]}</span>
                <span className="font-bold">{fromEngine?.displayName ?? targetNode.engineId}</span>
                {targetNode.model ? (
                  <span className="px-chip px-chip--neutral font-mono">{targetNode.model}</span>
                ) : null}
              </div>
              <div className="font-semibold text-[var(--px-ink)]">
                {targetNode.bubble || '当前磁盘改动已安全保留，未丢失任何文件。'}
              </div>
              <div className="truncate font-mono text-[11px] text-[var(--px-muted)]">
                工作目录：{targetNode.worktreePath ?? task.worktreePath ?? task.targetDir}
              </div>
            </div>
          </div>

          {/* 一键切换接管区 */}
          <div className="space-y-2.5 rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-surface)] p-3">
            <div className="flex items-center justify-between">
              <span className="font-extrabold text-[var(--px-maroon)]">
                在同一个 Worktree 切换新引擎接续干活
              </span>
              {task.orchestrationMode === 'multi' ? (
                <button
                  type="button"
                  onClick={() => {
                    closeHandoffModal();
                    openTeamConfigModal();
                  }}
                  className="text-[11px] font-bold text-[var(--px-maroon)] underline"
                >
                  配置自动备选链
                </button>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="block font-bold text-[var(--px-muted)]">接管引擎</span>
                <select
                  aria-label="接管引擎"
                  value={toEngineId}
                  onChange={(e) => {
                    setToEngineId(e.target.value);
                    setToModel('');
                  }}
                  className="px-input w-full"
                >
                  {engines.map((engine) => (
                    <option key={engine.id} value={engine.id}>
                      {engine.displayName} · {ENGINE_STATUS_META[engine.status].label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1">
                <span className="block font-bold text-[var(--px-muted)]">接管模型（可选）</span>
                <select
                  aria-label="接管模型"
                  value={toModel}
                  onChange={(e) => setToModel(e.target.value)}
                  className="px-input w-full font-mono"
                >
                  <option value="">默认</option>
                  {discoveredModels.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="block space-y-1">
              <span className="block font-bold text-[var(--px-muted)]">补充交接指令（可选）</span>
              <textarea
                rows={2}
                value={additionalInstruction}
                onChange={(e) => setAdditionalInstruction(e.target.value)}
                placeholder="例如：先跑一次 pnpm test，再修复剩余失败断言..."
                className="px-input w-full resize-none"
              />
            </label>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={handoffBusy}
                onClick={() => void handleSnapshot()}
                className="px-btn"
              >
                <PixelIcon name="clipboard" size={12} />
                {latestHandoff === undefined ? '生成快照' : '刷新快照'}
              </button>
              <button
                type="button"
                disabled={handoffBusy || toEngineId.length === 0}
                onClick={() => void handleTakeover()}
                className="px-btn px-btn--primary px-4"
              >
                <PixelIcon name="spark" size={12} />
                {handoffBusy ? '切换中…' : '立即接管续跑'}
              </button>
            </div>
          </div>

          {/* HANDOFF.md 快照预览与导出区 */}
          {latestHandoff !== undefined ? (
            <div className="space-y-2 rounded-[6px] border-2 border-[var(--px-border)] bg-[var(--px-surface)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-extrabold">标准化 HANDOFF.md 快照</span>
                <div className="flex items-center gap-1.5">
                  <button type="button" onClick={() => void handleCopyMarkdown()} className="px-btn py-1">
                    <PixelIcon name={copied ? 'check' : 'clipboard'} size={11} />
                    {copied ? '已复制' : '复制 Markdown'}
                  </button>
                  <button type="button" onClick={handleDownloadMarkdown} className="px-btn py-1">
                    <PixelIcon name="file" size={11} />
                    下载 .md
                  </button>
                </div>
              </div>
              <pre className="px-scroll max-h-56 overflow-auto rounded-[5px] border border-[var(--px-line)] bg-[#1E1A17] p-2.5 font-mono text-[11px] leading-relaxed text-[#F7EFE4]">
                {latestHandoff.snapshotMarkdown}
              </pre>
            </div>
          ) : null}

          {handoffs.length > 0 ? (
            <div className="space-y-1 text-[11px] text-[var(--px-muted)]">
              <div className="font-bold text-[var(--px-ink)]">本任务接管记录（{handoffs.length}）</div>
              {handoffs.map((h) => (
                <div key={h.id} className="truncate font-mono">
                  · {h.fromEngineId} → {h.toEngineId ?? '仅导出快照'} ({h.reason})
                </div>
              ))}
            </div>
          ) : null}

          {errorBanner !== null ? (
            <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-2.5 py-2 font-bold text-[#9B2222]">
              {errorBanner}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
