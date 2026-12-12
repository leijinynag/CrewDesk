import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CrewDeskSayInstallResult {
  binDir: string;
  scriptPath: string;
}

const CREWDESK_SAY_SCRIPT = `#!/usr/bin/env node
'use strict';

const fs = require('node:fs');

function parseArgs(argv) {
  const to = [];
  let wait = false;
  let timeoutSec = 90;
  let planId = null;
  let senderHandle = process.env.CREWDESK_MEMBER || '';
  const textParts = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--to' && i + 1 < argv.length) {
      i += 1;
      for (const raw of String(argv[i]).split(',')) {
        const cleaned = raw.trim().replace(/^@+/, '');
        if (cleaned.length > 0) to.push(cleaned);
      }
      continue;
    }
    if (arg.startsWith('--to=')) {
      for (const raw of arg.slice(5).split(',')) {
        const cleaned = raw.trim().replace(/^@+/, '');
        if (cleaned.length > 0) to.push(cleaned);
      }
      continue;
    }
    if (arg === '--wait') {
      wait = true;
      continue;
    }
    if (arg === '--timeout' && i + 1 < argv.length) {
      i += 1;
      const n = Number(argv[i]);
      if (Number.isFinite(n) && n > 0) timeoutSec = Math.min(300, Math.max(1, n));
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      const n = Number(arg.slice(10));
      if (Number.isFinite(n) && n > 0) timeoutSec = Math.min(300, Math.max(1, n));
      continue;
    }
    if (arg === '--plan' && i + 1 < argv.length) {
      i += 1;
      planId = String(argv[i]).trim() || null;
      continue;
    }
    if (arg === '--from' && i + 1 < argv.length) {
      i += 1;
      senderHandle = String(argv[i]).trim().replace(/^@+/, '');
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        '用法: crewdesk-say [--to @handle1,@handle2] [--wait] [--timeout 90] [--plan id] <消息内容>\\n',
      );
      process.exit(0);
    }
    textParts.push(arg);
  }

  let content = textParts.join(' ').trim();
  if (content.length === 0 && !process.stdin.isTTY) {
    content = fs.readFileSync(0, 'utf8').trim();
  }
  return { to, wait, timeoutSec, planId, senderHandle, content };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const baseUrl = (process.env.CREWDESK_BOARD_URL || '').replace(/\\/+$/, '');
  const token = process.env.CREWDESK_BOARD_TOKEN || '';
  const taskId = process.env.CREWDESK_TASK_ID || '';

  if (!baseUrl || !token || !taskId || !opts.senderHandle) {
    process.stderr.write(
      '[crewdesk-say] 缺少 CrewDesk 群聊网关环境变量 (CREWDESK_BOARD_URL/TOKEN/TASK_ID/MEMBER)\\n',
    );
    process.exit(2);
  }
  if (!opts.content) {
    process.stderr.write('[crewdesk-say] 消息内容不能为空\\n');
    process.exit(2);
  }

  const normalizedContent =
    opts.to.length > 0 && !opts.to.some((h) => opts.content.toLowerCase().includes('@' + h.toLowerCase()))
      ? opts.to.map((h) => '@' + h).join(' ') + ' ' + opts.content
      : opts.content;

  const sayRes = await fetch(baseUrl + '/api/tasks/' + encodeURIComponent(taskId) + '/board/agent-say', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-crewdesk-board-token': token,
    },
    body: JSON.stringify({
      senderHandle: opts.senderHandle,
      content: normalizedContent,
      ...(opts.to.length > 0 ? { targetHandles: opts.to } : {}),
      expectReply: opts.wait,
      ...(opts.planId ? { planId: opts.planId } : {}),
    }),
  });

  const sayText = await sayRes.text();
  let sayBody;
  try {
    sayBody = JSON.parse(sayText);
  } catch {
    sayBody = { message: sayText };
  }

  if (!sayRes.ok) {
    process.stderr.write('[crewdesk-say] 请求被拒绝 (' + sayRes.status + '): ' + (sayBody.message || sayText) + '\\n');
    process.exit(sayRes.status === 409 ? 3 : 1);
  }

  if (sayBody.hopLimitReached) {
    process.stdout.write(
      '[crewdesk-say] 已触发自动协作跳数上限并通知 @human 确认方向；消息已记录，请先结束本轮交接。\\n',
    );
    return;
  }

  process.stdout.write(
    '[crewdesk-say] 已发送至共享消息板 #' + sayBody.message.seq +
      (sayBody.wokenHandles && sayBody.wokenHandles.length > 0
        ? '（已唤醒: ' + sayBody.wokenHandles.map((h) => '@' + h).join(', ') + '）'
        : '') +
      '\\n',
  );

  if (!opts.wait) return;

  const timeoutMs = Math.round(opts.timeoutSec * 1000);
  const waitParams = new URLSearchParams({
    afterSeq: String(sayBody.message.seq),
    forHandle: opts.senderHandle,
    timeoutMs: String(timeoutMs),
  });
  const fromTargets = opts.to.length > 0 ? opts.to : (sayBody.wokenHandles || []);
  if (fromTargets.length > 0) {
    waitParams.set('fromHandles', fromTargets.join(','));
  }

  const waitRes = await fetch(
    baseUrl + '/api/tasks/' + encodeURIComponent(taskId) + '/board/wait-reply?' + waitParams.toString(),
    {
      method: 'GET',
      headers: { 'x-crewdesk-board-token': token },
    },
  );
  const waitText = await waitRes.text();
  let waitBody;
  try {
    waitBody = JSON.parse(waitText);
  } catch {
    waitBody = { message: waitText };
  }

  if (!waitRes.ok) {
    process.stderr.write('[crewdesk-say] 等待回复失败 (' + waitRes.status + '): ' + (waitBody.message || waitText) + '\\n');
    process.exit(waitRes.status === 409 ? 3 : 1);
  }

  if (waitBody.cancelled) {
    process.stdout.write('[crewdesk-say] 会话已暂停或取消等待，请立即收尾保存。\\n');
    return;
  }
  if (waitBody.timedOut || !waitBody.replied || !Array.isArray(waitBody.messages) || waitBody.messages.length === 0) {
    process.stdout.write('[crewdesk-say] 等待队友回复超时，请根据现有上下文继续或交给用户决策。\\n');
    return;
  }

  for (const m of waitBody.messages) {
    process.stdout.write('[@' + m.senderHandle + ' #' + m.seq + ']: ' + m.content + '\\n');
  }
}

main().catch((err) => {
  process.stderr.write('[crewdesk-say] 执行异常: ' + (err && err.message ? err.message : String(err)) + '\\n');
  process.exit(1);
});
`;

