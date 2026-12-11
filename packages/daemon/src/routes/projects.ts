import fs from 'node:fs';
import path from 'node:path';

import {
  CreateProjectRequestSchema,
  PruneWorktreeRequestSchema,
  UpdateProjectRequestSchema,
  parseOrThrow,
  type CrewRoleTemplate,
  type SecondaryRepo,
} from '@crewdesk/shared';
import type { Hono } from 'hono';

import type { CrewRepositories } from '../db/repositories.js';
import { cleanupNonGitBaseline, type DiffWatcherManager } from '../git/diffWatcher.js';
import { inspectProjectGit, pruneProjectCrewWorktree } from '../git/projectGitInfo.js';
import { cleanupTaskWorktree, detectGitRepo, TargetDirectoryError } from '../git/worktreeManager.js';
import type { MultiAgentOrchestrator } from '../orchestrator/multiOrchestrator.js';
import type { SingleAgentRunner } from '../orchestrator/singleRunner.js';

export interface ProjectRouteDeps {
  repos: CrewRepositories;
  diffWatcher: DiffWatcherManager;
  singleRunner: SingleAgentRunner;
  multiOrchestrator: MultiAgentOrchestrator;
}

async function normalizeAndValidateSecondaryRepos(
  primaryRoot: string,
  secondaryRepos: readonly SecondaryRepo[],
): Promise<SecondaryRepo[]> {
  const normalizedPrimary = path.resolve(primaryRoot);
  const seenAliases = new Set<string>(['primary']);
  const seenPaths = new Set<string>([normalizedPrimary]);
  const validated: SecondaryRepo[] = [];

  for (const item of secondaryRepos) {
    const alias = item.alias.trim();
    if (alias.length === 0 || seenAliases.has(alias)) {
      throw new Error(`次仓库别名 "${item.alias}" 冲突或不可用（不得为空、重复或命名为 primary）`);
    }
    const resolved = path.resolve(item.rootPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new TargetDirectoryError(resolved);
    }
    if (seenPaths.has(resolved)) {
      throw new Error(`次仓库目录重复或与主仓库相同: ${resolved}`);
    }
    seenAliases.add(alias);
    seenPaths.add(resolved);

    const detected = await detectGitRepo(resolved);
    validated.push({
      id: item.id,
      alias,
      rootPath: resolved,
      isGitRepo: detected.isGitRepo,
    });
  }

  return validated;
}

const RESERVED_HANDLES = new Set(['human', 'all', 'system']);

function normalizeAndValidateRoleTemplates(
  templates: readonly CrewRoleTemplate[],
  secondaryRepos: readonly SecondaryRepo[],
): CrewRoleTemplate[] {
  const validAliases = new Set<string>(['primary', ...secondaryRepos.map((r) => r.alias)]);
  const seenHandles = new Set<string>();
  const normalized: CrewRoleTemplate[] = [];

  for (const tpl of templates) {
    const handle = tpl.handle.trim();
    const lower = handle.toLowerCase();
    if (RESERVED_HANDLES.has(lower)) {
      throw new Error(`角色代号 "@${handle}" 为系统保留名称，请换用其他代号`);
    }
    if (seenHandles.has(lower)) {
      throw new Error(`角色代号 "@${handle}" 在项目内重复（大小写不敏感）`);
    }
    seenHandles.add(lower);

    const repoAlias = tpl.repoAlias.trim() || 'primary';
    if (!validAliases.has(repoAlias)) {
      throw new Error(`角色 "@${handle}" 绑定的仓库别名 "${repoAlias}" 未在项目中配置`);
    }

    normalized.push({
      ...tpl,
      handle,
      displayName: tpl.displayName.trim(),
      repoAlias,
      skillPaths: tpl.skillPaths.map((p) => p.trim()).filter((p) => p.length > 0),
    });
  }

  return normalized;
}

/**
 * 项目文件夹管理路由（/api/projects）。
 *
 * 安全边界：
 * - 删除项目仅清理 CrewDesk 数据库记录与（可选的）CrewDesk 自建 Worktree，
 *   绝不删改用户在磁盘上的项目源码目录。
 */
