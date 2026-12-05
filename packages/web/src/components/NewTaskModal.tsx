import { useEffect, useState, type ReactElement } from 'react';

import type { CreateTaskRequest } from '@crewdesk/shared';

import { pickDirectory } from '../api/client';
import { useCrewStore } from '../stores/useCrewStore';
import { PixelAvatar } from './PixelAvatar';

export function NewTaskModal(): ReactElement {
  const open = useCrewStore((state) => state.newTaskModalOpen);
  const engines = useCrewStore((state) => state.engines);
  const creatingTask = useCrewStore((state) => state.creatingTask);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const createTask = useCrewStore((state) => state.createTask);
  const closeNewTaskModal = useCrewStore((state) => state.closeNewTaskModal);

  const [title, setTitle] = useState('');
  const [targetDir, setTargetDir] = useState('');
  const [engineId, setEngineId] = useState('');
  const [model, setModel] = useState('');
  const [pickingDir, setPickingDir] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // 每次打开时，默认选中第一个可用引擎，避免用户手滑提交空引擎。
  useEffect(() => {
    if (!open) return;
    setSubmitError(null);
    const preferred =
      engines.find((engine) => engine.status === 'available') ?? engines[0];
    setEngineId(preferred?.id ?? '');
  }, [open, engines]);

  if (!open) return <></>;

  const submit = async (): Promise<void> => {
    setSubmitError(null);
    const req: CreateTaskRequest = {
      title: title.trim(),
      targetDir: targetDir.trim(),
      engineId,
      model: model.trim().length > 0 ? model.trim() : undefined,
      orchestrationMode: 'single',
      autoApprovePlan: false,
    };

    if (req.title.length === 0) {
      setSubmitError('请输入任务标题。');
      return;
    }
    if (req.targetDir.length === 0) {
      setSubmitError('请选择目标工作目录。');
      return;
    }
    if (req.engineId.length === 0) {
      setSubmitError('请选择默认本地 Agent。');
      return;
    }

    const ok = await createTask(req);
    if (ok) {
      setTitle('');
      setTargetDir('');
      setModel('');
      closeNewTaskModal();
    } else {
      // createTask 已将后端可读错误写入 errorBanner，这里读取最新值便于弹窗内就地展示。
      setSubmitError(useCrewStore.getState().errorBanner ?? '创建任务失败。');
    }
  };

  const handlePickDirectory = async (): Promise<void> => {
    if (pickingDir) return;
    setPickingDir(true);
    setSubmitError(null);
    try {
      const result = await pickDirectory();
      if (!result.canceled && result.path !== null) {
        setTargetDir(result.path);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : '打开系统文件夹选择器失败。';
      setSubmitError(message);
    } finally {
      setPickingDir(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
      <div className="px-card w-full max-w-xl overflow-hidden">
        <div className="flex items-center justify-between border-b-2 border-[var(--px-border)] bg-[var(--px-gold)] px-4 py-2.5">
          <span className="text-sm font-extrabold text-[var(--px-ink)]">+ 新建本地 Coding 任务</span>
          <button
            onClick={closeNewTaskModal}
            className="px-btn h-7 w-7 bg-[var(--px-surface)] text-sm font-bold"
            aria-label="关闭"
          >
            ✕
          </button>
        </div>

        <div className="space-y-3.5 p-4 text-xs">
          <label className="block">
            <span className="mb-1 block font-bold">任务标题</span>
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="w-full rounded-md border-2 border-[var(--px-border)] bg-white px-2.5 py-2 focus:outline-none"
            />
          </label>

          <div>
            <span className="mb-1 block font-bold">目标工作目录</span>
            <div className="flex items-stretch gap-2">
              <div
                className={`flex min-w-0 flex-1 items-center rounded-md border-2 border-[var(--px-border)] bg-[var(--px-bg)] px-2.5 py-2 font-mono ${
                  targetDir.length > 0 ? 'text-[var(--px-ink)]' : 'text-[var(--px-muted)]'
                }`}
                title={targetDir || '尚未选择目录'}
              >
                <span className="truncate">{targetDir || '尚未选择目录'}</span>
              </div>
              <button
                type="button"
                onClick={() => void handlePickDirectory()}
                disabled={pickingDir || creatingTask}
                className="px-btn shrink-0 bg-[var(--px-gold)] px-3 py-2 text-xs font-extrabold text-[var(--px-ink)] disabled:opacity-55"
              >
                {pickingDir ? '选择中...' : '📁 选择目录'}
              </button>
            </div>
            <span className="mt-1 block text-[var(--px-muted)]">
              Daemon 会自动探测是否为 Git 仓库，并为 Git 任务创建隔离 worktree。
            </span>
          </div>

          <div>
            <span className="mb-1 block font-bold">默认本地 Agent</span>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {engines.map((engine) => {
                const active = engine.id === engineId;
                return (
                  <button
                    key={engine.id}
                    onClick={() => setEngineId(engine.id)}
                    className={`flex items-center gap-2 rounded-md border-2 p-2 text-left ${
                      active
                        ? 'border-[var(--px-maroon)] bg-[var(--px-bg)]'
                        : 'border-[var(--px-border)]/30 bg-white hover:bg-[var(--px-bg)]'
                    }`}
                  >
                    <PixelAvatar adapter={engine.adapterType} status="idle" size={26} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-bold">{engine.displayName}</span>
                      <span className="block truncate font-mono text-xs text-[var(--px-muted)]">
                        {engine.status === 'available' ? '在线' : engine.status} · {engine.version ?? '未知版本'}
                      </span>
                    </span>
                    {active ? <span className="text-[var(--px-maroon)]">✓</span> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="block">
            <span className="mb-1 block font-bold">模型覆盖（可选）</span>
            <input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder="留空则跟随引擎默认模型"
              className="w-full rounded-md border-2 border-[var(--px-border)] bg-white px-2.5 py-2 font-mono focus:outline-none"
            />
          </label>

          {submitError !== null || errorBanner !== null ? (
            <div className="rounded-md border-2 border-[var(--px-red)] bg-red-50 px-2.5 py-2 font-bold text-[var(--px-red)]">
              {submitError ?? errorBanner}
            </div>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 border-t-2 border-[var(--px-border)]/30 bg-[var(--px-surface-2)] px-4 py-3">
          <button onClick={closeNewTaskModal} className="px-btn bg-white px-3 py-1.5 text-xs font-bold">
            取消
          </button>
          <button
            onClick={() => void submit()}
            disabled={creatingTask}
            className="px-btn bg-[var(--px-maroon)] px-4 py-1.5 text-xs font-extrabold text-white disabled:opacity-55"
          >
            {creatingTask ? '创建中…' : '创建并进入任务'}
          </button>
        </div>
      </div>
    </div>
  );
}
