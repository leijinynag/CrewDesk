import { type NormalizedEvent, type Project, type Task, type TeamMessage } from '@crewdesk/shared';
import { describe, expect, it, vi } from 'vitest';

import {
  rankCommandItems,
  type CommandPaletteItem,
} from '../components/modals/CommandPaletteModal';
import {
  createWebHostBridge,
  getHostBridge,
  type BrowserNotificationInstance,
  type BrowserNotificationStatic,
  type CrewDeskHostBridge,
} from '../platform/desktopBridge';
import {
  countAttentionTasks,
  evaluateTaskNotification,
  extractTaskStatusFromEvent,
} from '../platform/notificationCenter';
import { filterProjectGroups, groupTasksByProject } from '../stores/useCrewStore';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'proj-1',
    title: '实现支付接口',
    targetDir: '/tmp/repo-a',
    isGitRepo: true,
    worktreePath: '/tmp/repo-a/.crewdesk/worktrees/task-1',
    branchName: 'cd/task-1',
    orchestrationMode: 'single',
    autoApprovePlan: false,
    defaultEngineId: 'pi-main',
    defaultModel: null,
    status: 'running',
    plan: null,
    multiAgentConfig: null,
    reviewResult: null,
    reportPath: null,
    createdAt: 1,
    updatedAt: 100,
    ...overrides,
  };
}

function makeEvent(
  type: NormalizedEvent['type'],
  overrides: Partial<NormalizedEvent> = {},
): NormalizedEvent {
  return {
    seq: 1,
    taskId: 'task-1',
    nodeId: 'node-1',
    agentId: 'claude',
    type,
    timestamp: 1000,
    summary: '状态变更',
    ...overrides,
  };
}

