import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { registerSystemRoutes } from '../../routes/system.js';
import { DirectoryPickerError, pickNativeDirectory } from '../directoryPicker.js';

describe('pickNativeDirectory 与系统目录选择路由', () => {
  it('macOS 正常选中目录时返回规范化绝对路径', async () => {
    const res = await pickNativeDirectory({
      platform: 'darwin',
      exec: async () => ({ stdout: '/Users/demo/project/\n', stderr: '' }),
    });

    expect(res).toEqual({ canceled: false, path: '/Users/demo/project' });
  });

  it('macOS 用户取消对话框（-128）时返回 canceled=true 且不抛错', async () => {
    const res = await pickNativeDirectory({
      platform: 'darwin',
      exec: async () => {
        const err = Object.assign(new Error('Command failed'), {
          code: 1,
          stderr: 'execution error: User canceled. (-128)\n',
        });
        throw err;
      },
    });

    expect(res).toEqual({ canceled: true, path: null });
  });

  it('缺少弹窗工具或权限异常时抛出 DirectoryPickerError', async () => {
    await expect(
      pickNativeDirectory({
        platform: 'linux',
        exec: async () => {
          throw new Error('spawn zenity ENOENT');
        },
      }),
    ).rejects.toThrow(DirectoryPickerError);
  });

  it('POST /api/system/pick-directory 经 Zod 校验返回结构化响应', async () => {
    const app = new Hono();
    registerSystemRoutes(app, {
      pickDirectory: async () => ({ canceled: false, path: '/tmp/crewdesk-demo' }),
    });

    const response = await app.request('/api/system/pick-directory', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ canceled: false, path: '/tmp/crewdesk-demo' });
  });
});
