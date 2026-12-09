import { useEffect, useState, type ReactElement } from 'react';

import type { CreateTaskRequest } from '@crewdesk/shared';

import { pickDirectory } from '../api/client';
import { useCrewStore } from '../stores/useCrewStore';
import { ENGINE_STATUS_META } from '../utils/statusMeta';
import { PixelAvatar } from './PixelAvatar';
import { PixelIcon } from './ui/PixelIcon';

export function NewTaskModal(): ReactElement {
  const open = useCrewStore((state) => state.newTaskModalOpen);
  const newTaskModalProjectId = useCrewStore((state) => state.newTaskModalProjectId);
  const projects = useCrewStore((state) => state.projects);
  const engines = useCrewStore((state) => state.engines);
  const creatingTask = useCrewStore((state) => state.creatingTask);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const createTask = useCrewStore((state) => state.createTask);
  const closeNewTaskModal = useCrewStore((state) => state.closeNewTaskModal);

  const [title, setTitle] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [targetDir, setTargetDir] = useState('');
  const [engineId, setEngineId] = useState('');
  const [model, setModel] = useState('');
  const [pickingDir, setPickingDir] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSubmitError(null);
    setSelectedProjectId(newTaskModalProjectId);
    if (newTaskModalProjectId !== null) {
      setTargetDir('');
    }
    const preferred = engines.find((engine) => engine.status === 'available') ?? engines[0];
    setEngineId(preferred?.id ?? '');
  }, [open, newTaskModalProjectId, engines]);

  if (!open) return <></>;

  const selectedProject =
    selectedProjectId !== null
      ? (projects.find((item) => item.id === selectedProjectId) ?? null)
      : null;

  const submit = async (): Promise<void> => {
    setSubmitError(null);
    const trimmedTitle = title.trim();
    const trimmedDir = targetDir.trim();

    if (trimmedTitle.length === 0) {
      setSubmitError('请输入任务标题');
      return;
    }
    if (selectedProject === null && trimmedDir.length === 0) {
      setSubmitError('请选择所属项目或工作目录');
      return;
    }
    if (engineId.length === 0) {
      setSubmitError('请选择默认引擎');
      return;
    }

    const req: CreateTaskRequest = {
      title: trimmedTitle,
      projectId: selectedProject !== null ? selectedProject.id : undefined,
      targetDir: selectedProject === null ? trimmedDir : undefined,
      engineId,
      model: model.trim().length > 0 ? model.trim() : undefined,
      orchestrationMode: 'single',
      autoApprovePlan: false,
    };

    const ok = await createTask(req);
    if (ok) {
      setTitle('');
      setTargetDir('');
      setSelectedProjectId(null);
      setModel('');
      closeNewTaskModal();
    } else {
      setSubmitError(useCrewStore.getState().errorBanner ?? '创建任务失败');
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
      setSubmitError(error instanceof Error ? error.message : '打开目录选择器失败');
    } finally {
      setPickingDir(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
      <div className="px-panel w-full max-w-lg overflow-hidden">
        <div className="flex items-center justify-between border-b-2 border-[var(--px-border)] bg-[var(--px-gold)] px-4 py-2.5">
          <span className="truncate text-sm font-extrabold text-[var(--px-ink)]">
            {selectedProject !== null ? `新建会话 · ${selectedProject.name}` : '新建会话'}
          </span>
          <button
            type="button"
            onClick={closeNewTaskModal}
            className="px-btn px-btn--icon bg-[var(--px-surface)]"
            aria-label="关闭"
          >
            <PixelIcon name="close" size={11} />
          </button>
        </div>

        <div className="space-y-3.5 p-4 text-xs">
          <label className="block">
            <span className="mb-1 block font-bold">标题</span>
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="px-input w-full"
            />
          </label>

          <div>
            <span className="mb-1 block font-bold">所属项目 / 工作目录</span>
            {selectedProject !== null ? (
              <div className="flex items-center justify-between gap-2 rounded-[5px] border-2 border-[var(--px-maroon)] bg-[var(--px-bg)] px-2.5 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <PixelIcon name="folderOpen" size={12} className="shrink-0 text-[var(--px-maroon)]" />
                    <span className="truncate font-extrabold text-[var(--px-ink)]">
                      {selectedProject.name}
                    </span>
                    <span
                      className={`px-chip ${
                        selectedProject.isGitRepo ? 'px-chip--success' : 'px-chip--neutral'
                      }`}
                    >
                      {selectedProject.isGitRepo ? 'Git' : '目录'}
                    </span>
                  </div>
                  <div
                    title={selectedProject.rootPath}
                    className="mt-0.5 truncate font-mono text-[11px] text-[var(--px-muted)]"
                  >
                    {selectedProject.rootPath}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedProjectId(null);
                    setTargetDir('');
                  }}
                  className="px-btn shrink-0 px-2.5 py-1 text-[11px]"
                >
                  更换目录
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                {projects.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[var(--px-muted)]">已有项目：</span>
                    {projects.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setSelectedProjectId(item.id);
                          setTargetDir('');
                        }}
                        className="px-btn px-2 py-0.5 text-[11px]"
                        title={item.rootPath}
                      >
                        <PixelIcon name="folder" size={10} />
                        <span>{item.name}</span>
                      </button>
                    ))}
                  </div>
                ) : null}

                <div className="flex items-stretch gap-2">
                  <div
                    className={`flex min-w-0 flex-1 items-center rounded-[5px] border-2 border-[var(--px-border)] bg-[var(--px-bg)] px-2.5 py-2 font-mono ${
                      targetDir.length > 0 ? 'text-[var(--px-ink)]' : 'text-[var(--px-muted)]'
                    }`}
                    title={targetDir || '未选择'}
                  >
                    <span className="truncate">{targetDir || '未选择'}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handlePickDirectory()}
                    disabled={pickingDir || creatingTask}
                    className="px-btn px-btn--gold shrink-0 px-3"
                  >
                    <PixelIcon name="folder" size={12} />
                    <span>{pickingDir ? '选择中…' : '选择目录'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div>
            <span className="mb-1 block font-bold">默认引擎</span>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {engines.map((engine) => {
                const active = engine.id === engineId;
                const meta = ENGINE_STATUS_META[engine.status];
                return (
                  <button
                    key={engine.id}
                    type="button"
                    onClick={() => setEngineId(engine.id)}
                    className={`flex items-center gap-2 rounded-[5px] border-2 p-2 text-left transition ${
                      active
                        ? 'border-[var(--px-maroon)] bg-[var(--px-bg)]'
                        : 'border-[var(--px-line)] bg-white hover:border-[var(--px-border)]'
                    }`}
                  >
                    <PixelAvatar adapter={engine.adapterType} status="idle" size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-bold">{engine.displayName}</span>
                      <span className="block truncate font-mono text-[11px] text-[var(--px-muted)]">
                        {meta.label}
                        {engine.version ? ` · ${engine.version}` : ''}
                      </span>
                    </span>
                    {active ? <PixelIcon name="check" size={12} className="text-[var(--px-maroon)]" /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="block">
            <span className="mb-1 block font-bold">模型（可选）</span>
            <input
              value={model}
              list="new-task-model-options"
              onChange={(event) => setModel(event.target.value)}
              placeholder="默认"
              className="px-input w-full font-mono"
            />
            <datalist id="new-task-model-options">
              {(engines.find((e) => e.id === engineId)?.models ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </datalist>
          </label>

          {submitError !== null || errorBanner !== null ? (
            <div className="rounded-[5px] border-2 border-[var(--px-red)] bg-[#FDE7E7] px-2.5 py-2 font-bold text-[#9B2222]">
              {submitError ?? errorBanner}
            </div>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 border-t-2 border-[var(--px-line)] bg-[var(--px-surface-2)] px-4 py-2.5">
          <button type="button" onClick={closeNewTaskModal} className="px-btn">
            取消
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={creatingTask}
            className="px-btn px-btn--primary px-4"
          >
            {creatingTask ? '创建中…' : '创建'}
          </button>
        </div>
      </div>
    </div>
  );
}
