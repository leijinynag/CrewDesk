import path from 'node:path';

import type { Project } from '@crewdesk/shared';

export interface ResolvedRepoTarget {
  alias: string;
  rootPath: string;
  isGitRepo: boolean;
}

/**
 * 解析子任务或成员在项目内的目标仓库路径。
 *
 * - `'primary'` 或未传：落到项目主仓库（或任务的 `fallbackTargetDir`）；
 * - 其他别名：查找 `project.secondaryRepos` 中匹配的 `alias` 或 `id`；未命中时报错而非静默写错目录。
 */
export function resolveRepoTarget(
  project: Project | undefined,
  fallbackTargetDir: string,
  repoAlias = 'primary',
): ResolvedRepoTarget {
  const normalizedAlias = repoAlias.trim() || 'primary';
  const primaryRoot = path.resolve(project?.rootPath ?? fallbackTargetDir);

  if (normalizedAlias === 'primary' || project === undefined) {
    return {
      alias: 'primary',
      rootPath: primaryRoot,
      isGitRepo: project?.isGitRepo ?? false,
    };
  }

  const secondary = (project.secondaryRepos ?? []).find(
    (item) => item.alias === normalizedAlias || item.id === normalizedAlias,
  );
  if (secondary === undefined) {
    throw new Error(`项目 ${project.name} 未配置名为 "${normalizedAlias}" 的次仓库`);
  }

  return {
    alias: secondary.alias,
    rootPath: path.resolve(secondary.rootPath),
    isGitRepo: secondary.isGitRepo,
  };
}

export interface WaveRepoDescriptor {
  key: string;
  repoRoot: string;
  isGitRepo: boolean;
}

/**
 * 判断同一波次内的哪些任务必须启用临时子 Worktree 隔离。
 *
 * 不变量（按设计决策）：
 * - 只有当同一时刻、同一个 Git 仓库存在 >= 2 个活跃写任务时，才返回 `true` 并触发子 Worktree + 三方合并；
 * - 跨仓库并发（如 `@frontend` 写 repo A、`@backend` 写 repo B）或同仓库只有 1 个任务时返回 `false`，零合并摩擦。
 */
export function shouldIsolateWaveWorkers(
  items: readonly WaveRepoDescriptor[],
): Map<string, boolean> {
  const repoCounts = new Map<string, number>();
  for (const item of items) {
    const normalized = path.resolve(item.repoRoot);
    repoCounts.set(normalized, (repoCounts.get(normalized) ?? 0) + 1);
  }

  const result = new Map<string, boolean>();
  for (const item of items) {
    const normalized = path.resolve(item.repoRoot);
    const count = repoCounts.get(normalized) ?? 0;
    result.set(item.key, item.isGitRepo && count >= 2);
  }
  return result;
}

/**
 * 运行期仓库并发计数器：同时服务工作流 Wave 调度与阶段 2 群聊按需并发写控制。
 */
export class RepoConcurrencyGuard {
  private readonly activeCounts = new Map<string, number>();

  acquire(repoRoot: string): number {
    const normalized = path.resolve(repoRoot);
    const next = (this.activeCounts.get(normalized) ?? 0) + 1;
    this.activeCounts.set(normalized, next);
    return next;
  }

  release(repoRoot: string): number {
    const normalized = path.resolve(repoRoot);
    const current = this.activeCounts.get(normalized) ?? 0;
    const next = Math.max(0, current - 1);
    if (next === 0) {
      this.activeCounts.delete(normalized);
    } else {
      this.activeCounts.set(normalized, next);
    }
    return next;
  }

  activeCount(repoRoot: string): number {
    return this.activeCounts.get(path.resolve(repoRoot)) ?? 0;
  }

  /**
   * 判定新入场的写任务是否需要隔离：若同一仓库已有其他活跃写任务（或同批并发数 >= 2），返回 true。
   */
  needsIsolation(repoRoot: string, isGitRepo: boolean, plannedConcurrency = 1): boolean {
    if (!isGitRepo) return false;
    return plannedConcurrency >= 2 || this.activeCount(repoRoot) >= 1;
  }
}
