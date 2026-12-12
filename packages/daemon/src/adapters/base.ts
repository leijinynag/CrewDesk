import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { AdapterType, NormalizedEvent, QuotaReasonCategory } from '@crewdesk/shared';

import { detectQuotaSignal } from './quotaDetector.js';

/**
 * 归一化事件草稿。
 *
 * 为什么 `timestamp` 可省略而 `seq` 必须省略：
 * - `seq` 是 SQLite 任务级单调游标，必须由 `CrewRepositories.appendEvent` 落盘时生成，
 *   适配器若自行编造会导致断线重连补推错乱；
 * - `timestamp` 若未提供，由仓储层用 `Date.now()` 兜底，适配器无需关心时钟。
 */
export type NormalizedEventDraft = Omit<NormalizedEvent, 'seq' | 'timestamp'> & {
  timestamp?: number;
};

/** 适配器运行上下文：任务、节点、引擎与工作目录等。 */
export interface AgentRunOptions {
  taskId: string;
  nodeId: string;
  agentId: string;
  cwd: string;
  prompt: string;
  binaryPath?: string;
  model?: string;
  thinking?: string;
  sessionId?: string;
  /** 可选会话持久化目录（例如 ~/.crewdesk/pi-sessions），避免污染用户全局 CLI 会话目录。 */
  sessionDir?: string;
  /** 为 true 时使用一次性无记忆会话（如 Worker 切片 / Reviewer 临时审阅）。 */
  ephemeralSession?: boolean;
  extraArgs?: string[];
  /** 供支持原生 Schema 约束的引擎使用（如 agy --json-schema、codex --output-schema）。 */
  jsonSchemaPath?: string;
  /** 执行模式：plan 只产出计划，readonly 只读研判/审阅，edit/auto 允许修改工作区。 */
  executionMode?: 'auto' | 'plan' | 'readonly' | 'edit';
  /** 额外注入给子进程的环境变量（如 crewdesk-say 网关地址与一次性 Token）。 */
  env?: Record<string, string>;
  /** 心跳超时阈值（毫秒）；未提供时回退环境变量 / 默认 5 分钟，<=0 关闭看门狗。 */
  heartbeatTimeoutMs?: number;
  signal: AbortSignal;
  onEvent: (event: NormalizedEventDraft) => void;
}

/** 适配器运行结果。 */
export interface AgentRunResult {
  finalText: string;
  sessionId?: string;
  exitCode: number;
  aborted: boolean;
  quotaExceeded: boolean;
  errorMessage?: string;
  /** 命中限流 / 认证失效 / 心跳超时时透传给编排层的结构化分类。 */
  quotaCategory?: QuotaReasonCategory;
  /** 面向用户的限流原因摘要，供节点气泡与 Handoff 快照复用。 */
  quotaReason?: string;
}

/** 本机 CLI 可用性探测结果。 */
export interface ProbeResult {
  available: boolean;
  version?: string;
  resolvedPath?: string;
  error?: string;
}

/** 解析单行 JSONL 时携带的归属上下文，避免每个适配器重复定义。 */
export interface AdapterParseContext {
  taskId: string;
  nodeId: string;
  agentId: string;
}

/** 统一 CLI Agent 适配器接口。 */
export interface AgentAdapter {
  readonly adapterType: AdapterType;
  run(options: AgentRunOptions): Promise<AgentRunResult>;
  probe(binaryPath?: string): Promise<ProbeResult>;
}

/** 任务已取消时由 ProcessManager 抛出，避免在已 aborted 的 signal 上再创建进程。 */
export class AbortError extends Error {
  constructor(message = '任务已取消，拒绝启动子进程') {
    super(message);
    this.name = 'AbortError';
  }
}

/**
 * 限流关键字探测（大小写不敏感）。
 *
 * 为什么不能用裸 `.includes('429')`：
 * - UUID（如 `...-4290-...`）、时间戳或编译器输出常包含连写的 `429` 子串，
 *   会误触发限流暂停；改为词边界 `/\b429\b/` 即可精确匹配 HTTP 429 而不误伤 UUID/端口号。
 *
 * 实现委托给 `detectQuotaSignal`，同时覆盖 401 / 认证失效类信号，保持单测与旧导入方兼容。
 */
