import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { serve } from '@hono/node-server';

import { HIGH_SIGNAL_EVENT_TYPES, ProtocolValidationError, type NormalizedEvent } from '@crewdesk/shared';

import { ProcessManager } from './adapters/processManager.js';
import { EngineRegistry } from './adapters/registry.js';
import { openDatabase, type CrewDatabase } from './db/database.js';
import { CrewRepositories } from './db/repositories.js';
import { TaskEventBus } from './events/eventBus.js';
import { DiffWatcherManager } from './git/diffWatcher.js';
import {
  DirtyTargetWorkspaceError,
  LandingConflictError,
  LandingUnsupportedError,
} from './git/codeLanding.js';
import { TargetDirectoryError } from './git/worktreeManager.js';
import { UnsafeWorktreePruneError } from './git/projectGitInfo.js';
import { BossPlanner, InvalidPlanStateError } from './orchestrator/bossPlanner.js';
import { DagScheduler } from './orchestrator/dagScheduler.js';
import { HandoffService, NodeNotFoundError } from './orchestrator/handoffService.js';
import { PlanManager, TaskPlanNotFoundError } from './orchestrator/planManager.js';
import { MultiAgentOrchestrator } from './orchestrator/multiOrchestrator.js';
import { PlanValidationError } from './orchestrator/planParser.js';
import { ReviewRunner, ReviewValidationError } from './orchestrator/reviewer.js';
import {
  AdapterNotAvailableError,
  EngineNotFoundError,
  SingleAgentRunner,
  TaskBusyError,
  TaskNotFoundError,
} from './orchestrator/singleRunner.js';
import {
  BoardUnauthorizedError,
  CrewMemberNotFoundError,
  CrewValidationError,
  DeadlockDetectedError,
  TeamBoardRouter,
} from './orchestrator/teamBoardRouter.js';
import { registerEngineRoutes } from './routes/engines.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { ReportGenerator } from './report/reportGenerator.js';
import { DirectoryPickerError } from './system/directoryPicker.js';
import { ExternalOpenError } from './system/externalOpener.js';

const SERVICE_NAME = 'crewdesk-daemon';
const SERVICE_VERSION = '0.1.0';
const DEFAULT_PORT = 4318;

export interface DaemonAppDeps {
  db: CrewDatabase;
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  processManager?: ProcessManager;
  registry?: EngineRegistry;
  diffWatcher?: DiffWatcherManager;
  singleRunner?: SingleAgentRunner;
  bossPlanner?: BossPlanner;
  dagScheduler?: DagScheduler;
  reviewRunner?: ReviewRunner;
  multiOrchestrator?: MultiAgentOrchestrator;
  teamBoardRouter?: TeamBoardRouter;
  handoffService?: HandoffService;
  reportGenerator?: ReportGenerator;
  reportsDir?: string;
  patchesDir?: string;
  fallbackDelayMs?: number;
  /** 预留：后续切片可注入统一关闭逻辑，当前由 startDaemonServer 的 cleanup 钩子承载。 */
  onShutdown?: () => Promise<void> | void;
  heartbeatIntervalMs?: number;
}

export interface DaemonServerOptions {
  port?: number;
  dbPath?: string;
  reportsDir?: string;
  patchesDir?: string;
  heartbeatIntervalMs?: number;
  fallbackDelayMs?: number;
}

export interface DaemonServerHandle {
  app: Hono;
  server: ReturnType<typeof serve>;
  db: CrewDatabase;
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  processManager: ProcessManager;
  registry: EngineRegistry;
  diffWatcher: DiffWatcherManager;
  singleRunner: SingleAgentRunner;
  bossPlanner: BossPlanner;
  multiOrchestrator: MultiAgentOrchestrator;
  teamBoardRouter: TeamBoardRouter;
  handoffService: HandoffService;
  reportGenerator: ReportGenerator;
  port: number;
  close: () => Promise<void>;
  registerCleanup: (fn: () => Promise<void> | void) => void;
}

function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return false;
  return origin.startsWith('http://127.0.0.1:') || origin.startsWith('http://localhost:');
}

/**
 * 创建 Daemon 的 Hono 应用（不负责监听端口，便于测试注入）。
 *
 * 安全边界：
 * - 本服务仅处理本机回环流量；监听地址由 `startDaemonServer` 强制固定为 `127.0.0.1`，
 *   绝不允许绑定 `0.0.0.0` 或公网地址。
 */
