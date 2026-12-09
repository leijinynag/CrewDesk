import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ReportAiEnrichmentSchema,
  type DiffFile,
  type DiffSnapshot,
  type GenerateReportResponse,
  type HandoffBundle,
  type NormalizedEvent,
  type ReportAiEnrichment,
  type Task,
  type TaskNode,
} from '@crewdesk/shared';

import type { EngineRegistry } from '../adapters/registry.js';
import type { CrewRepositories } from '../db/repositories.js';
import type { TaskEventBus } from '../events/eventBus.js';
import { computeDiffSnapshot } from '../git/diffWatcher.js';
import { shortTaskId } from '../git/worktreeManager.js';
import { TaskNotFoundError } from '../orchestrator/singleRunner.js';
import { renderCollaborationFlowSvg, renderModuleImpactSvg } from './svgDiagrams.js';

export interface ReportGeneratorDeps {
  repos: CrewRepositories;
  eventBus: TaskEventBus;
  registry: EngineRegistry;
  reportsDir?: string;
  aiTimeoutMs?: number;
}

export interface GenerateReportOptions {
  enhanceWithAi?: boolean;
  force?: boolean;
}

interface CommandCheckRecord {
  command: string;
  passed: boolean;
  summary: string;
}

const DEFAULT_AI_TIMEOUT_MS = 45_000;

/** 报告目录：优先测试/配置注入，其次 `CREWDESK_REPORTS_DIR`，默认 `~/.crewdesk/reports`。 */
export function resolveReportsDir(explicitDir?: string): string {
  return (
    explicitDir ??
    process.env.CREWDESK_REPORTS_DIR ??
    path.join(os.homedir(), '.crewdesk', 'reports')
  );
}

/** 严格 HTML 转义，防止任务标题或 Diff 内容包含 `<script>` 等标签破坏离线页面。 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

function formatDateTime(ts: number): string {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19);
}

/** 从事件流提炼执行过的命令与测试状态（用于确定性门禁区块展示）。 */
function extractCommandRecords(events: NormalizedEvent[]): CommandCheckRecord[] {
  const records: CommandCheckRecord[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.type !== 'node.tool_call') continue;
    const tool = typeof event.payload?.toolName === 'string' ? event.payload.toolName.toLowerCase() : '';
    const isCommand =
      tool === 'bash' ||
      tool === 'command_execution' ||
      tool === 'run_command' ||
      event.summary.startsWith('执行命令');
    if (!isCommand) continue;

    // 向后寻找同一节点的下一条 tool_result 作为该命令的收敛结果。
    let passed = true;
    let summary = '完成';
    for (let j = i + 1; j < events.length; j += 1) {
      const next = events[j]!;
      if (next.nodeId !== event.nodeId) continue;
      if (next.type === 'node.tool_result') {
        passed = next.payload?.isError !== true && !next.summary.includes('失败');
        summary = next.summary;
        break;
      }
      if (next.type === 'node.tool_call') break;
    }

    records.push({
      command: event.summary.replace(/^执行命令\s*/, ''),
      passed,
      summary,
    });
  }
  return records.slice(-16);
}

/** 从 AI 回复文本提取并严格校验 JSON，失败返回 null 交由上层优雅降级。 */
function parseEnrichmentJson(rawText: string): ReportAiEnrichment | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(rawText);
  const candidate = (fenced?.[1] ?? rawText).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    const checked = ReportAiEnrichmentSchema.safeParse(parsed);
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}

/** 渲染带 +/- 语法着色的单文件 Unified Diff 块。 */
function renderFileDiffHtml(file: DiffFile, index: number): string {
  const badgeClass =
    file.status === 'added' || file.status === 'untracked'
      ? 'badge-add'
      : file.status === 'deleted'
        ? 'badge-del'
        : 'badge-mod';

  const diffLines = file.unifiedDiff
    .split('\n')
    .map((line) => {
      const escaped = escapeHtml(line.length === 0 ? ' ' : line);
      if (line.startsWith('+++') || line.startsWith('---')) {
        return `<span class="diff-line diff-meta">${escaped}</span>`;
      }
      if (line.startsWith('@@')) {
        return `<span class="diff-line diff-hunk">${escaped}</span>`;
      }
      if (line.startsWith('+')) {
        return `<span class="diff-line diff-add">${escaped}</span>`;
      }
      if (line.startsWith('-')) {
        return `<span class="diff-line diff-del">${escaped}</span>`;
      }
      return `<span class="diff-line">${escaped}</span>`;
    })
    .join('\n');

  return [
    `<details class="diff-file" data-path="${escapeHtml(file.path.toLowerCase())}" ${index < 5 ? 'open' : ''}>`,
    '  <summary>',
    `    <span class="file-badge ${badgeClass}">${escapeHtml(file.status)}</span>`,
    `    <span class="file-path">${escapeHtml(file.path)}</span>`,
    `    <span class="file-stat"><span class="stat-add">+${file.additions}</span> <span class="stat-del">-${file.deletions}</span></span>`,
    '  </summary>',
    `  <pre class="diff-code"><code>${diffLines}</code></pre>`,
    '</details>',
  ].join('\n');
}