export function isQuotaErrorText(text: string): boolean {
  return detectQuotaSignal(text) !== null;
}

/**
 * 创建与外部 AbortSignal 联动的内部 AbortController。
 *
 * 为什么不直接复用外部 signal：
 * - 内部 `QuotaWatchdog` 触发限流冻结时需要 abort `ProcessManager` 持有的 signal；
 * - 若直接 abort 外部 signal，会把“限流主动终止”误传成“用户人工停止”，污染上层状态；
 * - 因此这里只做单向透传：外部取消会联动内部，而内部冻结绝不回写外部 signal。
 */
export function createLinkedAbortController(externalSignal: AbortSignal): {
  controller: AbortController;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort();
  };

  if (externalSignal.aborted) {
    controller.abort();
  } else {
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    controller,
    dispose: () => {
      externalSignal.removeEventListener('abort', onAbort);
    },
  };
}

/** 解析 JSONL 单行；失败返回 undefined，由适配器安全跳过或降级。 */
export function safeJsonParse(line: string): unknown | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

export function asString(val: unknown): string | undefined {
  return typeof val === 'string' ? val : undefined;
}

export function asNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

export function asBoolean(val: unknown): boolean | undefined {
  return typeof val === 'boolean' ? val : undefined;
}

export function asArray(val: unknown): unknown[] | undefined {
  return Array.isArray(val) ? val : undefined;
}

/**
 * 归一化模型传参。
 *
 * 为什么必须过滤 `'default'` 和空白字符串：
 * - 数据库中预置引擎和未显式指定模型的任务会用 `'default'` 作为占位符；
 * - 若原样拼成 `--model default` 传给 `pi`/`codex`/`claude`，底层 CLI 会把它当成字面模型 ID
 *   并报错“Model 'default' not found”；
 * - 折叠为 `undefined` 后不附带 `--model` 参数，由各本地 CLI 自动选用本机默认配置模型。
 */
export function normalizeModelFlag(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const trimmed = model.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'default') {
    return undefined;
  }
  return trimmed;
}

const PARAM_KEYS = ['command', 'path', 'file_path', 'target_file', 'pattern', 'query', 'url'];

