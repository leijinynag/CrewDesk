import {
  ExternalAppsResponseSchema,
  OpenExternalRequestSchema,
  OpenExternalResponseSchema,
  PickDirectoryResponseSchema,
  parseOrThrow,
} from '@crewdesk/shared';
import type { Hono } from 'hono';

import type { CrewRepositories } from '../db/repositories.js';
import { pickNativeDirectory } from '../system/directoryPicker.js';
import { detectExternalApps, openPathInExternalApp } from '../system/externalOpener.js';

export interface SystemRouteDeps {
  repos?: CrewRepositories;
  pickDirectory?: typeof pickNativeDirectory;
  detectApps?: typeof detectExternalApps;
  openExternal?: typeof openPathInExternalApp;
}

function collectAllowedRoots(repos: CrewRepositories | undefined): string[] {
  if (repos === undefined) return [];
  const roots = new Set<string>();
  for (const project of repos.listProjects()) {
    roots.add(project.rootPath);
  }
  for (const task of repos.listTasks()) {
    roots.add(task.targetDir);
    if (task.worktreePath !== null) {
      roots.add(task.worktreePath);
    }
  }
  return [...roots];
}

/** 系统能力路由（例如唤起本机原生目录选择器、本机已安装编辑器/终端探测与外部直达）。 */
export function registerSystemRoutes(app: Hono, deps: SystemRouteDeps = {}): void {
  const picker = deps.pickDirectory ?? pickNativeDirectory;
  const detectApps = deps.detectApps ?? detectExternalApps;
  const openExternal = deps.openExternal ?? openPathInExternalApp;

  app.post('/api/system/pick-directory', async (c) => {
    const result = await picker();
    return c.json(parseOrThrow(PickDirectoryResponseSchema, result, 'PickDirectoryResponse'));
  });

  app.get('/api/system/external-apps', async (c) => {
    const apps = await detectApps();
    return c.json(parseOrThrow(ExternalAppsResponseSchema, { apps }, 'ExternalAppsResponse'));
  });

  app.post('/api/system/open-external', async (c) => {
    const raw: unknown = await c.req.json();
    const req = parseOrThrow(OpenExternalRequestSchema, raw, 'OpenExternalRequest');
    const allowedRoots = collectAllowedRoots(deps.repos);
    const result = await openExternal(req, allowedRoots);
    return c.json(parseOrThrow(OpenExternalResponseSchema, result, 'OpenExternalResponse'));
  });
}
