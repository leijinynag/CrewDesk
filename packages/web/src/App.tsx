import { useEffect, type ReactElement } from 'react';

import { LiveDiffPane } from './components/LiveDiffPane';
import { NewTaskModal } from './components/NewTaskModal';
import { NodeStreamPane } from './components/NodeStreamPane';
import { TaskSidebar } from './components/TaskSidebar';
import { TopBar } from './components/TopBar';
import { useCrewStore } from './stores/useCrewStore';

export default function App(): ReactElement {
  const bootstrap = useCrewStore((state) => state.bootstrap);
  const dispose = useCrewStore((state) => state.dispose);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const clearError = useCrewStore((state) => state.clearError);
  const openNewTaskModal = useCrewStore((state) => state.openNewTaskModal);

  useEffect(() => {
    void bootstrap();
    return () => {
      dispose();
    };
  }, [bootstrap, dispose]);

  return (
    <div className="theme-pixel flex min-h-screen flex-col lg:flex-row">
      <TaskSidebar />

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <TopBar />

        {errorBanner !== null ? (
          <div className="flex items-start justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-red)] px-4 py-2 text-xs font-bold text-white">
            <span className="min-w-0 flex-1 whitespace-pre-wrap">{errorBanner}</span>
            <button onClick={clearError} className="shrink-0 rounded border border-white/50 px-1.5 font-bold">
              ✕
            </button>
          </div>
        ) : null}

        {activeTaskId === null ? (
          <section className="flex flex-1 items-center justify-center p-6">
            <div className="px-card max-w-md p-6 text-center">
              <div className="text-3xl">🏢</div>
              <h1 className="mt-2 text-lg font-extrabold text-[var(--px-maroon)]">CrewDesk 单 Agent 极简工作台</h1>
              <p className="mt-2 text-xs leading-relaxed text-[var(--px-muted)]">
                默认隐藏多人办公室舞台，保持高频 Coding 效率。创建任务后，这里会实时展示对话流与代码 Diff。
              </p>
              <button
                onClick={openNewTaskModal}
                className="px-btn mt-4 bg-[var(--px-gold)] px-4 py-2 text-sm font-extrabold text-[var(--px-ink)]"
              >
                + 创建第一个任务
              </button>
            </div>
          </section>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 xl:grid-cols-12">
            <NodeStreamPane />
            <LiveDiffPane />
          </div>
        )}
      </main>

      <NewTaskModal />
    </div>
  );
}
