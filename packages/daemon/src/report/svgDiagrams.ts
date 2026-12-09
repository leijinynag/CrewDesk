import type {
  DiffSnapshot,
  HandoffBundle,
  ReportAiEnrichment,
  ReviewResult,
  TaskNode,
} from '@crewdesk/shared';

/**
 * 离线 SVG 图表生成器。
 *
 * 为什么使用纯服务端生成内联 `<svg>` 而不引入 Mermaid / CDN 脚本：
 * - TECHNICAL_DESIGN 3.5 明确要求报告必须单文件离线打开、零外部 CDN 依赖；
 * - 若引入第三方浏览器图表脚本，断网或 `<iframe sandbox>` 受限时无法渲染；
 * - 纯服务端输出确定性 SVG 既轻量（几 KB），又保证任何离线浏览器与沙箱下 100% 清晰可见。
 */

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function clampText(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

function roleColors(role: TaskNode['role']): { fill: string; badge: string; label: string } {
  switch (role) {
    case 'boss':
      return { fill: '#FDF3D7', badge: '#B7791F', label: 'Boss' };
    case 'reviewer':
      return { fill: '#E8F4FA', badge: '#2B6CB0', label: 'Reviewer' };
    case 'worker':
      return { fill: '#EAF6EE', badge: '#2F7D4E', label: 'Worker' };
    default:
      return { fill: '#F7EFE4', badge: '#7A1E2C', label: 'Agent' };
  }
}

function statusStroke(status: TaskNode['status']): string {
  switch (status) {
    case 'done':
      return '#2F7D4E';
    case 'paused_quota':
      return '#C83737';
    case 'failed':
    case 'stopped':
      return '#9B2222';
    default:
      return '#3B2D26';
  }
}

/**
 * 渲染“Agent 协作与 Handoff 轨迹图”内联 SVG。
 */
export function renderCollaborationFlowSvg(
  nodes: TaskNode[],
  handoffs: HandoffBundle[],
  reviewResult: ReviewResult | null,
): string {
  const ordered = [...nodes].sort((a, b) => a.round - b.round || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  if (ordered.length === 0) {
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 96" role="img" aria-label="协作流程图">',
      '<rect x="4" y="4" width="632" height="88" rx="8" fill="#FFFDF8" stroke="#3B2D26" stroke-width="2" />',
      '<text x="320" y="53" text-anchor="middle" font-size="13" font-family="monospace" fill="#78695E">暂无节点执行轨迹</text>',
      '</svg>',
    ].join('');
  }

  const handoffMap = new Map<string, HandoffBundle>();
  for (const h of handoffs) {
    handoffMap.set(h.nodeId, h);
  }

  const boxW = 152;
  const boxH = 74;
  const gapX = 32;
  const padX = 20;
  const padY = 18;
  const maxPerRow = 4;
  const rows = Math.ceil(ordered.length / maxPerRow);
  const cols = Math.min(ordered.length, maxPerRow);
  const width = padX * 2 + cols * boxW + Math.max(0, cols - 1) * gapX;
  const rowGapY = 38;
  const footerH = reviewResult === null ? 0 : 42;
  const height = padY * 2 + rows * boxH + Math.max(0, rows - 1) * rowGapY + footerH;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Agent 协作与接管轨迹图">`,
    '<defs>',
    '<marker id="cd-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">',
    '<path d="M 0 1 L 10 5 L 0 9 z" fill="#7A1E2C" />',
    '</marker>',
    '</defs>',
    `<rect x="2" y="2" width="${width - 4}" height="${height - 4}" rx="8" fill="#FBF6EC" stroke="#3B2D26" stroke-width="2" />`,
  ];

  const coords = ordered.map((_, index) => {
    const row = Math.floor(index / maxPerRow);
    const col = index % maxPerRow;
    const x = padX + col * (boxW + gapX);
    const y = padY + row * (boxH + rowGapY);
    return { x, y, row, col };
  });

  // 连接相邻节点，若有 Handoff 则加注金色接管线。
  for (let i = 0; i < ordered.length - 1; i += 1) {
    const cur = coords[i]!;
    const next = coords[i + 1]!;
    const hasHandoff = handoffMap.has(ordered[i]!.id);
    const stroke = hasHandoff ? '#D97706' : '#7A1E2C';

    if (cur.row === next.row) {
      const x1 = cur.x + boxW;
      const y1 = cur.y + boxH / 2;
      const x2 = next.x - 2;
      const y2 = next.y + boxH / 2;
      parts.push(
        `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="2" marker-end="url(#cd-arrow)" />`,
      );
      if (hasHandoff) {
        parts.push(
          `<text x="${(x1 + x2) / 2}" y="${y1 - 6}" text-anchor="middle" font-size="9" font-weight="700" fill="#B45309">Handoff</text>`,
        );
      }
    } else {
      const x1 = cur.x + boxW / 2;
      const y1 = cur.y + boxH;
      const midY = y1 + rowGapY / 2;
      const x2 = next.x + boxW / 2;
      const y2 = next.y - 2;
      parts.push(
        `<path d="M ${x1} ${y1} L ${x1} ${midY} L ${x2} ${midY} L ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="2" marker-end="url(#cd-arrow)" />`,
      );
    }
  }

  // 绘制每个节点卡片。
  for (let i = 0; i < ordered.length; i += 1) {
    const node = ordered[i]!;
    const { x, y } = coords[i]!;
    const palette = roleColors(node.role);
    const border = statusStroke(node.status);
    const duration =
      node.startedAt !== null && node.endedAt !== null
        ? `${Math.max(0.1, (node.endedAt - node.startedAt) / 1000).toFixed(1)}s`
        : node.status;

    parts.push(`<g transform="translate(${x}, ${y})">`);
    parts.push(`<rect x="2" y="2" width="${boxW}" height="${boxH}" rx="6" fill="#3B2D26" opacity="0.18" />`);
    parts.push(`<rect width="${boxW}" height="${boxH}" rx="6" fill="${palette.fill}" stroke="${border}" stroke-width="2" />`);
    parts.push(`<rect x="8" y="8" width="58" height="16" rx="3" fill="${palette.badge}" />`);
    parts.push(`<text x="37" y="19" text-anchor="middle" font-size="10" font-weight="700" fill="#FFFDF8">${escapeXml(palette.label)}</text>`);
    parts.push(`<text x="${boxW - 8}" y="19" text-anchor="end" font-size="10" font-family="monospace" fill="#5A4A42">R${node.round} · ${escapeXml(duration)}</text>`);
    parts.push(`<text x="8" y="42" font-size="12" font-weight="700" fill="#2C211B">${escapeXml(clampText(node.engineId, 18))}</text>`);
    parts.push(`<text x="8" y="60" font-size="10" fill="#6E5D53">${escapeXml(clampText(node.title, 20))}</text>`);
    parts.push('</g>');
  }

  if (reviewResult !== null) {
    const pillY = height - footerH + 6;
    const isPass = reviewResult.verdict === 'PASS';
    const bg = isPass ? '#E4F5EA' : '#FDE7E7';
    const fg = isPass ? '#1B5E38' : '#9B2222';
    parts.push(
      `<rect x="${padX}" y="${pillY}" width="${width - padX * 2}" height="28" rx="6" fill="${bg}" stroke="${fg}" stroke-width="1.5" />`,
      `<text x="${width / 2}" y="${pillY + 18}" text-anchor="middle" font-size="12" font-weight="800" fill="${fg}">Review 结论: ${escapeXml(reviewResult.verdict)} · 评分 ${reviewResult.score}/10</text>`,
    );
  }

  parts.push('</svg>');
  return parts.join('');
}

