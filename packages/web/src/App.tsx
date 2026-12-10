import { useEffect, type ReactElement } from 'react';

import { ChatDock } from './components/chat/ChatDock';
import { DiffDrawer } from './components/DiffDrawer';
import { CommandPaletteModal } from './components/modals/CommandPaletteModal';
import { ContextSwitchModal } from './components/modals/ContextSwitchModal';
import { HandoffModal } from './components/modals/HandoffModal';
import { PlansDrawer } from './components/modals/PlansDrawer';
import { ProjectSettingsModal } from './components/modals/ProjectSettingsModal';
import { ReportPreviewModal } from './components/modals/ReportPreviewModal';
import { TeamConfigModal } from './components/modals/TeamConfigModal';
import { NewTaskModal } from './components/NewTaskModal';
import { OfficeScene } from './components/office/OfficeScene';
import { TaskSidebar } from './components/TaskSidebar';
import { TopBar } from './components/TopBar';
import { PixelIcon } from './components/ui/PixelIcon';
import { useCrewStore } from './stores/useCrewStore';

export default function App(): ReactElement {
  const bootstrap = useCrewStore((state) => state.bootstrap);
  const dispose = useCrewStore((state) => state.dispose);
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const clearError = useCrewStore((state) => state.clearError);
  const openNewTaskModal = useCrewStore((state) => state.openNewTaskModal);
  const addProjectViaPicker = useCrewStore((state) => state.addProjectViaPicker);
  const creatingProject = useCrewStore((state) => state.creatingProject);

  useEffect(() => {
    void bootstrap();
    return () => {
      dispose();
    };
  }, [bootstrap, dispose]);

  return (
    <div className="theme-pixel flex flex-col lg:flex-row">
      <TaskSidebar />

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <TopBar />

          {errorBanner !== null ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b-2 border-[var(--px-border)] bg-[var(--px-red)] px-3 py-1.5 text-xs font-bold text-white">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <PixelIcon name="alert" size={13} />
                <span className="min-w-0 truncate">{errorBanner}</span>
              </div>
              <button
                type="button"
                onClick={clearError}
                aria-label="关闭错误提示"
                className="rounded border border-white/40 p-0.5 hover:bg-white/15"
              >
                <PixelIcon name="close" size={10} />
              </button>
            </div>
          ) : null}

          {activeTaskId === null ? (
            <section className="office-floor-grid flex flex-1 items-center justify-center p-6">
              <div className="px-panel flex flex-col items-center px-8 py-7 text-center">
                {/* 复古空办公室插画 */}
                <svg width="108" height="64" viewBox="0 0 108 64" aria-hidden="true">
                  <rect x="6" y="6" width="96" height="40" rx="4" fill="#EFE5D4" stroke="#3B2D26" strokeWidth="2" />
                  <rect x="14" y="12" width="28" height="18" rx="2" fill="#BFE4FA" stroke="#3B2D26" strokeWidth="1.6" />
                  <line x1="28" y1="12" x2="28" y2="30" stroke="#3B2D26" strokeWidth="1.4" />
                  <rect x="52" y="14" width="42" height="14" rx="2" fill="#FFFDF8" stroke="#3B2D26" strokeWidth="1.6" />
                  <rect x="57" y="19" width="18" height="3" fill="#7A1E2C" opacity="0.6" />
                  <rect x="20" y="42" width="68" height="10" rx="2" fill="#C99E6B" stroke="#3B2D26" strokeWidth="2" />
                  <rect x="26" y="52" width="7" height="8" fill="#9A7248" stroke="#3B2D26" strokeWidth="1.5" />
                  <rect x="75" y="52" width="7" height="8" fill="#9A7248" stroke="#3B2D26" strokeWidth="1.5" />
                  <rect x="44" y="30" width="20" height="12" rx="1.5" fill="#3B2D26" />
                  <rect x="46" y="32" width="16" height="8" fill="#1E293B" />
                  <rect x="49" y="35" width="7" height="2" fill="#F4C95D" />
                </svg>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void addProjectViaPicker()}
                    disabled={creatingProject}
                    className="px-btn px-btn--primary px-4 py-2 text-xs font-extrabold"
                  >
                    <PixelIcon name="folder" size={12} />
                    {creatingProject ? '导入中…' : '导入项目'}
                  </button>
                  <button
                    type="button"
                    onClick={openNewTaskModal}
                    className="px-btn px-btn--gold px-4 py-2 text-xs font-extrabold"
                  >
                    <PixelIcon name="plus" size={12} />
                    新建会话
                  </button>
                </div>
              </div>
            </section>
          ) : (
            <>
              <OfficeScene />
              <ChatDock />
            </>
          )}
        </main>

        <DiffDrawer />
      </div>

      <NewTaskModal />
      <ProjectSettingsModal />
      <TeamConfigModal />
      <ContextSwitchModal />
      <HandoffModal />
      <ReportPreviewModal />
      <PlansDrawer />
      <CommandPaletteModal />
    </div>
  );
}