export function resolveCrewDeskBinDir(): string {
  const override = process.env.CREWDESK_BIN_DIR?.trim();
  if (override !== undefined && override.length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.crewdesk', 'bin');
}

/**
 * 幂等生成跨平台零依赖的 `crewdesk-say` 可执行脚本。
 *
 * 为什么写在 `~/.crewdesk/bin` 并注入子进程 PATH：
 * - 外部 CLI（agy / claude / codex / pi）无需改任何源码，就能在执行中途调用本地工具；
 * - 不直接污染项目仓库目录，避免被 git diff 当作用户业务改动。
 */
export function ensureCrewDeskSayBinary(binDirOverride?: string): CrewDeskSayInstallResult {
  const binDir = path.resolve(binDirOverride ?? resolveCrewDeskBinDir());
  fs.mkdirSync(binDir, { recursive: true });

  const scriptPath = path.join(binDir, 'crewdesk-say');
  const existing = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, 'utf8') : null;
  if (existing !== CREWDESK_SAY_SCRIPT) {
    fs.writeFileSync(scriptPath, CREWDESK_SAY_SCRIPT, { encoding: 'utf8', mode: 0o755 });
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(scriptPath, 0o755);
  } else {
    const cmdPath = path.join(binDir, 'crewdesk-say.cmd');
    const cmdBody = `@echo off\r\nnode "%~dp0crewdesk-say" %*\r\n`;
    if (!fs.existsSync(cmdPath) || fs.readFileSync(cmdPath, 'utf8') !== cmdBody) {
      fs.writeFileSync(cmdPath, cmdBody, 'utf8');
    }
  }

  return { binDir, scriptPath };
}

export function buildMemberBoardEnv(input: {
  binDir: string;
  boardUrl: string;
  boardToken: string;
  taskId: string;
  memberHandle: string;
}): Record<string, string> {
  const currentPath = process.env.PATH ?? process.env.Path ?? '';
  const nextPath = currentPath.length > 0 ? `${input.binDir}${path.delimiter}${currentPath}` : input.binDir;

  return {
    PATH: nextPath,
    CREWDESK_BOARD_URL: input.boardUrl,
    CREWDESK_BOARD_TOKEN: input.boardToken,
    CREWDESK_TASK_ID: input.taskId,
    CREWDESK_MEMBER: input.memberHandle,
  };
}
