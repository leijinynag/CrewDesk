import { useEffect, useRef, type ReactElement } from 'react';

import { useCrewStore } from '../../stores/useCrewStore';
import { ChatWindow } from './ChatWindow';
import { GroupChatChannel } from './GroupChatChannel';
import { MainChannel } from './MainChannel';

const MAIN_CHANNEL_MAX_KEY = '__main__';

/**
 * 挤压式多窗口容器：
 * - 最左侧常驻主频道；
 * - 点击像素办公室中的任意 Agent 工位，在右侧挤压并排打开独立对话窗口（每个 min-width 320px，超宽横向滚动）；
 * - 双击任意窗口标题栏可临时最大化，再次双击还原。
 */
export function ChatDock(): ReactElement | null {
  const activeTaskId = useCrewStore((state) => state.activeTaskId);
  const tasks = useCrewStore((state) => state.tasks);
  const projects = useCrewStore((state) => state.projects);
  const engines = useCrewStore((state) => state.engines);
  const nodesByTask = useCrewStore((state) => state.nodesByTask);
  const eventsByTask = useCrewStore((state) => state.eventsByTask);
  const diffByTask = useCrewStore((state) => state.diffByTask);
  const plansByTask = useCrewStore((state) => state.plansByTask);
  const crewByTask = useCrewStore((state) => state.crewByTask);
  const boardMessagesByTask = useCrewStore((state) => state.boardMessagesByTask);
  const openChatNodeIdsByTask = useCrewStore((state) => state.openChatNodeIdsByTask);
  const maximizedChatNodeId = useCrewStore((state) => state.maximizedChatNodeId);
  const sending = useCrewStore((state) => state.sending);
  const landingBusy = useCrewStore((state) => state.landingBusy);
  const lastLandResult = useCrewStore((state) => state.lastLandResult);
  const errorBanner = useCrewStore((state) => state.errorBanner);
  const sendMessage = useCrewStore((state) => state.sendMessage);
  const updateTaskConfig = useCrewStore((state) => state.updateTaskConfig);
  const openTeamConfigModal = useCrewStore((state) => state.openTeamConfigModal);
  const openHandoffModal = useCrewStore((state) => state.openHandoffModal);
  const openReportModal = useCrewStore((state) => state.openReportModal);
  const landActiveTask = useCrewStore((state) => state.landActiveTask);
  const clearLastLandResult = useCrewStore((state) => state.clearLastLandResult);
  const openChatWindow = useCrewStore((state) => state.openChatWindow);
  const closeChatWindow = useCrewStore((state) => state.closeChatWindow);
  const toggleMaximizeChatWindow = useCrewStore((state) => state.toggleMaximizeChatWindow);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const prevCountRef = useRef<number>(0);

  const task = tasks.find((t) => t.id === activeTaskId);
  const project =
    task?.projectId !== undefined && task.projectId !== null
      ? projects.find((p) => p.id === task.projectId)
      : task !== undefined
        ? projects.find((p) => p.rootPath === task.targetDir)
        : undefined;
  const nodes = activeTaskId === null ? [] : (nodesByTask[activeTaskId] ?? []);
  const events = activeTaskId === null ? [] : (eventsByTask[activeTaskId] ?? []);
  const diff = activeTaskId === null ? undefined : diffByTask[activeTaskId];
  const plans = activeTaskId === null ? [] : (plansByTask[activeTaskId] ?? []);
  const crewMembers = activeTaskId === null ? [] : (crewByTask[activeTaskId] ?? []);
  const boardMessages = activeTaskId === null ? [] : (boardMessagesByTask[activeTaskId] ?? []);
  const openIds = activeTaskId === null ? [] : (openChatNodeIdsByTask[activeTaskId] ?? []);

  // 新开窗口时平滑滚动到最右端，让用户立即看到刚打开的 Agent 窗口
  useEffect(() => {
    if (openIds.length > prevCountRef.current && dockRef.current !== null) {
      dockRef.current.scrollTo({ left: dockRef.current.scrollWidth, behavior: 'smooth' });
    }
    prevCountRef.current = openIds.length;
  }, [openIds.length]);

  if (task === undefined || activeTaskId === null) return null;

  const openNodes = openIds
    .map((id) => nodes.find((n) => n.id === id))
    .filter((n): n is NonNullable<typeof n> => n !== undefined);

  const mainMaximized = maximizedChatNodeId === MAIN_CHANNEL_MAX_KEY;
  const isGroupChat = task.orchestrationMode === 'multi' && task.teamSubMode === 'group_chat';
  const anyNodeMaximized =
    maximizedChatNodeId !== null &&
    maximizedChatNodeId !== MAIN_CHANNEL_MAX_KEY &&
    openNodes.some((n) => n.id === maximizedChatNodeId);

  return (
    <div ref={dockRef} className="px-scroll flex min-h-0 min-w-0 flex-1 overflow-x-auto">
      {!anyNodeMaximized ? (
        isGroupChat ? (
          <GroupChatChannel
            task={task}
            project={project}
            engines={engines}
            members={crewMembers}
            messages={boardMessages}
            plans={plans}
            openNodeIds={openIds}
            maximized={mainMaximized}
            onToggleMaximize={() => toggleMaximizeChatWindow(MAIN_CHANNEL_MAX_KEY)}
            onOpenMemberWindow={(nodeId) => openChatWindow(task.id, nodeId)}
          />
        ) : (
          <MainChannel
            task={task}
            engines={engines}
            nodes={nodes}
            events={events}
            diff={diff}
            openNodeIds={openIds}
            sending={sending}
            landingBusy={landingBusy}
            lastLandResult={lastLandResult}
            errorBanner={errorBanner}
            maximized={mainMaximized}
            onSend={(content, options) => void sendMessage(content, options)}
            onSelectInitialEngine={(engineId) => void updateTaskConfig({ defaultEngineId: engineId })}
            onSelectModel={(model) => {
              if (task.orchestrationMode === 'multi') {
                const firstEngine = engines.find((e) => e.status === 'available') ?? engines[0];
                const baseConfig = task.multiAgentConfig ?? {
                  bossEngineId: task.defaultEngineId || firstEngine?.id || 'pi',
                  bossModel: null,
                  workerEngineIds: [task.defaultEngineId || firstEngine?.id || 'pi'],
                  reviewerEngineId: task.defaultEngineId || firstEngine?.id || 'pi',
                  reviewerModel: null,
                  maxReviewRounds: 2,
                };
                void updateTaskConfig({ multiAgentConfig: { ...baseConfig, bossModel: model } });
              } else {
                void updateTaskConfig({ defaultModel: model });
              }
            }}
            onOpenTeamConfig={openTeamConfigModal}
            onOpenReport={openReportModal}
            onLand={(action, allowDirtyTarget) => landActiveTask({ action, allowDirtyTarget: allowDirtyTarget ?? false })}
            onDismissLandResult={clearLastLandResult}
            onToggleNodeWindow={(nodeId) =>
              openIds.includes(nodeId) ? closeChatWindow(task.id, nodeId) : openChatWindow(task.id, nodeId)
            }
            onToggleMaximize={() => toggleMaximizeChatWindow(MAIN_CHANNEL_MAX_KEY)}
          />
        )
      ) : null}

      {openNodes.map((node) => {
        if (mainMaximized) return null;
        if (anyNodeMaximized && maximizedChatNodeId !== node.id) return null;
        const nodeEvents = events.filter((e) => e.nodeId === node.id && e.type !== 'diff.updated');
        const engine = engines.find((e) => e.id === node.engineId);
        return (
          <ChatWindow
            key={node.id}
            node={node}
            engine={engine}
            events={nodeEvents}
            maximized={maximizedChatNodeId === node.id}
            onHandoff={() => openHandoffModal(node.id)}
            onClose={() => closeChatWindow(task.id, node.id)}
            onToggleMaximize={() => toggleMaximizeChatWindow(node.id)}
          />
        );
      })}
    </div>
  );
}