/** 从工具参数对象中提取最核心的可读摘要参数（如命令、文件路径或检索词）。 */
export function extractToolParamSummary(args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  for (const key of PARAM_KEYS) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function shortenInline(text: string, maxLen = 72): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen)}...`;
}

/**
 * 为各引擎的工具调用生成统一、语义化的标题摘要。
 *
 * 为什么不能只写 `调用工具 bash` / `调用工具 read`：
 * - 用户在监控 SSE 过程时，最关心的是“Agent 读了哪个文件 / 跑了什么命令”；
 * - 统一把核心参数提炼到标题中，既满足默认收起时的快速扫读，又可在展开时查看完整入参。
 */
export function formatToolCallSummary(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string {
  const lower = toolName.toLowerCase();
  const rawParam = extractToolParamSummary(args);
  const preview = rawParam === undefined ? undefined : shortenInline(rawParam);

  if (lower === 'read' || lower === 'read_file' || lower === 'view_file' || lower === 'view') {
    return preview === undefined ? `读取文件 (${toolName})` : `读取文件 ${preview}`;
  }
  if (lower === 'edit' || lower === 'edit_file' || lower === 'replace_file_content') {
    return preview === undefined ? `编辑文件 (${toolName})` : `编辑文件 ${preview}`;
  }
  if (lower === 'write' || lower === 'write_file' || lower === 'write_to_file') {
    return preview === undefined ? `写入文件 (${toolName})` : `写入文件 ${preview}`;
  }
  if (lower === 'bash' || lower === 'command_execution' || lower === 'run_command') {
    return preview === undefined ? `执行命令 (${toolName})` : `执行命令 ${preview}`;
  }
  if (lower === 'grep' || lower === 'rg' || lower === 'ripgrep' || lower === 'glob' || lower === 'find' || lower === 'ls' || lower === 'list_dir') {
    return preview === undefined ? `检索目录 (${toolName})` : `检索 ${preview}`;
  }

  return preview === undefined ? `调用工具 ${toolName}` : `调用工具 ${toolName}: ${preview}`;
}

/** 等待子进程关闭；若发生 spawn 级 error（如 ENOENT）则以拒绝结束。 */
export function awaitChildExit(
  child: ChildProcessWithoutNullStreams,
): Promise<{ exitCode: number; signalCode: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const onClose = (code: number | null, sig: NodeJS.Signals | null) => {
      cleanup();
      resolve({ exitCode: code ?? 0, signalCode: sig });
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      child.removeListener('close', onClose);
      child.removeListener('error', onError);
    };

    child.once('close', onClose);
    child.once('error', onError);
  });
}

/**
 * 在 PATH 中解析可执行文件绝对路径。
 *
 * 为什么不在 `probeBinary` 内直接返回入参：
 * - `resolvedPath` 对前端展示与问题排查更有价值；
 * - 裸命令（如 `codex`）只有搜 PATH 才能得到真实落点。
 */
export function resolveExecutable(binaryPath: string): string | undefined {
  const hasSeparator = binaryPath.includes('/') || binaryPath.includes('\\');
  if (hasSeparator) {
    try {
      fs.accessSync(binaryPath, fs.constants.X_OK);
      return path.resolve(binaryPath);
    } catch {
      return undefined;
    }
  }

  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, binaryPath);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // 继续尝试下一个 PATH 目录。
    }
  }
  return undefined;
}

export function isReadonlyExecutionMode(mode?: AgentRunOptions['executionMode']): boolean {
  return mode === 'plan' || mode === 'readonly';
}

const READONLY_CONSTRAINT_HEADER =
  '[只读约束] 本次执行处于只读规划/研判模式：严禁新建、修改或删除任何项目代码文件，严禁执行有副作用的写命令；仅允许调研代码并输出文本/结构化方案。';

export function wrapReadonlyPrompt(
  prompt: string,
  mode?: AgentRunOptions['executionMode'],
): string {
  if (!isReadonlyExecutionMode(mode)) return prompt;
  if (prompt.startsWith(READONLY_CONSTRAINT_HEADER)) return prompt;
  return `${READONLY_CONSTRAINT_HEADER}\n\n${prompt}`;
}

export function isUnsupportedFlagError(text: string, flagNames: readonly string[]): boolean {
  const lower = text.toLowerCase();
  const hasUnknownPhrase =
    lower.includes('unknown option') ||
    lower.includes('unrecognized option') ||
    lower.includes('unexpected argument') ||
    lower.includes('unknown flag') ||
    lower.includes('invalid option');
  if (!hasUnknownPhrase) return false;
  return flagNames.some((flag) => lower.includes(flag.toLowerCase()));
}

/**
 * 探测本机 CLI 二进制是否可用。
 *
 * 不变量：绝不因 `ENOENT` 抛未捕获异常；所有失败都折叠为 `ProbeResult`。
 */
export async function probeBinary(
  binaryPath: string,
  versionArgs: string[] = ['--version'],
  timeoutMs = 3000,
): Promise<ProbeResult> {
  let stdout = '';
  try {
    const result = await new Promise<{ stdout: string }>((resolve, reject) => {
      execFile(
        binaryPath,
        versionArgs,
        { timeout: timeoutMs, encoding: 'utf8', windowsHide: true },
        (error, out) => {
          if (error !== null) {
            reject(error);
            return;
          }
          resolve({ stdout: typeof out === 'string' ? out : String(out) });
        },
      );
    });
    stdout = result.stdout;
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code === 'ENOENT') {
      return { available: false, error: `未找到可执行文件: ${binaryPath}` };
    }

    const killed = (error as { killed?: unknown }).killed;
    const message = errno.message ?? String(error);
    return {
      available: false,
      error: killed === true ? `探测超时（${timeoutMs}ms）: ${binaryPath}` : message,
    };
  }

  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  return {
    available: true,
    version: firstLine,
    resolvedPath: resolveExecutable(binaryPath) ?? binaryPath,
  };
}

/** 将可选额外环境变量（含前置 PATH）安全合并到当前进程环境中。 */
export function mergeProcessEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  if (extraEnv === undefined) return process.env;
  return {
    ...process.env,
    ...extraEnv,
  };
}
