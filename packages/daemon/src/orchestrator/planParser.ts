import {
  BossPlanSchema,
  ProtocolValidationError,
  parseOrThrow,
  type BossPlan,
  type EngineProfile,
  type Task,
} from '@crewdesk/shared';

/**
 * Boss 规划解析失败。
 *
 * 为什么单独定义一个错误类型而不是复用 ProtocolValidationError：
 * - Boss 输出解析失败会被编排器识别为“可回喂纠错”的软失败，自动复用 sessionId 重试；
 * - HTTP 层需要把它映射为 400（客户端/模型输入问题），而不是 500；
 * - 与普通运行时错误区分开后，Boss 自动重试与审批接口的状态判断都更清晰。
 */
export class PlanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanValidationError';
  }
}

/**
 * 从 Boss 输出中提取 JSON 对象文本。
 *
 * 提取优先级：
 * 1. ```` ```json ... ``` ```` 或 ```` ``` ... ``` ```` 代码块中的 JSON；
 * 2. 整体 trim 后以 `{` 开头且以 `}` 结尾的裸 JSON；
 * 3. 括号计数扫描首个平衡的 `{ ... }` 块（忽略字符串字面量内的括号与转义引号）。
 *
 * 为什么不能只做 `JSON.parse(rawText)`：
 * - Boss 经常在 JSON 前后附加说明文字，或把 JSON 包在 Markdown 代码块里；
 * - 只有先提取出真正的 JSON 片段，后续 Zod 校验才能拿到可读的字段错误。
 */
export function extractJsonBlock(rawText: string): string {
  const trimmed = rawText.trim();

  // 优先匹配 fenced code block；`json` 语言标记可选，兼容 ```json 与 ``` 两种写法。
  const fencedMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  if (fencedMatch !== null) {
    const inner = fencedMatch[1]?.trim();
    if (inner !== undefined && inner.length > 0) {
      return inner;
    }
  }

  // 其次处理整体就是裸 JSON 的常见情况。
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed;
  }

  // 最后通过括号计数扫描首个平衡的 JSON 对象，忽略字符串字面量内的括号。
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      if (depth === 0) start = index;
      depth += 1;
      continue;
    }
    if (char === '}') {
      if (depth > 0) depth -= 1;
      if (depth === 0 && start !== -1) {
        return trimmed.slice(start, index + 1);
      }
    }
  }

  throw new PlanValidationError('未在 Boss 输出中找到合法 JSON 对象');
}

/**
 * 校验 BossPlan 的 DAG 合法性。
 *
 * 不变量：
 * - subtasks 不能为空，否则派发阶段没有可执行单元；
 * - 子任务 id 全局唯一，否则依赖关系无法确定指向；
 * - dependsOn 只能引用已存在的其他子任务，不能自依赖；
 * - DAG 必须无环，否则并行派发会永远等待。
 */
export function validatePlanDag(
  plan: BossPlan,
  options: { forceOrchestrate?: boolean } = {},
): void {
  if (options.forceOrchestrate && plan.intent === 'direct_reply') {
    throw new PlanValidationError('当前已开启强化协作模式，禁止使用 direct_reply，必须输出 subtasks 编排方案');
  }

  if (plan.intent === 'direct_reply') {
    if (plan.directReply === undefined || plan.directReply.trim().length === 0) {
      throw new PlanValidationError('intent 为 direct_reply 时必须提供非空 directReply 回复正文');
    }
    return;
  }

  if (plan.subtasks.length < 1) {
    throw new PlanValidationError('Boss 规划的 subtasks 不能为空数组');
  }

  const subtaskIds = new Set<string>();
  for (const subtask of plan.subtasks) {
    if (subtaskIds.has(subtask.id)) {
      throw new PlanValidationError(`子任务 id 重复: ${subtask.id}`);
    }
    subtaskIds.add(subtask.id);
  }

  const subtaskById = new Map(plan.subtasks.map((subtask) => [subtask.id, subtask]));

  for (const subtask of plan.subtasks) {
    if (subtask.dependsOn.includes(subtask.id)) {
      throw new PlanValidationError(`子任务 ${subtask.id} 存在自依赖（dependsOn 不能包含自身）`);
    }
    for (const dep of subtask.dependsOn) {
      if (!subtaskIds.has(dep)) {
        throw new PlanValidationError(`子任务 ${subtask.id} 引用了不存在的依赖 ${dep}`);
      }
    }
  }

  /**
   * DFS 三色环检测。
   *
   * 不变量：
   * - 0 = 未访问，1 = 访问中（仍在当前递归栈上），2 = 已完成（该节点后续不可能再形成环）；
   * - 遇到颜色 1 的节点说明当前路径回到了祖先节点，必然存在环；
   * - 遇到颜色 2 的节点直接跳过，避免把已经确认无环的子树重复判定为环。
   */
  const color = new Map<string, 0 | 1 | 2>();
  for (const id of subtaskIds) {
    color.set(id, 0);
  }

  const visit = (nodeId: string, stack: string[]): void => {
    const currentColor = color.get(nodeId) ?? 0;
    if (currentColor === 1) {
      throw new PlanValidationError(`检测到依赖环: ${[...stack, nodeId].join(' -> ')}`);
    }
    if (currentColor === 2) return;

    color.set(nodeId, 1);
    const subtask = subtaskById.get(nodeId);
    if (subtask !== undefined) {
      for (const dep of subtask.dependsOn) {
        visit(dep, [...stack, nodeId]);
      }
    }
    color.set(nodeId, 2);
  };

  for (const id of subtaskIds) {
    visit(id, []);
  }
}

