import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startDaemonServer, type DaemonServerHandle } from '../../server.js';
import { extractSectionFromMarkdown } from '../planManager.js';
import { parseBossOutputWithMarkdown } from '../planParser.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h !== undefined) await h.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('PlanManager 与工程级 PLAN.md 解析', () => {
  it('parseBossOutputWithMarkdown 支持完整 Markdown + 末尾 crewdesk-manifest 提取与章节抽取', () => {
    const raw = `# 用户认证重构方案

## 背景与现状调研
当前鉴权模块缺少 refresh token 校验。

## 架构设计与接口契约
新增 POST /auth/refresh，返回新 accessToken。

## 分片详细设计

### w1: 后端刷新接口
新增 RefreshService 与路由校验，覆盖失效 token 边界。

### w2: 前端拦截器重试
Axios/Fetch 拦截 401 自动刷新。

\`\`\`json crewdesk-manifest
{
  "intent": "orchestrate",
  "skipReview": false,
  "goalSummary": "用户认证重构",
  "complexity": "medium",
  "architectureNotes": "后端提供 refresh 接口，前端无感续期",
  "subtasks": [
    {
      "id": "w1",
      "title": "后端刷新接口",
      "assignedRole": "codex",
      "repoAlias": "primary",
      "brief": "实现 refresh",
      "expectedFiles": ["src/auth.ts"],
      "dependsOn": [],
      "verifyCommands": ["pnpm test"]
    },
    {
      "id": "w2",
      "title": "前端拦截器重试",
      "assignedRole": "claude",
      "repoAlias": "frontend",
      "brief": "拦截 401",
      "expectedFiles": ["src/http.ts"],
      "dependsOn": ["w1"],
      "verifyCommands": ["pnpm test"]
    }
  ],
  "acceptanceCriteria": ["401 自动刷新成功"]
}
\`\`\`
`;

    const parsed = parseBossOutputWithMarkdown(raw, { forceOrchestrate: true });
    expect(parsed.plan.subtasks).toHaveLength(2);
    expect(parsed.plan.subtasks[1]?.repoAlias).toBe('frontend');
    expect(parsed.markdownContent).toContain('## 架构设计与接口契约');
    expect(parsed.markdownContent).not.toContain('crewdesk-manifest');

    const w1Section = extractSectionFromMarkdown(parsed.markdownContent, undefined, 'w1');
    expect(w1Section).toContain('新增 RefreshService');
    expect(w1Section).not.toContain('前端拦截器');
  });

  it('HTTP /api/tasks/:id/plans 支持多份 PLAN.md 编号创建、磁盘落盘与在线编辑同步', async () => {
    const repoDir = makeTempDir('crewdesk-plans-repo-');
    const handle = await startDaemonServer({ port: 0, dbPath: ':memory:', heartbeatIntervalMs: 60_000 });
    handles.push(handle);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '多Plan测试', targetDir: repoDir, engineId: 'pi' }),
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };

    // 创建 Plan #1 与 Plan #2
    const p1Res = await fetch(`${baseUrl}/api/tasks/${task.id}/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '初版方案',
        markdownContent: '# 初版方案\n\n内容 A',
      }),
    });
    expect(p1Res.status).toBe(201);
    const { plan: plan1 } = (await p1Res.json()) as {
      plan: { id: string; seq: number; markdownPath: string };
    };
    expect(plan1.seq).toBe(1);
    expect(existsSync(plan1.markdownPath)).toBe(true);
    expect(readFileSync(plan1.markdownPath, 'utf8')).toContain('内容 A');

    const p2Res = await fetch(`${baseUrl}/api/tasks/${task.id}/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '第二迭代方案',
        markdownContent: '# 第二迭代方案\n\n内容 B',
        setActive: true,
      }),
    });
    expect(p2Res.status).toBe(201);
    const { plan: plan2 } = (await p2Res.json()) as {
      plan: { id: string; seq: number; markdownPath: string };
    };
    expect(plan2.seq).toBe(2);

    // 在线编辑 Plan #2 同步覆盖磁盘文件
    const patchRes = await fetch(`${baseUrl}/api/tasks/${task.id}/plans/${plan2.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ markdownContent: '# 第二迭代方案\n\n人工修订内容 C', status: 'approved' }),
    });
    expect(patchRes.status).toBe(200);
    expect(readFileSync(plan2.markdownPath, 'utf8')).toContain('人工修订内容 C');

    const listRes = await fetch(`${baseUrl}/api/tasks/${task.id}/plans`);
    const { plans } = (await listRes.json()) as { plans: Array<{ seq: number; status: string }> };
    expect(plans.map((p) => p.seq)).toEqual([1, 2]);
    expect(plans[1]?.status).toBe('approved');

    // GET /api/tasks/:id 也一并返回 plans 与 activePlanId
    const detailRes = await fetch(`${baseUrl}/api/tasks/${task.id}`);
    const detail = (await detailRes.json()) as {
      task: { activePlanId?: string | null };
      plans?: Array<{ id: string }>;
    };
    expect(detail.task.activePlanId).toBe(plan2.id);
    expect(detail.plans).toHaveLength(2);
  });
});