export function createDaemonApp(deps: DaemonAppDeps): Hono {
  const { repos, eventBus } = deps;
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? 15_000;
  const startedAt = Date.now();

  // 未显式注入时自动装配，保持 createDaemonApp 可独立使用（例如单元测试）。
  const processManager = deps.processManager ?? new ProcessManager();
  const registry = deps.registry ?? new EngineRegistry(processManager);
  const diffWatcher = deps.diffWatcher ?? new DiffWatcherManager(eventBus);
  const planManager = new PlanManager({ repos });
  const singleRunner =
    deps.singleRunner ?? new SingleAgentRunner({ repos, eventBus, registry, processManager, diffWatcher });
  const dagScheduler =
    deps.dagScheduler ??
    new DagScheduler({ repos, eventBus, registry, processManager, diffWatcher, planManager });
  const reviewRunner =
    deps.reviewRunner ?? new ReviewRunner({ repos, eventBus, registry, processManager });

  let bossPlanner: BossPlanner;
  let multiOrchestrator: MultiAgentOrchestrator;

  if (deps.multiOrchestrator !== undefined) {
    multiOrchestrator = deps.multiOrchestrator;
    bossPlanner = deps.bossPlanner ?? multiOrchestrator.bossPlanner;
  } else if (deps.bossPlanner !== undefined) {
    // 外部测试显式注入 bossPlanner：尊重其 onPlanApproved 回调，不覆盖外部钩子。
    bossPlanner = deps.bossPlanner;
    multiOrchestrator = new MultiAgentOrchestrator({
      repos,
      eventBus,
      registry,
      processManager,
      diffWatcher,
      bossPlanner,
      dagScheduler,
      reviewRunner,
      planManager,
    });
  } else {
    // 默认路径：由 MultiAgentOrchestrator 创建并接管 bossPlanner，Plan 批准后自动闭环。
    multiOrchestrator = new MultiAgentOrchestrator({
      repos,
      eventBus,
      registry,
      processManager,
      diffWatcher,
      dagScheduler,
      reviewRunner,
      planManager,
    });
    bossPlanner = multiOrchestrator.bossPlanner;
  }

  const teamBoardRouter =
    deps.teamBoardRouter ??
    new TeamBoardRouter({
      repos,
      eventBus,
      registry,
      processManager,
      diffWatcher,
      multiOrchestrator,
    });

  const handoffService =
    deps.handoffService ??
    new HandoffService({
      repos,
      eventBus,
      registry,
      processManager,
      singleRunner,
      multiOrchestrator,
      fallbackDelayMs: deps.fallbackDelayMs,
    });

  const reportGenerator =
    deps.reportGenerator ??
    new ReportGenerator({
      repos,
      eventBus,
      registry,
      reportsDir: deps.reportsDir,
    });

  // 把自动备选链调度接到限流回调上；没有配置 fallbackChain 时 scheduleAutoFallback 会直接返回 false。
  singleRunner.setOnQuotaPaused((taskId, node, reason) => {
    handoffService.scheduleAutoFallback(taskId, node, reason);
  });
  multiOrchestrator.setOnQuotaPaused((taskId, node, reason) => {
    handoffService.scheduleAutoFallback(taskId, node, reason);
  });
  multiOrchestrator.setOnTaskCompleted((taskId) => {
    void reportGenerator.generateReport(taskId, { enhanceWithAi: false, force: true }).catch((error: unknown) => {
      console.error(`[daemon] 任务 ${taskId} 自动生成离线报告失败:`, error);
    });
  });

  const app = new Hono();

  // 本地开发 CORS：只放行回环地址，避免把 Daemon 暴露给任意网页。
  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    if (isAllowedCorsOrigin(origin)) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Content-Type');
    }

    if (c.req.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    await next();
  });

  app.onError((error, c) => {
    // JSON 解析失败（例如请求体不是合法 JSON）映射为 400，避免落入 500。
    if (error instanceof SyntaxError) {
      return c.json({ error: 'invalid_json', message: error.message }, 400);
    }

    if (error instanceof ProtocolValidationError) {
      return c.json(
        { error: 'protocol_validation_failed', message: error.message },
        400,
      );
    }

    if (error instanceof PlanValidationError) {
      return c.json({ error: 'plan_validation_failed', message: error.message }, 400);
    }

    if (error instanceof ReviewValidationError) {
      return c.json({ error: 'review_validation_failed', message: error.message }, 400);
    }

    if (
      error instanceof TargetDirectoryError ||
      error instanceof EngineNotFoundError ||
      error instanceof AdapterNotAvailableError ||
      error instanceof LandingUnsupportedError ||
      error instanceof UnsafeWorktreePruneError ||
      error instanceof CrewValidationError
    ) {
      return c.json({ error: 'bad_request', message: error.message }, 400);
    }

    if (error instanceof TaskNotFoundError) {
      return c.json({ error: 'task_not_found', message: error.message }, 404);
    }

    if (error instanceof NodeNotFoundError) {
      return c.json({ error: 'node_not_found', message: error.message }, 404);
    }

    if (error instanceof CrewMemberNotFoundError) {
      return c.json({ error: 'crew_member_not_found', message: error.message }, 404);
    }

    if (error instanceof TaskPlanNotFoundError) {
      return c.json({ error: 'plan_not_found', message: error.message }, 404);
    }

    if (error instanceof BoardUnauthorizedError) {
      return c.json({ error: 'unauthorized', message: error.message }, 401);
    }

    if (error instanceof DeadlockDetectedError) {
      return c.json({ error: 'deadlock_detected', message: error.message, cycle: error.cycle }, 409);
    }

    if (error instanceof TaskBusyError) {
      return c.json({ error: 'task_busy', message: error.message }, 409);
    }

    if (error instanceof DirtyTargetWorkspaceError) {
      return c.json({ error: 'dirty_target_workspace', message: error.message }, 409);
    }

    if (error instanceof LandingConflictError) {
      return c.json({ error: 'landing_conflict', message: error.message }, 409);
    }

    if (error instanceof InvalidPlanStateError) {
      return c.json({ error: 'invalid_plan_state', message: error.message }, 409);
    }

    if (error instanceof DirectoryPickerError) {
      return c.json({ error: 'directory_picker_failed', message: error.message }, 500);
    }

    if (error instanceof ExternalOpenError) {
      return c.json({ error: 'external_open_failed', message: error.message }, error.status);
    }

    // 未知错误必须记录，绝不静默吞掉；对外只暴露有限信息。
    console.error('[daemon] 未捕获的服务端错误:', error);
    const message = error instanceof Error ? error.message : 'unknown error';
    return c.json({ error: 'internal_server_error', message }, 500);
  });

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      uptimeMs: Date.now() - startedAt,
      timestamp: Date.now(),
    });
  });

  registerEngineRoutes(app, { repos, registry });
  registerSystemRoutes(app, { repos });
  registerProjectRoutes(app, { repos, diffWatcher, singleRunner, multiOrchestrator });
  registerTaskRoutes(app, {
    repos,
    eventBus,
    diffWatcher,
    singleRunner,
    multiOrchestrator,
    teamBoardRouter,
    handoffService,
    reportGenerator,
    patchesDir: deps.patchesDir,
  });

  app.get('/api/tasks/:id/events', (c) => {
    const taskId = c.req.param('id');
    const afterSeqRaw = c.req.query('afterSeq') ?? '0';

    // afterSeq 必须是合法非负整数；这里先做纯数字校验，避免 Number('abc') 变成 NaN。
    if (!/^\d+$/.test(afterSeqRaw)) {
      return c.json({ error: 'invalid_after_seq', message: 'afterSeq 必须为非负整数' }, 400);
    }
    const afterSeq = Number(afterSeqRaw);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      return c.json({ error: 'invalid_after_seq', message: 'afterSeq 必须为非负整数' }, 400);
    }

    if (repos.getTask(taskId) === undefined) {
      return c.json({ error: 'task_not_found', message: `任务 ${taskId} 不存在` }, 404);
    }

    return streamSSE(c, async (stream) => {
      /**
       * 断线重连竞态保护设计（为什么按这个顺序）：
       * 1. 先订阅 EventBus 并暂存实时事件到 buffer；
       * 2. 再查数据库补拉 `seq > afterSeq` 的历史事件；
       * 3. 最后把 buffer 中 `seq > lastSentSeq` 的事件按序去重刷出，再切换到实时直写。
       *
       * 这样无论事件发生在“订阅之前 / 订阅与补拉之间 / 补拉之后”，都只会被投递一次：
       * - 补拉之前的事件由历史查询覆盖；
       * - 订阅与补拉之间的事件若同时出现在历史和 buffer，会用 lastSentSeq 去重；
       * - 补拉之后的事件直接实时写出。
       */
      const buffer: NormalizedEvent[] = [];
      let lastSentSeq = afterSeq;
      let flushed = false;
      // 串行化所有 SSE 写操作，保证多事件按 seq 顺序写入底层流。
      let writeChain: Promise<void> = Promise.resolve();

      const enqueueEvent = (event: NormalizedEvent) => {
        writeChain = writeChain
          .then(async () => {
            await stream.writeSSE({
              id: String(event.seq),
              event: event.type,
              data: JSON.stringify(event),
            });
          })
          .catch((error: unknown) => {
            console.error('[daemon] 写入 SSE 事件失败:', error);
          });
      };

      const unsubscribe = eventBus.subscribe(taskId, (event) => {
        if (!flushed) {
          buffer.push(event);
          return;
        }
        if (event.seq > lastSentSeq) {
          lastSentSeq = event.seq;
          enqueueEvent(event);
        }
      });

      // 心跳帧用 SSE 注释行，既保活又不产生会被前端解析成事件的 data 字段。
      const heartbeat = setInterval(() => {
        writeChain = writeChain
          .then(async () => {
            await stream.write(': heartbeat\n\n');
          })
          .catch((error: unknown) => {
            console.error('[daemon] 写入 SSE 心跳失败:', error);
          });
      }, heartbeatIntervalMs);
      heartbeat.unref?.();

      const aborted = new Promise<void>((resolve) => {
        stream.onAbort(() => {
          // 连接关闭立即清理定时器与退订，杜绝定时器与监听器泄漏。
          clearInterval(heartbeat);
          unsubscribe();
          resolve();
        });
      });

      // 立即写出首帧 SSE 注释，强制刷新 HTTP 响应头（经 Vite 代理时确保前端 onopen 毫秒级触发）。
      writeChain = writeChain
        .then(async () => {
          await stream.write(': connected\n\n');
        })
        .catch((error: unknown) => {
          console.error('[daemon] 写入 SSE 建连首帧失败:', error);
        });

      // 第 2 步：补拉历史增量。
      const history = repos.listEventsAfter(taskId, afterSeq);
      for (const event of history) {
        if (event.seq > lastSentSeq) {
          lastSentSeq = event.seq;
          enqueueEvent(event);
        }
      }

      // 第 3 步：刷出订阅缓冲中的实时事件；按 seq 排序并去重后切换到实时直写。
      const pending = buffer
        .filter((event) => event.seq > lastSentSeq)
        .sort((a, b) => a.seq - b.seq);
      const seenSeq = new Set<number>();
      for (const event of pending) {
        if (seenSeq.has(event.seq)) continue;
        seenSeq.add(event.seq);
        lastSentSeq = event.seq;
        enqueueEvent(event);
      }
      flushed = true;

      await aborted;
    });
  });

  const highSignalEventSet = new Set<string>(HIGH_SIGNAL_EVENT_TYPES);

  // 全局高信号事件流：仅广播跨任务状态变化、审批、限流与验收完成等低频关键事件。
  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      let writeChain: Promise<void> = Promise.resolve();

      const enqueueGlobalEvent = (event: NormalizedEvent) => {
        writeChain = writeChain
          .then(async () => {
            await stream.writeSSE({
              id: `${event.taskId}:${event.seq}`,
              event: event.type,
              data: JSON.stringify(event),
            });
          })
          .catch((error: unknown) => {
            console.error('[daemon] 写入全局 SSE 事件失败:', error);
          });
      };

      const unsubscribe = eventBus.subscribeAll((event) => {
        if (!highSignalEventSet.has(event.type)) return;
        // 群聊消息仅在显式 @human 时才走全局高信号 SSE，防止成员互聊噪音污染全局流。
        if (event.type === 'board.message') {
          const msg = event.payload?.message as { mentions?: unknown } | undefined;
          const mentions = Array.isArray(msg?.mentions) ? msg.mentions : [];
          if (!mentions.includes('human')) return;
        }
        enqueueGlobalEvent(event);
      });

      const heartbeat = setInterval(() => {
        writeChain = writeChain
          .then(async () => {
            await stream.write(': heartbeat\n\n');
          })
          .catch((error: unknown) => {
            console.error('[daemon] 写入全局 SSE 心跳失败:', error);
          });
      }, heartbeatIntervalMs);
      heartbeat.unref?.();

      const aborted = new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(heartbeat);
          unsubscribe();
          resolve();
        });
      });

      writeChain = writeChain
        .then(async () => {
          await stream.write(': connected\n\n');
        })
        .catch((error: unknown) => {
          console.error('[daemon] 写入全局 SSE 建连首帧失败:', error);
        });

      await aborted;
    });
  });

  return app;
}