/**
 * 解析并校验 Boss 输出的规划文本。
 *
 * 依次执行：提取 JSON 片段 -> JSON.parse -> BossPlanSchema 校验 -> DAG 合法性校验。
 * Zod 校验失败会被转换为 PlanValidationError，同时保留原始字段详情，供自动回喂重试使用。
 */
export function parseAndValidateBossPlan(
  rawText: string,
  options: { forceOrchestrate?: boolean } = {},
): BossPlan {
  const jsonText = extractJsonBlock(rawText);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PlanValidationError(`Boss 输出不是合法 JSON: ${detail}`);
  }

  try {
    const plan = parseOrThrow(BossPlanSchema, parsed, 'BossPlan');
    validatePlanDag(plan, options);
    return plan;
  } catch (error) {
    if (error instanceof ProtocolValidationError) {
      throw new PlanValidationError(error.message);
    }
    throw error;
  }
}

/**
 * 构建 Boss 规划提示词。
 *
 * 为什么必须显式列出 JSON 结构与可用 Worker 引擎 ID：
 * - 多 Agent 模式下需要先分辨「简单直答」还是「需要改代码的团队编排」，避免小问题杀鸡用牛刀；
 * - 若调用方开启 `forceOrchestrate`，则必须禁用 `direct_reply` 与 `skipReview`；
 * - 明确要求并行子任务的 expectedFiles 互斥，可降低后续合并冲突概率。
 */
export function buildBossPlanPrompt(input: {
  goal: string;
  task: Task;
  availableEngines: EngineProfile[];
  priorSummary?: string;
  revisionFeedback?: string;
  forceOrchestrate?: boolean;
}): string {
  const engineList = input.availableEngines
    .map((engine) => `- ${engine.id} (${engine.displayName})`)
    .join('\n');

  const routingGuide = input.forceOrchestrate
    ? [
        '【强制多 Agent 编排模式已开启】',
        '- 本轮用户显式开启了「强化协作」，你必须设置 intent: "orchestrate" 且 skipReview: false，并拆分出至少 1 个可执行 subtasks；严禁返回 direct_reply。',
      ]
    : [
        '【智能分流规则（重要）】',
        '1. 如果用户只是在打招呼、询问模型/环境、解释概念、代码只读分析/问答，且【不需要新增或修改任何文件】：',
        '   - 设置 intent: "direct_reply"，把清晰简洁的中文答案填入 directReply 字段；',
        '   - subtasks 填 []，acceptanceCriteria 填 []，skipReview 填 true，goalSummary 填一句话问题摘要，complexity 填 "simple"，architectureNotes 填 ""。',
        '2. 如果任务需要实际新增、修改、重构或调试代码：',
        '   - 设置 intent: "orchestrate"，不要填 directReply，拆分可执行 subtasks；',
        '   - 若仅为极小改动（例如单文件数行配置或注释）且确定无需独立审阅，可设 skipReview: true；常规代码改动保持 skipReview: false。',
      ];

  const lines: string[] = [
    '你是一名多 Agent 开发团队的 Boss 规划者。',
    '',
    '请先做必要的只读调研，然后输出一个严格符合 BossPlan JSON 结构的对象。',
    '',
    ...routingGuide,
    '',
    '【强制输出约束】',
    '1. 只输出一个 JSON 对象，不要输出任何解释文字、前后缀或 Markdown 代码块。',
    '2. JSON 必须包含如下字段：',
    '   intent: "direct_reply" | "orchestrate"',
    '   directReply?: string（仅 direct_reply 时必填）',
    '   skipReview: boolean（默认 false）',
    '   goalSummary: 目标摘要（非空字符串）',
    '   complexity: 复杂度，取值 simple | medium | complex',
    '   architectureNotes: 架构说明（字符串）',
    '   subtasks: 子任务数组（orchestrate 时至少 1 项），每个元素包含：',
    '     id: 唯一字符串（例如 w1、w2）',
    '     title: 子任务标题（非空字符串）',
    '     assignedRole: 建议执行的 Worker 引擎 ID，必须从下方可用引擎清单中选择',
    '     brief: 该子任务的工作说明（非空字符串）',
    '     expectedFiles: 预期产出的文件路径数组',
    '     dependsOn: 依赖的其他子任务 id 数组（无依赖填 []）',
    '     verifyCommands: 验证命令数组',
    '   acceptanceCriteria: 验收标准字符串数组',
    '3. dependsOn 只能引用其他子任务 id，不能引用自身，也不能形成依赖环。',
    '4. 尽量把可并行子任务的 expectedFiles 设计为互斥文件，减少合并冲突。',
    '',
    `【用户请求】\n${input.goal}`,
    `【任务信息】标题：${input.task.title}；默认引擎：${input.task.defaultEngineId}；目标目录：${input.task.targetDir}`,
    '',
    '【可用 Worker 引擎 ID】',
    engineList.length > 0 ? engineList : '（无可用引擎，回退到任务默认引擎）',
  ];

  if (input.priorSummary !== undefined && input.priorSummary.trim().length > 0) {
    lines.push('', '【历史上下文】', input.priorSummary);
  }

  if (input.revisionFeedback !== undefined && input.revisionFeedback.trim().length > 0) {
    lines.push('', '【人工修改意见（必须据此修订方案，intent 保持 orchestrate）】', input.revisionFeedback);
  }

  lines.push('', '现在请只输出 JSON。');
  return lines.join('\n');
}