export function registerProjectRoutes(app: Hono, deps: ProjectRouteDeps): void {
  const { repos, diffWatcher, singleRunner, multiOrchestrator } = deps;

  app.get('/api/projects', (c) => {
    return c.json({ projects: repos.listProjects() });
  });

  app.post('/api/projects', async (c) => {
    const req = parseOrThrow(CreateProjectRequestSchema, await c.req.json(), 'CreateProjectRequest');
    const resolvedPath = path.resolve(req.rootPath);
    const detection = await detectGitRepo(resolvedPath);
    const existing = repos.getProjectByRootPath(resolvedPath);

    let project = repos.ensureProject({
      rootPath: resolvedPath,
      isGitRepo: detection.isGitRepo,
      name: req.name,
    });

    if (req.secondaryRepos !== undefined || req.worktreeIsolationMode !== undefined) {
      let normalizedSecondary: SecondaryRepo[] | undefined;
      if (req.secondaryRepos !== undefined) {
        try {
          normalizedSecondary = await normalizeAndValidateSecondaryRepos(
            resolvedPath,
            req.secondaryRepos,
          );
        } catch (error) {
          if (error instanceof TargetDirectoryError) throw error;
          return c.json(
            { error: 'bad_request', message: error instanceof Error ? error.message : String(error) },
            400,
          );
        }
      }
      project =
        repos.updateProject(project.id, {
          ...(normalizedSecondary === undefined ? {} : { secondaryRepos: normalizedSecondary }),
          ...(req.worktreeIsolationMode === undefined
            ? {}
            : { worktreeIsolationMode: req.worktreeIsolationMode }),
          updatedAt: Date.now(),
        }) ?? project;
    }

    return c.json({ project }, existing === undefined ? 201 : 200);
  });

  app.patch('/api/projects/:id', async (c) => {
    const projectId = c.req.param('id');
    const existing = repos.getProject(projectId);
    if (existing === undefined) {
      return c.json({ error: 'project_not_found', message: `项目 ${projectId} 不存在` }, 404);
    }

    const req = parseOrThrow(UpdateProjectRequestSchema, await c.req.json(), 'UpdateProjectRequest');
    let normalizedSecondary: SecondaryRepo[] | undefined;
    if (req.secondaryRepos !== undefined) {
      try {
        normalizedSecondary = await normalizeAndValidateSecondaryRepos(
          existing.rootPath,
          req.secondaryRepos,
        );
      } catch (error) {
        if (error instanceof TargetDirectoryError) throw error;
        return c.json(
          { error: 'bad_request', message: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }

    let normalizedRoleTemplates: CrewRoleTemplate[] | undefined;
    if (req.roleTemplates !== undefined) {
      try {
        normalizedRoleTemplates = normalizeAndValidateRoleTemplates(
          req.roleTemplates,
          normalizedSecondary ?? existing.secondaryRepos ?? [],
        );
      } catch (error) {
        return c.json(
          { error: 'bad_request', message: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    }

    const updated = repos.updateProject(projectId, {
      ...(req.name === undefined ? {} : { name: req.name.trim() }),
      ...(req.pinned === undefined ? {} : { pinned: req.pinned }),
      ...(req.worktreeHooks === undefined ? {} : { worktreeHooks: req.worktreeHooks }),
      ...(normalizedSecondary === undefined ? {} : { secondaryRepos: normalizedSecondary }),
      ...(req.worktreeIsolationMode === undefined
        ? {}
        : { worktreeIsolationMode: req.worktreeIsolationMode }),
      ...(normalizedRoleTemplates === undefined ? {} : { roleTemplates: normalizedRoleTemplates }),
      updatedAt: Date.now(),
    });

    return c.json({ project: updated ?? existing });
  });

  app.delete('/api/projects/:id', async (c) => {
    const projectId = c.req.param('id');
    const project = repos.getProject(projectId);
    if (project === undefined) {
      return c.json({ error: 'project_not_found', message: `项目 ${projectId} 不存在` }, 404);
    }

    const cleanupWorktrees = (c.req.query('cleanupWorktrees') ?? 'true') === 'true';
    const tasks = repos.listTasksByProject(projectId);

    for (const task of tasks) {
      await singleRunner.stopTask(task.id);
      await multiOrchestrator.stopTask(task.id);
      diffWatcher.unwatchTask(task.id);
      if (cleanupWorktrees && task.isGitRepo) {
        await cleanupTaskWorktree(task);
      }
      if (!task.isGitRepo) {
        cleanupNonGitBaseline(task.id);
      }
    }

    repos.deleteProject(projectId);
    return c.json({ ok: true, deletedTaskCount: tasks.length });
  });

  app.get('/api/projects/:id/git', async (c) => {
    const projectId = c.req.param('id');
    const project = repos.getProject(projectId);
    if (project === undefined) {
      return c.json({ error: 'project_not_found', message: `项目 ${projectId} 不存在` }, 404);
    }

    const tasks = repos.listTasksByProject(projectId);
    const info = await inspectProjectGit(project, tasks);
    if (info.isGitRepo !== project.isGitRepo) {
      repos.updateProject(projectId, { isGitRepo: info.isGitRepo, updatedAt: Date.now() });
    }
    return c.json({ git: info });
  });

  app.post('/api/projects/:id/worktrees/prune', async (c) => {
    const projectId = c.req.param('id');
    const project = repos.getProject(projectId);
    if (project === undefined) {
      return c.json({ error: 'project_not_found', message: `项目 ${projectId} 不存在` }, 404);
    }

    const req = parseOrThrow(PruneWorktreeRequestSchema, await c.req.json(), 'PruneWorktreeRequest');
    const result = await pruneProjectCrewWorktree(
      { repos, diffWatcher },
      project,
      req.worktreePath,
      req.deleteBranch,
    );
    return c.json({ ok: true, ...result });
  });
}
