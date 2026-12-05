import type { AdapterType, EngineProfile } from '@crewdesk/shared';

import { probeBinary, type AgentAdapter } from './base.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { PiAdapter } from './pi.js';
import type { ProcessManager } from './processManager.js';

import type { CrewRepositories } from '../db/repositories.js';

/**
 * 引擎注册表。
 *
 * 默认注册 codex / pi / claude 三个本地 CLI 适配器；
 * agy / custom 通过 `register` 预留扩展口，避免后续新引擎侵入本类。
 */
export class EngineRegistry {
  private readonly adapters = new Map<AdapterType, AgentAdapter>();

  constructor(processManager: ProcessManager) {
    this.register(new CodexAdapter(processManager));
    this.register(new PiAdapter(processManager));
    this.register(new ClaudeAdapter(processManager));
  }

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.adapterType, adapter);
  }

  get(adapterType: AdapterType): AgentAdapter | undefined {
    return this.adapters.get(adapterType);
  }

  /**
   * 并发探测数据库中所有引擎的本机 CLI 可用性，并把状态写回数据库。
   *
   * 为什么探测结果要写回数据库而不是只返回内存值：
   * - 前端 `/api/engines` 读取的是 SQLite 持久化状态；
   * - 探测后写回，前端刷新即可看到最新 available/unavailable/version，无需再走一次探测。
   */
  async probeAll(repos: CrewRepositories): Promise<EngineProfile[]> {
    const engines = repos.listEngines();

    await Promise.all(
      engines.map(async (engine) => {
        const adapter = this.get(engine.adapterType);
        const result =
          adapter === undefined ? await probeBinary(engine.binaryPath) : await adapter.probe(engine.binaryPath);
        repos.updateEngineProbe(engine.id, result.available ? 'available' : 'unavailable', result.version);
      }),
    );

    return repos.listEngines();
  }
}