function assembleReportHtml(input: {
  task: Task;
  nodes: TaskNode[];
  diff: DiffSnapshot;
  handoffs: HandoffBundle[];
  commands: CommandCheckRecord[];
  enrichment: ReportAiEnrichment | null;
  generatedAt: number;
}): string {
  const { task, nodes, diff, handoffs, commands, enrichment, generatedAt } = input;
  const flowSvg = renderCollaborationFlowSvg(nodes, handoffs, task.reviewResult);
  const impactSvg = renderModuleImpactSvg(diff, enrichment);

  const totalDurationMs = nodes.reduce((acc, node) => {
    if (node.startedAt !== null && node.endedAt !== null) {
      return acc + Math.max(0, node.endedAt - node.startedAt);
    }
    return acc;
  }, 0);

  const executiveSummary =
    enrichment?.executiveSummary ??
    `任务「${task.title}」在 ${task.orchestrationMode === 'multi' ? '多 Agent 团队协作' : '单 Agent 直连'}模式下完成采集：共变更 ${diff.files.length} 个文件（+${diff.totalAdditions} / -${diff.totalDeletions}），经历 ${nodes.length} 个节点与 ${handoffs.length} 次引擎接管。`;

  const timelineRows = [...nodes]
    .sort((a, b) => a.round - b.round || (a.startedAt ?? 0) - (b.startedAt ?? 0))
    .map((node) => {
      const dur =
        node.startedAt !== null && node.endedAt !== null
          ? formatDurationMs(Math.max(0, node.endedAt - node.startedAt))
          : '—';
      return `<tr>
        <td>R${node.round}</td>
        <td><span class="pill pill-role">${escapeHtml(node.role)}</span></td>
        <td><strong>${escapeHtml(node.engineId)}</strong><div class="muted">${escapeHtml(node.title)}</div></td>
        <td><span class="pill pill-status-${escapeHtml(node.status)}">${escapeHtml(node.status)}</span></td>
        <td>${escapeHtml(dur)}</td>
        <td>${escapeHtml(node.bubble || '—')}</td>
      </tr>`;
    })
    .join('\n');

  const handoffHtml =
    handoffs.length === 0
      ? '<p class="muted">本次任务未发生额度限流或跨引擎接管。</p>'
      : `<ul class="list">${handoffs
          .map(
            (h) =>
              `<li><strong>${escapeHtml(h.fromEngineId)}</strong> → <strong>${escapeHtml(h.toEngineId ?? '导出快照')}</strong> <span class="muted">(${escapeHtml(formatDateTime(h.createdAt))})</span>：${escapeHtml(h.reason)}</li>`,
          )
          .join('')}</ul>`;

  const commandHtml =
    commands.length === 0
      ? '<p class="muted">事件流中未捕获到命令行执行记录。</p>'
      : `<ul class="list">${commands
          .map(
            (cmd) =>
              `<li><span class="pill ${cmd.passed ? 'pill-pass' : 'pill-fail'}">${cmd.passed ? 'PASS' : 'FAIL'}</span> <code>${escapeHtml(cmd.command)}</code> <span class="muted">${escapeHtml(cmd.summary)}</span></li>`,
          )
          .join('')}</ul>`;

  const reviewHtml =
    task.reviewResult === null
      ? '<p class="muted">无 Reviewer 审阅记录。</p>'
      : `<div class="review-box ${task.reviewResult.verdict === 'PASS' ? 'review-pass' : 'review-warn'}">
          <div class="review-head">
            <strong>${escapeHtml(task.reviewResult.verdict)}</strong>
            <span>评分：${task.reviewResult.score} / 10</span>
          </div>
          <p>${escapeHtml(task.reviewResult.summary)}</p>
          ${
            task.reviewResult.issues.length > 0
              ? `<ul class="list">${task.reviewResult.issues
                  .map(
                    (issue) =>
                      `<li><code>${escapeHtml(issue.path)}</code> [${escapeHtml(issue.severity)}]：${escapeHtml(issue.message)}</li>`,
                  )
                  .join('')}</ul>`
              : ''
          }
        </div>`;

  const decisionsHtml =
    enrichment !== null && enrichment.designDecisions.length > 0
      ? `<h3>核心设计决策</h3><ul class="list">${enrichment.designDecisions
          .map((d) => `<li>${escapeHtml(d)}</li>`)
          .join('')}</ul>`
      : '';

  const risksHtml =
    enrichment !== null && enrichment.riskNotes.length > 0
      ? `<h3>风险与关注点</h3><ul class="list">${enrichment.riskNotes
          .map((r) => `<li>${escapeHtml(r)}</li>`)
          .join('')}</ul>`
      : '';

  const diffFilesHtml =
    diff.files.length === 0
      ? '<p class="muted">当前工作区无文件差异。</p>'
      : diff.files.map((file, idx) => renderFileDiffHtml(file, idx)).join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CrewDesk 验收报告 · ${escapeHtml(task.title)}</title>
  <style>
    :root {
      --bg: #FBF6EC;
      --surface: #FFFDF8;
      --surface-alt: #EFE5D4;
      --ink: #2C211B;
      --muted: #78695E;
      --border: #3B2D26;
      --maroon: #7A1E2C;
      --gold: #F4C95D;
      --green: #2F7D4E;
      --red: #C83737;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      line-height: 1.55;
      padding: 24px 16px 48px;
    }
    .container { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    .hero {
      background: var(--maroon);
      color: var(--surface);
      border: 2px solid var(--border);
      border-radius: 10px;
      padding: 18px 22px;
      box-shadow: 4px 4px 0 var(--border);
    }
    .hero-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; }
    .hero h1 { margin: 0; font-size: 20px; font-weight: 800; }
    .hero-meta { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; opacity: 0.9; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .tag { display: inline-block; padding: 3px 9px; border-radius: 5px; background: var(--gold); color: var(--ink); font-size: 12px; font-weight: 800; border: 1.5px solid var(--border); }
    .grid-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
    .metric {
      background: var(--surface);
      border: 2px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      box-shadow: 2px 2px 0 var(--border);
    }
    .metric-label { font-size: 11px; color: var(--muted); font-weight: 700; text-transform: uppercase; }
    .metric-val { font-size: 22px; font-weight: 800; margin-top: 4px; font-family: ui-monospace, monospace; }
    .card {
      background: var(--surface);
      border: 2px solid var(--border);
      border-radius: 8px;
      padding: 16px 18px;
      box-shadow: 3px 3px 0 var(--border);
    }
    .card h2 { margin: 0 0 12px; font-size: 15px; font-weight: 800; border-left: 4px solid var(--maroon); padding-left: 8px; }
    .card h3 { margin: 14px 0 6px; font-size: 13px; font-weight: 800; color: var(--maroon); }
    .svg-wrap { overflow-x: auto; text-align: center; }
    .svg-wrap svg { max-width: 100%; height: auto; display: inline-block; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--surface-alt); vertical-align: top; }
    th { font-size: 11px; color: var(--muted); text-transform: uppercase; background: var(--bg); }
    .pill { display: inline-block; padding: 1px 7px; border-radius: 4px; font-size: 11px; font-weight: 700; border: 1px solid var(--border); background: var(--surface-alt); }
    .pill-pass, .pill-status-done { background: #E4F5EA; color: #1B5E38; border-color: #2F7D4E; }
    .pill-fail, .pill-status-failed, .pill-status-paused_quota { background: #FDE7E7; color: #9B2222; border-color: #C83737; }
    .muted { color: var(--muted); font-size: 12px; }
    .list { margin: 6px 0 0; padding-left: 18px; font-size: 13px; }
    .list li { margin-bottom: 5px; }
    .review-box { border: 2px solid var(--border); border-radius: 6px; padding: 12px; }
    .review-pass { background: #EEF8F1; border-color: var(--green); }
    .review-warn { background: #FEF3F2; border-color: var(--red); }
    .review-head { display: flex; justify-content: space-between; font-size: 14px; margin-bottom: 6px; }
    .diff-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
    .diff-filter { flex: 1; min-width: 200px; padding: 6px 10px; border: 2px solid var(--border); border-radius: 6px; background: #fff; font-size: 12px; }
    .btn { padding: 6px 11px; border: 2px solid var(--border); border-radius: 6px; background: var(--surface-alt); color: var(--ink); font-size: 12px; font-weight: 700; cursor: pointer; }
    .btn:hover { background: var(--gold); }
    .diff-file { border: 2px solid var(--border); border-radius: 6px; margin-bottom: 10px; overflow: hidden; background: #fff; }
    .diff-file summary { cursor: pointer; padding: 8px 12px; background: var(--bg); display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; list-style: none; }
    .diff-file summary::-webkit-details-marker { display: none; }
    .file-path { flex: 1; font-family: ui-monospace, monospace; word-break: break-all; }
    .file-badge { padding: 1px 6px; border-radius: 4px; font-size: 10px; text-transform: uppercase; border: 1px solid var(--border); }
    .badge-add { background: #E4F5EA; color: #1B5E38; }
    .badge-del { background: #FDE7E7; color: #9B2222; }
    .badge-mod { background: #FDF3D7; color: #92400E; }
    .stat-add { color: var(--green); font-family: ui-monospace, monospace; }
    .stat-del { color: var(--red); font-family: ui-monospace, monospace; }
    .diff-code { margin: 0; padding: 10px 0; overflow-x: auto; background: #1E1A17; color: #F7EFE4; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.45; }
    .diff-line { display: block; padding: 0 12px; white-space: pre; }
    .diff-add { background: rgba(47, 125, 78, 0.28); color: #BBF7D0; }
    .diff-del { background: rgba(200, 55, 55, 0.28); color: #FECACA; }
    .diff-hunk { color: #F4C95D; font-weight: 700; }
    .diff-meta { color: #A8998B; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--surface-alt); padding: 1px 5px; border-radius: 4px; font-size: 12px; }
  </style>
</head>
<body>
  <div class="container">
    <section class="hero">
      <div class="hero-top">
        <h1>CrewDesk 离线验收报告 · ${escapeHtml(task.title)}</h1>
        <span class="tag">${enrichment !== null ? '确定性采集 + AI 语义解读' : '确定性采集模式'}</span>
      </div>
      <div class="hero-meta">
        <span>任务 ID: ${escapeHtml(task.id)}</span>
        <span>模式: ${escapeHtml(task.orchestrationMode)}</span>
        <span>分支: ${escapeHtml(task.branchName ?? '非 Git 工作区')}</span>
        <span>生成时间: ${escapeHtml(formatDateTime(generatedAt))} UTC</span>
      </div>
    </section>

    <section class="grid-metrics">
      <div class="metric"><div class="metric-label">变更文件</div><div class="metric-val">${diff.files.length}</div></div>
      <div class="metric"><div class="metric-label">代码行统计</div><div class="metric-val"><span class="stat-add">+${diff.totalAdditions}</span> / <span class="stat-del">-${diff.totalDeletions}</span></div></div>
      <div class="metric"><div class="metric-label">执行节点 / 接管</div><div class="metric-val">${nodes.length} / ${handoffs.length}</div></div>
      <div class="metric"><div class="metric-label">累计节点耗时</div><div class="metric-val">${escapeHtml(formatDurationMs(totalDurationMs))}</div></div>
    </section>

    <section class="card">
      <h2>交付摘要与语义解读</h2>
      <p>${escapeHtml(executiveSummary)}</p>
      ${decisionsHtml}
      ${risksHtml}
    </section>

    <section class="card">
      <h2>Agent 协作与 Handoff 轨迹图</h2>
      <div class="svg-wrap">${flowSvg}</div>
    </section>

    <section class="card">
      <h2>模块改动分布图</h2>
      <div class="svg-wrap">${impactSvg}</div>
    </section>

    <section class="card">
      <h2>节点执行时间线与 Handoff 审计</h2>
      <table>
        <thead><tr><th>轮次</th><th>角色</th><th>引擎 / 节点</th><th>状态</th><th>耗时</th><th>末条状态</th></tr></thead>
        <tbody>${timelineRows || '<tr><td colspan="6" class="muted">暂无节点执行记录</td></tr>'}</tbody>
      </table>
      <h3>跨引擎 Handoff 记录</h3>
      ${handoffHtml}
    </section>

    <section class="card">
      <h2>Reviewer 审阅与命令门禁记录</h2>
      ${reviewHtml}
      <h3>命令行 / 测试执行摘要</h3>
      ${commandHtml}
    </section>

    <section class="card">
      <h2>确定性真实 Diff（共 ${diff.files.length} 个文件）</h2>
      <div class="diff-toolbar">
        <input id="diff-filter" class="diff-filter" type="search" placeholder="按文件路径过滤，例如 src/report..." />
        <button id="btn-expand" class="btn" type="button">全部展开</button>
        <button id="btn-collapse" class="btn" type="button">全部折叠</button>
      </div>
      <div id="diff-list">${diffFilesHtml}</div>
    </section>
  </div>
  <script>
    (function () {
      var filter = document.getElementById('diff-filter');
      var expandBtn = document.getElementById('btn-expand');
      var collapseBtn = document.getElementById('btn-collapse');
      var items = Array.prototype.slice.call(document.querySelectorAll('.diff-file'));
      if (filter) {
        filter.addEventListener('input', function () {
          var q = (filter.value || '').trim().toLowerCase();
          items.forEach(function (el) {
            var p = el.getAttribute('data-path') || '';
            el.style.display = (!q || p.indexOf(q) >= 0) ? '' : 'none';
          });
        });
      }
      if (expandBtn) {
        expandBtn.addEventListener('click', function () {
          items.forEach(function (el) { el.open = true; });
        });
      }
      if (collapseBtn) {
        collapseBtn.addEventListener('click', function () {
          items.forEach(function (el) { el.open = false; });
        });
      }
    })();
  </script>
</body>
</html>`;
}

/**
 * 离线单文件 HTML 验收报告生成器。
 *
 * 三段式管线：
 * 1. 确定性采集：真实 `git diff` / 非 Git 基线 diff、节点轨迹、Handoff、命令执行与 ReviewResult；
 * 2. 可选 AI 语义增强：45 秒限时结构化总结（任意异常均静默降级为纯确定性报告，绝不阻断交付）；
 * 3. 单文件打包落盘 `~/.crewdesk/reports/task-<shortId>.html`（零外部 CDN 依赖）。
 */
export class ReportGenerator {
  private readonly aiTimeoutMs: number;

  constructor(private readonly deps: ReportGeneratorDeps) {
    this.aiTimeoutMs = deps.aiTimeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  }

  /** 为任务生成离线单文件 HTML 报告，返回文件路径与生成元信息。 */
  async generateReport(
    taskId: string,
    options: GenerateReportOptions = {},
  ): Promise<GenerateReportResponse> {
    const { repos, eventBus } = this.deps;
    const task = repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const reportsDir = resolveReportsDir(this.deps.reportsDir);
    fs.mkdirSync(reportsDir, { recursive: true });
    const reportPath = path.join(reportsDir, `task-${shortTaskId(task.id)}.html`);

    // 若报告已存在且未要求强制重生成，直接返回缓存文件信息。
    if (options.force !== true && task.reportPath !== null && fs.existsSync(task.reportPath)) {
      const stat = fs.statSync(task.reportPath);
      return {
        reportPath: task.reportPath,
        generatedAt: Math.round(stat.mtimeMs),
        enhancedByAi: false,
      };
    }

    const [diff, nodes, handoffs, events] = await Promise.all([
      computeDiffSnapshot(task),
      Promise.resolve(repos.listNodes(task.id)),
      Promise.resolve(repos.listHandoffs(task.id)),
      Promise.resolve(repos.listEventsAfter(task.id, 0)),
    ]);
    const commands = extractCommandRecords(events);

    let enrichment: ReportAiEnrichment | null = null;
    if (options.enhanceWithAi === true) {
      enrichment = await this.tryGenerateAiEnrichment(task, diff, nodes, handoffs);
    }

    const generatedAt = Date.now();
    const html = assembleReportHtml({
      task,
      nodes,
      diff,
      handoffs,
      commands,
      enrichment,
      generatedAt,
    });

    fs.writeFileSync(reportPath, html, 'utf8');
    repos.updateTask(task.id, { reportPath, updatedAt: generatedAt });
    eventBus.publish({
      taskId: task.id,
      nodeId: 'system',
      agentId: 'report-generator',
      type: 'report.ready',
      summary: `离线 HTML 验收报告已生成（${diff.files.length} 个文件变更）`,
      payload: {
        reportPath,
        generatedAt,
        enhancedByAi: enrichment !== null,
      },
    });

    return {
      reportPath,
      generatedAt,
      enhancedByAi: enrichment !== null,
    };
  }

  /** 读取或按需生成离线报告 HTML 正文，供 `GET /api/tasks/:id/report` 直接返回。 */
  async readOrGenerateHtml(
    taskId: string,
    options: { refresh?: boolean; enhanceWithAi?: boolean } = {},
  ): Promise<{ html: string; fileName: string; reportPath: string }> {
    const task = this.deps.repos.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }

    const shouldGenerate =
      options.refresh === true || task.reportPath === null || !fs.existsSync(task.reportPath);

    let resolvedPath = task.reportPath;
    if (shouldGenerate || resolvedPath === null) {
      const generated = await this.generateReport(taskId, {
        enhanceWithAi: options.enhanceWithAi ?? false,
        force: true,
      });
      resolvedPath = generated.reportPath;
    }

    const html = fs.readFileSync(resolvedPath, 'utf8');
    return {
      html,
      fileName: path.basename(resolvedPath),
      reportPath: resolvedPath,
    };
  }

  /**
   * 尝试调用可用引擎做一次 45 秒限时结构化语义增强。
   * 任意错误或超时均静默降级返回 null，确保报告生成永远可靠。
   */
  private async tryGenerateAiEnrichment(
    task: Task,
    diff: DiffSnapshot,
    nodes: TaskNode[],
    handoffs: HandoffBundle[],
  ): Promise<ReportAiEnrichment | null> {
    const { repos, registry } = this.deps;
    const candidateIds = [
      task.multiAgentConfig?.reviewerEngineId,
      task.multiAgentConfig?.bossEngineId,
      task.defaultEngineId,
    ].filter((id): id is string => typeof id === 'string' && id.length > 0);

    let chosenEngine = undefined;
    for (const id of candidateIds) {
      const engine = repos.getEngine(id);
      if (engine !== undefined && engine.status !== 'unavailable' && registry.get(engine.adapterType) !== undefined) {
        chosenEngine = engine;
        break;
      }
    }
    if (chosenEngine === undefined) return null;

    const adapter = registry.get(chosenEngine.adapterType);
    if (adapter === undefined) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.aiTimeoutMs);
    timer.unref?.();

    const fileStats = diff.files
      .slice(0, 25)
      .map((f) => `- ${f.path} (${f.status}, +${f.additions}/-${f.deletions})`)
      .join('\n');

    const prompt = [
      '请基于以下工程实情输出一个严格 JSON 对象（不要包含 Markdown 以外的解释），用于验收报告语义增强：',
      `任务名称: ${task.title}`,
      `节点总数: ${nodes.length}，Handoff 次数: ${handoffs.length}`,
      `变更文件统计:\n${fileStats || '无文件变更'}`,
      `Review 结论: ${task.reviewResult ? `${task.reviewResult.verdict} (${task.reviewResult.score}/10) - ${task.reviewResult.summary}` : '无'}`,
      '',
      'JSON 字段格式如下：',
      '{"executiveSummary":"一句话总结","designDecisions":["关键决策1"],"moduleExplanations":[{"module":"目录/模块名","summary":"白话解读","riskLevel":"low"}],"flowEdges":[{"from":"模块A","to":"模块B","label":"调用"}],"riskNotes":["潜在风险或无需关注"]}',
    ].join('\n');

    try {
      const result = await adapter.run({
        taskId: task.id,
        nodeId: 'report-enrichment',
        agentId: chosenEngine.id,
        cwd: task.worktreePath ?? task.targetDir,
        prompt,
        binaryPath: chosenEngine.binaryPath,
        model: chosenEngine.defaultModel,
        ephemeralSession: true,
        executionMode: 'plan',
        extraArgs: chosenEngine.extraArgs,
        signal: controller.signal,
        onEvent: () => {
          // 语义增强为后台一次性总结，不向任务对话流推送噪声事件。
        },
      });
      if (result.aborted || result.quotaExceeded || result.exitCode !== 0) {
        return null;
      }
      return parseEnrichmentJson(result.finalText);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