interface ModuleAggregate {
  module: string;
  files: number;
  additions: number;
  deletions: number;
  note?: string;
}

/** 从相对路径提取顶层目录或文件名作为归属模块。 */
function moduleKeyFromPath(filePath: string): string {
  const parts = filePath.split('/').filter((segment) => segment.length > 0);
  if (parts.length <= 1) return parts[0] ?? 'root';
  if (parts[0] === 'packages' && parts.length >= 2) {
    return parts.slice(0, 3).join('/');
  }
  return parts.slice(0, 2).join('/');
}

/**
 * 渲染“模块改动分布图”内联 SVG（并融合 AI 语义解读摘要与连线）。
 */
export function renderModuleImpactSvg(
  diff: DiffSnapshot,
  enrichment: ReportAiEnrichment | null,
): string {
  const explanationMap = new Map<string, string>();
  for (const item of enrichment?.moduleExplanations ?? []) {
    explanationMap.set(item.module, item.summary);
  }

  const map = new Map<string, ModuleAggregate>();
  for (const file of diff.files) {
    const key = moduleKeyFromPath(file.path);
    const existing = map.get(key) ?? {
      module: key,
      files: 0,
      additions: 0,
      deletions: 0,
      note: explanationMap.get(key),
    };
    existing.files += 1;
    existing.additions += file.additions;
    existing.deletions += file.deletions;
    map.set(key, existing);
  }

  const modules = [...map.values()]
    .sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
    .slice(0, 8);

  if (modules.length === 0) {
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 84" role="img" aria-label="模块改动分布图">',
      '<rect x="2" y="2" width="636" height="80" rx="8" fill="#FFFDF8" stroke="#3B2D26" stroke-width="2" />',
      '<text x="320" y="47" text-anchor="middle" font-size="13" font-family="monospace" fill="#78695E">当前工作区无文件改动</text>',
      '</svg>',
    ].join('');
  }

  const maxDelta = Math.max(
    1,
    ...modules.map((m) => m.additions + m.deletions),
  );
  const width = 680;
  const rowH = 38;
  const padX = 18;
  const padY = 18;
  const barAreaX = 240;
  const barMaxW = 280;
  const height = padY * 2 + modules.length * rowH;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="模块改动分布图">`,
    `<rect x="2" y="2" width="${width - 4}" height="${height - 4}" rx="8" fill="#FBF6EC" stroke="#3B2D26" stroke-width="2" />`,
  ];

  modules.forEach((mod, index) => {
    const y = padY + index * rowH;
    const total = mod.additions + mod.deletions;
    const totalW = Math.max(8, Math.round((total / maxDelta) * barMaxW));
    const addW = total > 0 ? Math.round((mod.additions / total) * totalW) : 0;
    const delW = Math.max(0, totalW - addW);

    parts.push(`<text x="${padX}" y="${y + 18}" font-size="12" font-weight="700" font-family="monospace" fill="#2C211B">${escapeXml(clampText(mod.module, 28))}</text>`);
    parts.push(`<rect x="${barAreaX}" y="${y + 7}" width="${barMaxW}" height="14" rx="3" fill="#EFE5D4" stroke="#D5C7B3" stroke-width="1" />`);
    if (addW > 0) {
      parts.push(`<rect x="${barAreaX}" y="${y + 7}" width="${addW}" height="14" rx="2" fill="#2F7D4E" />`);
    }
    if (delW > 0) {
      parts.push(`<rect x="${barAreaX + addW}" y="${y + 7}" width="${delW}" height="14" rx="2" fill="#C83737" />`);
    }
    parts.push(
      `<text x="${barAreaX + barMaxW + 12}" y="${y + 18}" font-size="11" font-family="monospace" fill="#3B2D26">${mod.files} 文件 · +${mod.additions}/-${mod.deletions}</text>`,
    );
    if (mod.note !== undefined) {
      parts.push(
        `<text x="${padX}" y="${y + 32}" font-size="10" fill="#78695E">${escapeXml(clampText(mod.note, 72))}</text>`,
      );
    }
  });

  parts.push('</svg>');
  return parts.join('');
}
