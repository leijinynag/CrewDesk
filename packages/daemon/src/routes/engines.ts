import type { Hono } from 'hono';

import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';

export interface EngineRouteDeps {
  repos: CrewRepositories;
  registry: EngineRegistry;
}

/** 引擎列表与探测路由。 */
export function registerEngineRoutes(app: Hono, deps: EngineRouteDeps): void {
  app.get('/api/engines', (c) => {
    return c.json({ engines: deps.repos.listEngines() });
  });

  app.post('/api/engines/probe', async (c) => {
    return c.json({ engines: await deps.registry.probeAll(deps.repos) });
  });
}
