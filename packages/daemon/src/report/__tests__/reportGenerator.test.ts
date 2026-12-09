import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { GenerateReportResponse, Task } from '@crewdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentAdapter, AgentRunOptions, AgentRunResult, ProbeResult } from '../../adapters/base.js';
import { startDaemonServer, type DaemonServerHandle } from '../../server.js';

class MockAiAdapter implements AgentAdapter {
  readonly adapterType = 'claude' as const;
  responseText = '';
  shouldFail = false;

  async run(_options: AgentRunOptions): Promise<AgentRunResult> {
    if (this.shouldFail) {
      return { finalText: '', exitCode: 1, aborted: false, quotaExceeded: false, errorMessage: 'boom' };
    }
    return {
      finalText: this.responseText,
      exitCode: 0,
      aborted: false,
      quotaExceeded: false,
    };
  }

  async probe(): Promise<ProbeResult> {
    return { available: true, version: 'mock-1.0' };
  }
}

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempRepo(): string {
  const dir = makeTempDir('crewdesk-report-repo-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

async function createServer(reportsDir: string): Promise<DaemonServerHandle> {
  const handle = await startDaemonServer({
    port: 0,
    dbPath: ':memory:',
    reportsDir,
    heartbeatIntervalMs: 60_000,
  });
  handles.push(handle);
  for (const engine of handle.repos.listEngines()) {
    handle.repos.updateEngineProbe(engine.id, 'available', 'mock-1.0');
  }
  return handle;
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

describe('ReportGenerator 离线单文件图文 HTML 报告', () => {
  it('生成零外部依赖单文件 HTML，包含内联 SVG、转义后 Diff、命令记录与 Handoff 轨迹', async () => {
    const repoDir = createTempRepo();
    const reportsDir = makeTempDir('crewdesk-reports-out-');
    const handle = await createServer(reportsDir);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'XSS<script>alert(1)</script> 报告验证',
        targetDir: repoDir,
        engineId: 'pi',
      }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    // 造出真实 worktree 改动（含 XSS 字符片段），验证确定性 Diff 与转义安全。
    writeFileSync(
      path.join(task.worktreePath!, 'index.ts'),
      'export const v = 2;\nexport const xss = "</script><img onerror=alert(1)>";\n',
      'utf8',
    );
    mkdirSync(path.join(task.worktreePath!, 'packages/web/src'), { recursive: true });
    writeFileSync(path.join(task.worktreePath!, 'packages/web/src/Card.ts'), 'export const card = 1;\n', 'utf8');

    handle.repos.createNode({
      id: 'node-boss-1',
      taskId: task.id,
      role: 'boss',
      title: 'Agy Boss',
      engineId: 'agy',
      model: null,
      sessionId: null,
      worktreePath: task.worktreePath,
      status: 'done',
      dependsOn: [],
      brief: '规划方案',
      round: 1,
      bubble: '规划完成',
      startedAt: 1000,
      endedAt: 2500,
    });
    handle.repos.appendEvent({
      taskId: task.id,
      nodeId: 'node-boss-1',
      agentId: 'agy',
      type: 'node.tool_call',
      summary: '执行命令 pnpm test',
      payload: { toolName: 'bash' },
    });
    handle.repos.appendEvent({
      taskId: task.id,
      nodeId: 'node-boss-1',
      agentId: 'agy',
      type: 'node.tool_result',
      summary: '执行命令 pnpm test 通过',
      payload: { isError: false },
    });
    handle.repos.updateTask(task.id, {
      reviewResult: { verdict: 'PASS', score: 9.5, summary: '结构清晰', issues: [] },
    });

    const getRes = await fetch(`${baseUrl}/api/tasks/${task.id}/report`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toContain('text/html');
    const html = await getRes.text();

    // 绝不含外部 CDN 脚本或外链样式。
    expect(html).not.toMatch(/<(?:script|link)[^>]+https?:\/\//i);
    // 包含两张内联 SVG 图表与真实 Diff 内容。
    expect(html).toContain('aria-label="Agent 协作与接管轨迹图"');
    expect(html).toContain('aria-label="模块改动分布图"');
    expect(html).toContain('packages/web/src/Card.ts');
    expect(html).toContain('export const v = 2;');
    expect(html).toContain('pnpm test');
    // 未转义的 <script>alert(1)</script> 绝不能原样出现。
    expect(html).not.toContain('XSS<script>alert(1)</script>');
    expect(html).toContain('XSS&lt;script&gt;alert(1)&lt;/script&gt;');

    const updatedTask = handle.repos.getTask(task.id);
    expect(updatedTask?.reportPath).toBeTruthy();
    expect(existsSync(updatedTask!.reportPath!)).toBe(true);
    expect(readFileSync(updatedTask!.reportPath!, 'utf8')).toBe(html);

    // 附件下载头测试。
    const dlRes = await fetch(`${baseUrl}/api/tasks/${task.id}/report?download=1`);
    expect(dlRes.headers.get('content-disposition')).toContain('attachment;');
  });

  it('POST /api/tasks/:id/report 支持 AI 语义增强并在 AI 异常或畸形输出时自动降级', async () => {
    const repoDir = createTempRepo();
    const reportsDir = makeTempDir('crewdesk-reports-ai-');
    const handle = await createServer(reportsDir);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    const aiAdapter = new MockAiAdapter();
    aiAdapter.responseText = JSON.stringify({
      executiveSummary: 'AI 解读：本次重构建模了登录态与单测。',
      designDecisions: ['使用 Zod 做边界校验'],
      moduleExplanations: [{ module: 'index.ts', summary: '导出版本常量', riskLevel: 'low' }],
      flowEdges: [{ from: 'a', to: 'b', label: 'calls' }],
      riskNotes: ['无重大回归风险'],
    });
    handle.registry.register(aiAdapter);

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'AI 增强测试', targetDir: repoDir, engineId: 'claude' }),
    });
    const { task } = (await createRes.json()) as { task: Task };

    const okRes = await fetch(`${baseUrl}/api/tasks/${task.id}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enhanceWithAi: true, force: true }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as GenerateReportResponse;
    expect(okBody.enhancedByAi).toBe(true);
    expect(readFileSync(okBody.reportPath, 'utf8')).toContain('AI 解读：本次重构建模了登录态与单测');

    // AI 返回非法 JSON 时自动降级为纯确定性报告，绝不报错 500。
    aiAdapter.responseText = 'not-a-json-response';
    const fallbackRes = await fetch(`${baseUrl}/api/tasks/${task.id}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enhanceWithAi: true, force: true }),
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackBody = (await fallbackRes.json()) as GenerateReportResponse;
    expect(fallbackBody.enhancedByAi).toBe(false);
    expect(readFileSync(fallbackBody.reportPath, 'utf8')).toContain('确定性采集模式');

    // 任务不存在时返回 404。
    const missingRes = await fetch(`${baseUrl}/api/tasks/missing-id/report`);
    expect(missingRes.status).toBe(404);
  });
});
