import { startDaemonServer } from './server.js';

/**
 * Daemon 启动入口。
 *
 * 为什么优雅关闭要幂等：
 * - SIGINT 与 SIGTERM 可能几乎同时到达，甚至同一个信号重复触发；
 * - 若不加 `shuttingDown` 守卫，`close()` 会被并发执行多次，导致数据库被重复关闭、
 *   清理钩子被重复执行，甚至掩盖真实退出码。
 */
async function main(): Promise<void> {
  const { port, close } = await startDaemonServer();

  // 安全边界：本服务永远只监听回环地址，日志也明确写出，避免运维误判为公网可访问。
  console.log(`[crewdesk-daemon] 已启动，仅监听 http://127.0.0.1:${port}`);

  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`[crewdesk-daemon] 收到 ${signal}，开始优雅关闭...`);
    try {
      await close();
      console.log('[crewdesk-daemon] 已优雅关闭');
      process.exit(0);
    } catch (error) {
      console.error('[crewdesk-daemon] 关闭过程中出错:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((error: unknown) => {
  console.error('[crewdesk-daemon] 启动失败:', error);
  process.exit(1);
});