/**
 * 启动本地 Daemon 服务。
 *
 * 不变量：
 * - 仅监听 `127.0.0.1`，绝不绑定公网地址；
 * - 返回 `registerCleanup` 供后续切片（进程管理、diff 监听等）注册退出清理钩子。
 */
export async function startDaemonServer(options: DaemonServerOptions = {}): Promise<DaemonServerHandle> {
  const db = openDatabase(options.dbPath);
  const repos = new CrewRepositories(db);
  const eventBus = new TaskEventBus(repos);
  const processManager = new ProcessManager();
  const registry = new EngineRegistry(processManager);
  const diffWatcher = new DiffWatcherManager(eventBus);
  const singleRunner = new SingleAgentRunner({ repos, eventBus, registry, processManager, diffWatcher });
  const dagScheduler = new DagScheduler({ repos, eventBus, registry, processManager, diffWatcher });
  const reviewRunner = new ReviewRunner({ repos, eventBus, registry, processManager });
  // 默认由 MultiAgentOrchestrator 创建并接管 bossPlanner，使 Plan 批准后自动进入执行闭环。
  const multiOrchestrator = new MultiAgentOrchestrator({
    repos,
    eventBus,
    registry,
    processManager,
    diffWatcher,
    dagScheduler,
    reviewRunner,
  });
  const bossPlanner = multiOrchestrator.bossPlanner;
  const teamBoardRouter = new TeamBoardRouter({
    repos,
    eventBus,
    registry,
    processManager,
    diffWatcher,
    multiOrchestrator,
  });
  const handoffService = new HandoffService({
    repos,
    eventBus,
    registry,
    processManager,
    singleRunner,
    multiOrchestrator,
    fallbackDelayMs: options.fallbackDelayMs,
  });
  const reportGenerator = new ReportGenerator({
    repos,
    eventBus,
    registry,
    reportsDir: options.reportsDir,
  });
  const cleanupFns: Array<() => Promise<void> | void> = [];

  const app = createDaemonApp({
    db,
    repos,
    eventBus,
    processManager,
    registry,
    diffWatcher,
    singleRunner,
    bossPlanner,
    dagScheduler,
    reviewRunner,
    multiOrchestrator,
    teamBoardRouter,
    handoffService,
    reportGenerator,
    reportsDir: options.reportsDir,
    patchesDir: options.patchesDir,
    fallbackDelayMs: options.fallbackDelayMs,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
  });

  const configuredPort = options.port ?? Number(process.env.CREWDESK_PORT ?? String(DEFAULT_PORT));
  if (!Number.isInteger(configuredPort) || configuredPort < 0) {
    db.close();
    throw new Error(`非法端口号: ${process.env.CREWDESK_PORT ?? String(DEFAULT_PORT)}`);
  }

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    // hostname 硬编码为 127.0.0.1：即使后续误改选项，也无法把服务暴露到局域网。
    const instance = serve(
      { fetch: app.fetch, hostname: '127.0.0.1', port: configuredPort },
      () => resolve(instance),
    );
    instance.on('error', reject);
  });

  const address = server.address();
  const port = typeof address === 'object' && address !== null && 'port' in address
    ? address.port
    : configuredPort;
  teamBoardRouter.setBoardBaseUrl(`http://127.0.0.1:${port}`);

  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;

    // 先执行各切片注册的清理钩子（如回收子进程），再关 HTTP 与数据库。
    for (const fn of cleanupFns) {
      await fn();
    }

    await new Promise<void>((resolve, reject) => {
      const onClose = () => {
        server.removeListener('error', onError);
        resolve();
      };
      const onError = (error: Error) => {
        server.removeListener('close', onClose);
        reject(error);
      };
      server.once('close', onClose);
      server.once('error', onError);
      server.close();
    });

    db.close();
  };

  const registerCleanup = (fn: () => Promise<void> | void): void => {
    cleanupFns.push(fn);
  };

  // 退出清理顺序：先清理自动切换定时器，再中止编排层，再回收子进程组，最后关闭文件监听器。
  registerCleanup(() => handoffService.dispose());
  registerCleanup(() => singleRunner.stopAll());
  registerCleanup(() => bossPlanner.stopAll());
  registerCleanup(() => multiOrchestrator.stopAll());
  registerCleanup(() => teamBoardRouter.stopAll());
  registerCleanup(() => processManager.killAll());
  registerCleanup(() => diffWatcher.closeAll());

  return {
    app,
    server,
    db,
    repos,
    eventBus,
    processManager,
    registry,
    diffWatcher,
    singleRunner,
    bossPlanner,
    multiOrchestrator,
    teamBoardRouter,
    handoffService,
    reportGenerator,
    port,
    close,
    registerCleanup,
  };
}
