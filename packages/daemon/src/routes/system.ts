import { PickDirectoryResponseSchema, parseOrThrow } from '@crewdesk/shared';
import type { Hono } from 'hono';

import { pickNativeDirectory } from '../system/directoryPicker.js';

export interface SystemRouteDeps {
  pickDirectory?: typeof pickNativeDirectory;
}

/** 系统能力路由（例如唤起本机原生目录选择器）。 */
export function registerSystemRoutes(app: Hono, deps: SystemRouteDeps = {}): void {
  const picker = deps.pickDirectory ?? pickNativeDirectory;

  app.post('/api/system/pick-directory', async (c) => {
    const result = await picker();
    return c.json(parseOrThrow(PickDirectoryResponseSchema, result, 'PickDirectoryResponse'));
  });
}