describe('desktopBridge 与 notificationCenter', () => {
  it('createWebHostBridge 支持浏览器角标标题与授权通知点击聚焦', async () => {
    const titles: string[] = [];
    const focusFn = vi.fn();
    let lastInstance: BrowserNotificationInstance | null = null;
    const reqPerm = vi.fn(async () => 'granted' as NotificationPermission);

    class FakeNotification implements BrowserNotificationInstance {
      static permission: NotificationPermission = 'granted';
      static requestPermission = reqPerm;
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(
        public readonly title: string,
        public readonly options?: NotificationOptions,
      ) {
        lastInstance = this;
      }
    }

    const bridge = createWebHostBridge({
      docTitleBase: 'CrewDesk',
      notificationApi: FakeNotification as unknown as BrowserNotificationStatic,
      setTitle: (t) => titles.push(t),
      focusWindow: focusFn,
    });

    bridge.setBadgeCount(3);
    bridge.setBadgeCount(0);
    expect(titles).toEqual(['[3] CrewDesk', 'CrewDesk']);

    const clicked = vi.fn();
    const sent = await bridge.notify({
      title: '方案待审批',
      body: 'Boss 等待确认',
      onClick: clicked,
    });
    expect(sent).toBe(true);
    expect(lastInstance).not.toBeNull();
    lastInstance!.onclick?.();
    expect(focusFn).toHaveBeenCalledTimes(1);
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('window.__CREWDESK_HOST__ 注入后 getHostBridge 优先返回原生桌面壳实现', () => {
    const nativeBridge: CrewDeskHostBridge = {
      runtime: 'electron',
      getNotificationPermission: () => 'granted',
      requestNotificationPermission: async () => 'granted',
      notify: async () => true,
      setBadgeCount: vi.fn(),
      focusWindow: vi.fn(),
    };

    const g = globalThis as { window?: { __CREWDESK_HOST__?: CrewDeskHostBridge } };
    const prevWindow = g.window;
    g.window = { __CREWDESK_HOST__: nativeBridge };
    try {
      expect(getHostBridge()).toBe(nativeBridge);
      expect(getHostBridge().runtime).toBe('electron');
    } finally {
      g.window = prevWindow;
    }
  });

  it('evaluateTaskNotification 对需介入事件始终提醒、完成事件仅后台/非活跃提醒且 5s 去重', () => {
    const task = makeTask();
    const recent = new Map<string, number>();

    // plan.ready 与紧随的 task.status_changed(awaiting_approval) 在 5s 内只弹一次
    const n1 = evaluateTaskNotification(makeEvent('plan.ready', { timestamp: 1000 }), {
      task,
      activeTaskId: 'task-1',
      isPageHidden: false,
      notificationsEnabled: true,
      now: 1000,
      recentKeys: recent,
    });
    const n2 = evaluateTaskNotification(
      makeEvent('task.status_changed', { timestamp: 1100, payload: { status: 'awaiting_approval' } }),
      {
        task,
        activeTaskId: 'task-1',
        isPageHidden: false,
        notificationsEnabled: true,
        now: 1100,
        recentKeys: recent,
      },
    );
    expect(n1?.title).toContain('方案待审批');
    expect(n2).toBeNull();

    // completed 事件在前台查看当前任务时不打扰，后台或切到其他任务时触发提醒
    const fgDone = evaluateTaskNotification(
      makeEvent('task.status_changed', { payload: { status: 'completed' } }),
      {
        task,
        activeTaskId: 'task-1',
        isPageHidden: false,
        notificationsEnabled: true,
        now: 2000,
        recentKeys: recent,
      },
    );
    expect(fgDone).toBeNull();

    const bgDone = evaluateTaskNotification(
      makeEvent('task.status_changed', { payload: { status: 'completed' } }),
      {
        task,
        activeTaskId: 'task-2',
        isPageHidden: false,
        notificationsEnabled: true,
        now: 2000,
        recentKeys: recent,
      },
    );
    expect(bgDone?.title).toContain('任务已完成');

    // 静音开关关闭时不触发
    expect(
      evaluateTaskNotification(makeEvent('node.quota_exceeded'), {
        task,
        activeTaskId: 'task-2',
        isPageHidden: true,
        notificationsEnabled: false,
      }),
    ).toBeNull();

    expect(extractTaskStatusFromEvent(makeEvent('node.quota_exceeded'))).toBe('paused_quota');
    expect(
      countAttentionTasks([
        makeTask({ id: 'a', status: 'awaiting_approval' }),
        makeTask({ id: 'b', status: 'paused_quota' }),
        makeTask({ id: 'c', status: 'running' }),
      ]),
    ).toBe(2);
  });

  it('filterProjectGroups 支持关键字搜索项目/会话与状态胶囊精确筛选', () => {
    const projA: Project = {
      id: 'proj-a',
      name: 'AlphaWeb',
      rootPath: '/tmp/alpha',
      isGitRepo: true,
      pinned: true,
      worktreeHooks: null,
      createdAt: 1,
      updatedAt: 20,
    };
    const projB: Project = {
      id: 'proj-b',
      name: 'BetaApi',
      rootPath: '/tmp/beta',
      isGitRepo: false,
      pinned: false,
      worktreeHooks: null,
      createdAt: 2,
      updatedAt: 10,
    };

    const groups = groupTasksByProject(
      [projA, projB],
      [
        makeTask({ id: 't1', projectId: 'proj-a', title: '修复登录鉴权', status: 'running' }),
        makeTask({ id: 't2', projectId: 'proj-a', title: '补充单测', status: 'completed' }),
        makeTask({ id: 't3', projectId: 'proj-b', title: '数据库迁移', status: 'awaiting_approval' }),
      ],
    );

    const byTitle = filterProjectGroups(groups, '鉴权', 'all');
    expect(byTitle).toHaveLength(1);
    expect(byTitle[0]?.tasks.map((t) => t.id)).toEqual(['t1']);

    const byProject = filterProjectGroups(groups, 'betaapi', 'all');
    expect(byProject).toHaveLength(1);
    expect(byProject[0]?.project.id).toBe('proj-b');

    const attentionOnly = filterProjectGroups(groups, '', 'attention');
    expect(attentionOnly).toHaveLength(1);
    expect(attentionOnly[0]?.tasks.map((t) => t.id)).toEqual(['t3']);

    const activeOnly = filterProjectGroups(groups, '', 'active');
    expect(activeOnly).toHaveLength(1);
    expect(activeOnly[0]?.tasks.map((t) => t.id)).toEqual(['t1']);

    const noop = (): void => {};
    const cmdItems: CommandPaletteItem[] = [
      { id: 'a1', category: 'action', title: '打开 Diff 抽屉', icon: 'diff', keywords: 'diff', run: noop },
      { id: 's1', category: 'session', title: '修复登录鉴权', icon: 'branch', keywords: 'auth', run: noop },
      { id: 's2', category: 'session', title: '登录页样式重构', icon: 'branch', keywords: 'login', run: noop },
    ];
    const ranked = rankCommandItems(cmdItems, '登录');
    expect(ranked.map((item) => item.id)).toEqual(['s2', 's1']);
  });

  it('evaluates board.message notifications only when non-human senders @human', () => {
    const task = makeTask({ id: 'task-chat', title: '群聊协作项目' });
    const ctx = {
      task,
      activeTaskId: 'task-chat',
      isPageHidden: false,
      notificationsEnabled: true,
      now: 10_000,
    };

    const agentToAgent: TeamMessage = {
      id: 'bm-1',
      seq: 1,
      taskId: 'task-chat',
      senderType: 'member',
      senderHandle: 'frontend',
      content: '@backend 请确认接口返回字段',
      mentions: ['backend'],
      planId: null,
      hopCount: 1,
      createdAt: 9000,
    };
    expect(
      evaluateTaskNotification(
        makeEvent('board.message', { taskId: 'task-chat', payload: { message: agentToAgent } }),
        ctx,
      ),
    ).toBeNull();

    const humanSelf: TeamMessage = {
      ...agentToAgent,
      id: 'bm-2',
      seq: 2,
      senderType: 'human',
      senderHandle: 'human',
      content: '@human 自言自语测试',
      mentions: ['human'],
    };
    expect(
      evaluateTaskNotification(
        makeEvent('board.message', { taskId: 'task-chat', payload: { message: humanSelf } }),
        ctx,
      ),
    ).toBeNull();

    const escalateHuman: TeamMessage = {
      ...agentToAgent,
      id: 'bm-3',
      seq: 3,
      senderType: 'system',
      senderHandle: 'system',
      content: '@human 已连续自动协作 6 轮，请确认方向后继续',
      mentions: ['human'],
    };
    const notif = evaluateTaskNotification(
      makeEvent('board.message', {
        taskId: 'task-chat',
        summary: '@system: @human 已连续自动协作 6 轮',
        payload: { message: escalateHuman },
      }),
      ctx,
    );
    expect(notif?.title).toBe('群聊需要你确认 · 群聊协作项目');
    expect(notif?.body).toContain('已连续自动协作 6 轮');
  });
});
