# CrewDesk 技术方案设计文档

> **文档状态**：已通过 `/grill-me` 需求对齐（v1.0）
> **项目定位**：本地优先（Local-First）的多 Agent 编程与通用任务集中工作台——默认轻量单 Agent 直连，按需一键开启“像素办公室”多 Agent 协同编排（Boss 规划 → 并行 Worker 编码 → Reviewer 验收 → 图文 HTML 报告）。

---

## 1. 核心产品决策汇总

| 决策项 | 最终方案 |
| :--- | :--- |
| **产品形态与默认模式** | **默认单 Agent 集中工作台**：每个任务默认选 1 个本地 Agent 直接对话/干活；顶部一键打开**「多 Agent 模式」**开关后，展开像素办公室工位舞台并激活 Boss/Worker/Reviewer 全流程编排。 |
| **任务类型区分** | **不做强制分类**：按选定工作目录自动识别——若是 Git 仓库，自动启用 Worktree 隔离、实时 Diff 与代码交付报告；若是非 Git 普通目录，自动切换为普通工作区与产物文件预览。 |
| **引擎接入策略** | **统一 CLI Adapter**：MVP 优先打通本机已装的 `codex`、`pi`、`claude` 结构化流式模式，并预留/接入官方 `agy`（Antigravity CLI）或 Gemini CLI 作为 Gemini 入口。 |
| **编排与人工节奏** | 多 Agent 模式下，**Boss 输出 Plan 后默认暂停等你“一键批准”**再派发 Worker；批准后编码与 Review 返工（上限 2 轮）全自动跑完；同时支持按任务勾选**全自动跳过 Plan 确认**。 |
| **多 Worker 并发隔离** | 跨任务通过独立 `git worktree` 隔离；单任务内并行唤醒多个 Worker 时，每个 Worker 分配独立 **sub-worktree**（智能软链复用 `node_modules` 等依赖），完工后自动合入任务主分支，若遇合并冲突交由 Boss 解决（解不了再升级人工）。 |
| **额度耗尽与换人接管** | **混合策略**：客户端持有完整上下文真相，检测到 429/限流时默认自动暂停、冻结 worktree、生成标准化 **Handoff 快照包**并弹窗选新 Agent 接管（或导出 Markdown）；同时支持按任务/角色预先配置**自动备选链**。 |
| **验收与代码落地** | **绝不自动 `git commit` / `git push`**。验收通过后自动生成**单文件离线图文 HTML 报告**，改动留存在任务分支/worktree，界面提供一键「合并到当前分支 / 应用补丁 / 保留分支 / 丢弃」。 |
| **工程技术栈** | **TypeScript 全栈 Monorepo（`pnpm`）**：本地 Daemon（Hono + Node 原生 `node:sqlite` + SSE）+ Web 前端（React + Vite + Tailwind），先跑本地服务 + 浏览器，后期无缝套 Electron/Tauri。 |
| **视觉风格与布局** | 采用 **方案 A（像素办公室）** 为视觉基调：单 Agent 模式默认隐藏多人办公室舞台保持高效极简，开启多 Agent 模式后展开像素工位舞台 + 下半区「节点 SSE 流 / 实时 Diff」分屏。 |

---

## 2. 总体架构设计

### 2.1 分层架构图

```mermaid
flowchart TB
    subgraph UI["Web 前端 (React + Vite + Tailwind · 后期套 Electron/Tauri)"]
        TaskBar["左侧并行任务池"]
        ModeToggle["顶部模式开关: 单 Agent / 多 Agent 像素办公室"]
        Stage["像素办公室舞台 (多 Agent 模式展开)"]
        StreamPane["节点式对话与适量 SSE 面板"]
        DiffPane["实时代码 Diff / 产物预览面板"]
        Modals["Plan 审批 / 限流 Handoff / HTML 报告预览"]
    end

    subgraph Daemon["本地守护服务 Local Daemon (Node v26 + Hono)"]
        API["REST API + SSE Event Bus"]
        Orch["双模式编排引擎 (Single-Agent / Multi-Agent DAG)"]
        Handoff["Handoff 快照生成器 & 限流探测"]
        Worktree["Git Worktree 管理器 & 实时 Diff 监听器"]
        Reporter["图文 HTML 验收报告生成器"]
        Store[("Node 原生 node:sqlite + 本地文件快照")]
    end

    subgraph Adapters["统一 CLI Agent Adapter 层 (无 node-pty 依赖)"]
        A1["Codex Adapter<br/>codex exec --json"]
        A2["Pi Adapter<br/>pi --mode rpc"]
        A3["Claude Adapter<br/>claude -p --output-format=stream-json"]
        A4["Antigravity Adapter<br/>agy / gemini CLI"]
    end

    UI <-->|"HTTP + EventSource (SSE)"| API
    API --> Orch
    Orch --> Adapters
    Orch --> Worktree
    Orch --> Handoff
    Orch --> Reporter
    Orch <--> Store
    Worktree -->|"防抖增量 Diff"| API
```

> [!TIP]
> **为什么坚持“Daemon 与前端分离”？**
> 后台任务运行在本地 Daemon 进程中，浏览器刷新、关闭标签页甚至重启前端都不会中断正在执行的 Agent；重新打开页面后通过 `GET /api/tasks/:id/events?afterSeq=N` 立即追平全部历史节点与实时 SSE。

### 2.2 Monorepo 目录规划

```text
CrewDesk/
├── pnpm-workspace.yaml
├── package.json
├── README.md
├── LICENSE
├── tasks.md                        # 按阶段拆解的可执行任务清单
├── docs/
│   └── TECHNICAL_DESIGN.md         # 本技术方案文档
├── prototypes/
│   └── ui-prototypes.html          # 已生成的 3 版交互原型
└── packages/
    ├── shared/                     # @crewdesk/shared 前后端共享类型契约与 Zod Schema
    │   └── src/
    │       ├── protocol.ts         # NormalizedEvent / Task / Node / HandoffBundle / PlanSchema
    │       └── index.ts
    ├── daemon/                     # 本地守护服务 (Node v26 + Hono + node:sqlite)
    │   └── src/
    │       ├── server.ts           # HTTP + SSE 路由入口
    │       ├── db/                 # SQLite 初始化、表迁移与 Repository
    │       ├── adapters/           # base.ts / codex.ts / pi.ts / claude.ts / agy.ts / registry.ts
    │       ├── orchestrator/       # singleRunner.ts / multiDagRunner.ts / stateMachine.ts
    │       ├── git/                # worktreeManager.ts / diffWatcher.ts / landing.ts
    │       ├── handoff/            # quotaDetector.ts / snapshotBuilder.ts
    │       └── report/             # htmlReportGenerator.ts / template.ts
    └── web/                        # 前端应用 (React 19 + Vite + Tailwind)
        └── src/
            ├── stores/             # Zustand 状态管理 + SSE 断线重连客户端
            ├── components/
            │   ├── layout/         # TaskSidebar / TopBar / SplitPane
            │   ├── office/         # PixelOfficeStage / AgentAvatarSVG (方案 A 像素风)
            │   ├── stream/         # NodeTimeline / FilteredSSEFeed / PlanApprovalCard
            │   ├── diff/           # LiveDiffViewer / FileTree / LandingBar
            │   └── modals/         # HandoffModal / ReportPreviewModal / AgentConfigModal
            └── styles/             # 方案 A 像素办公室 Design Tokens
```

---

## 3. 核心模块详细设计

### 3.1 统一 CLI Agent Adapter 层与事件归一化

本机已实测确认 `codex`、`pi`、`claude` 均具备原生结构化流式输出能力，彻底绕开 `node-pty` 在 Node v26 下的 C++ 编译问题与 ANSI 脏文本解析难题：

| 引擎 | 本机实测调用方式 | 关键能力 | 会话复用 |
| :--- | :--- | :--- | :--- |
| **Codex** | `codex exec --json -C <cwd> -m <model> -s workspace-write [--output-schema <plan.json>]` | 原生 JSON 事件流；支持 `--output-schema` 强约束 Boss Plan 输出；内置 `codex exec review` | `codex exec resume <id>` |
| **Pi** | `pi --mode rpc --model <provider/id> --thinking <level> --session-id <id>` | 双向 JSON-RPC 流式事件，精准区分 thinking / tool_call / text | `--session-id <id>` |
| **Claude** | `claude -p --output-format=stream-json --verbose --model <model>` | 标准 NDJSON 流式工具调用与结果事件 | `--resume <id>` |
| **Antigravity / Gemini** | `agy` CLI（安装后接入）或 `gemini` CLI（预留自定义 CLI 模板兜底） | 同样封装为子进程事件流，统一产出 `NormalizedEvent` | CLI session flag |

#### 统一内部事件模型 (`NormalizedEvent`)

每个 Adapter 必须将底层 CLI 原始 JSON 行实时翻译为以下标准事件，写入 SQLite 并通过 SSE 推送前端：

```ts
export type NormalizedEventType =
  | 'node.started'
  | 'node.step'          // 折叠后的关键里程碑（如：已读取 5 个文件）
  | 'node.thinking'      // 思考摘要（前端默认折叠，按需展开）
  | 'node.tool_call'     // 工具调用（read/edit/bash）
  | 'node.tool_result'   // 工具返回摘要（自动截断超长输出）
  | 'node.text_delta'    // 面向用户的回复文本增量（节流 80ms 合并推送）
  | 'node.quota_exceeded'// 检测到 429 / Quota / 认证过期
  | 'node.completed'
  | 'node.failed'
  | 'diff.updated';      // worktree 实时文件改动增量

export interface NormalizedEvent {
  seq: number;           // 任务级单调递增序号，支持 SSE 断线重连补推
  taskId: string;
  nodeId: string;
  agentId: string;
  type: NormalizedEventType;
  timestamp: number;
  summary: string;       // 用于节点气泡和简洁列表的一句话摘要
  payload?: Record<string, unknown>;
}
```

#### “适量 SSE”降噪与折叠策略（核心体验保障）
1. **文本流节流合并**：Adapter 将高频 token delta 按 80ms 窗口合并后再推送，避免前端高频重排。
2. **同类读操作聚合**：连续多次 `read_file` / `grep` / `list_dir` 在 UI 层自动折叠为单个可展开卡片（例如：`🔍 代码调研：已读取 6 个文件`）。
3. **Thinking 默认收起**：推理过程流只展示最新 1 行动态预览，点击节点可展开全文。
4. **工具输出截断**：超长测试日志只推首尾摘要 + 错误片段，完整原文落盘按需拉取。

---

### 3.2 双模式编排引擎与状态机

#### 模式一：单 Agent 直连模式（默认）
- 新建任务默认 `orchestrationMode = 'single'`，直接绑定用户选择的 1 个本地 Agent（如 `pi` 或 `codex`）。
- 用户每发一条消息，编排器在该任务的 Worktree（或普通目录）内唤醒该 Agent 执行一轮（通过 `sessionId` 续接上下文），实时吐出节点式 SSE 与实时 Diff。
- **随时升级**：单 Agent 聊到一半觉得任务变复杂了，可以点击顶部「开启多 Agent 模式」，将当前对话摘要作为上下文交给 Boss 重新拆解编排。

#### 模式二：多 Agent 协作模式（顶部开关启用）

```mermaid
stateDiagram-v2
    [*] --> PLANNING: 提交需求 (唤醒 Boss)
    PLANNING --> AWAITING_APPROVAL: Boss 输出结构化 Plan JSON
    PLANNING --> EXECUTING: 任务勾选了"全自动跳过确认"
    AWAITING_APPROVAL --> PLANNING: 用户提出修改意见
    AWAITING_APPROVAL --> EXECUTING: 用户一键批准 Plan

    EXECUTING --> MERGING: 1..N 个并行 Worker 全部完成
    EXECUTING --> PAUSED_QUOTA: 任一节点触发 429 / 限流
    PAUSED_QUOTA --> EXECUTING: 导出快照并切换新 Agent 接管

    MERGING --> REVIEWING: 子 Worktree 自动合并成功
    MERGING --> CONFLICT_BOSS: 合并冲突 → 唤醒 Boss 自动消解
    CONFLICT_BOSS --> REVIEWING: Boss 消解冲突成功
    CONFLICT_BOSS --> AWAITING_HUMAN: 冲突无法自动解决

    REVIEWING --> COMPLETED: Reviewer 判定 PASS → 生成图文 HTML 报告
    REVIEWING --> EXECUTING: Reviewer 判定 CHANGES_REQUESTED (轮次 <= 2，自动打回返工)
    REVIEWING --> AWAITING_HUMAN: 超过 2 轮仍未通过 → 人工介入
    COMPLETED --> [*]
```

#### Boss 结构化 Plan Schema（强契约）

要求 Boss 输出严格 JSON（优先通过 Schema 参数或 fenced JSON block + Zod 校验，解析失败自动重试一次）：

```ts
export interface BossPlan {
  goalSummary: string;
  complexity: 'simple' | 'medium' | 'complex';
  architectureNotes: string;
  subtasks: Array<{
    id: string;                 // e.g. "w1", "w2"
    title: string;
    assignedRole: string;       // 映射到已配置的 Worker Agent
    brief: string;              // 零返工实施说明（目标、改动点、边界约束）
    expectedFiles: string[];    // 预期修改文件列表，用于减少合并冲突
    dependsOn: string[];        // DAG 依赖，空数组代表可并行启动
    verifyCommands: string[];   // Worker 完工前必须自检的命令
  }>;
  acceptanceCriteria: string[]; // Reviewer 验收清单
}
```

---

### 3.3 Git Worktree 强隔离、依赖复用与实时 Diff

#### 1. 目录自动探测
创建任务选定 `targetDir` 时执行 `git rev-parse --is-inside-work-tree`：
- **非 Git 目录**：`isGitRepo = false`，不建 worktree，直接在该目录（或任务隔离沙箱目录）运行，右侧面板显示“目录文件变更/产物预览”。
- **Git 仓库**：`isGitRepo = true`，自动启用 Worktree 隔离。

#### 2. 主 Worktree 与并行子 Worktree 生命周期
- **任务主 Worktree**：位于 `<repo>/.crewdesk/worktrees/task-<shortId>`（自动写入 `.git/info/exclude`，绝不污染用户仓库的 `.gitignore`），基于用户当前 `HEAD` 检出分支 `cd/task-<shortId>`。
- **单任务内并行 Worker 子 Worktree**：
  - 当 DAG 同层有 2+ 个并行子任务时，为每个 Worker 从任务分支切出独立子分支 `cd/task-<shortId>-<wId>` 与子目录。
  - **依赖智能复用（避免重装 `node_modules`）**：创建 worktree 后，自动检测主仓库根目录是否存在 `node_modules`、`.venv`、`.pnpm-store` 等被 gitignore 的只读依赖目录，若目标子目录缺失则自动建立符号链接（symlink），确保 Worker 能直接跑 `pnpm test` / `tsc` / `pytest`！
  - **回流合并**：同层并行 Worker 全部成功后，编排器将各子分支依次 `git merge --no-ff`（或 squash 整理）合入任务主 Worktree，随后清理子 Worktree；若出现合并冲突，保留冲突标记并定向唤醒 Boss 解决冲突并跑验证命令。

#### 3. 实时 Diff 监听器
- 使用 Node `fs.watch`（或 `chokidar`）监听活动 Worktree（忽略 `.git`、`node_modules`、`dist`），300ms 防抖触发 `git status --porcelain` + `git diff HEAD`（含未跟踪新文件通过 `git diff --no-index` 或直接读内容补齐）。
- 计算各文件 `+adds / -dels` 与 Unified Diff，生成轻量 `diff.updated` 事件通过 SSE 推送前端实时高亮刷新。

#### 4. 安全代码落地（Landing）
验收通过后绝不自动 commit/push，界面提供 4 个明确动作：
1. **合并到当前主工作区（未提交状态）**：将任务分支改动 `git merge --squash` / `git apply` 到主仓库工作区，保留未提交状态方便用户在 IDE 最终检查。
2. **导出 Patch 补丁**：生成 `.patch` 文件。
3. **保留分支**：仅保留 `cd/task-<shortId>` 分支供用户自己提交/提 PR。
4. **丢弃清理**：安全移除任务 Worktree 与临时分支。

---

### 3.4 额度耗尽检测与跨引擎 Handoff 接管机制

#### 1. 多信号限流探测器 (`QuotaDetector`)
不同 CLI 报错形式各异，Adapter 统一监听 3 类信号：
- 结构化事件错误码：`429`、`rate_limit_exceeded`、`insufficient_quota`、`RESOURCE_EXHAUSTED`、`usage_limit`。
- stderr 关键字匹配 + 进程非零退出码。
- 心跳超时看门狗（可选，连续 N 分钟无任何事件时提醒用户是否卡死需接管）。

#### 2. 标准化 Handoff 快照包（跨引擎通用）
触发限流或用户手动点击“换人接管”时，立即终止原进程（保留 Worktree 磁盘现场），由 `SnapshotBuilder` 生成 `HandoffBundle`（同时存 SQLite 并支持一键复制/下载为 `HANDOFF.md`）：

```markdown
# Handoff Context Snapshot (Task: <name>)
- **Worktree 路径**: `<abs_path>` (所有前任已完成的改动均保留在磁盘上，切勿重复重写)
- **前任引擎与停止原因**: `codex (gpt-5.3)` -> `HTTP 429 Quota Exceeded`

## 1. 任务目标与当前节点 Brief
<原始需求 + Boss 给该节点的精确 Brief>

## 2. 已完成进展（基于磁盘真实状态）
- 已修改文件清单 (`git diff --stat`):
  - `src/ws/wsHub.ts` (+22 / -5)
  - `src/ws/wsHub.test.ts` (+19 / -0)
- 前任已通过的关键工具步骤摘要（自动提炼最近 N 条里程碑与测试输出）

## 3. 已踩过的坑 / 报错记录
- <自动摘录前任遇到的非零退出命令与错误信息，防止新 Agent 重蹈覆辙>

## 4. 接管指令
请先检查当前工作区 `git status` 与已有改动，从尚未完成的验收项继续推进直至验证通过。
```

#### 3. 混合接管模式
- **默认行为**：节点置为 `PAUSED_QUOTA` → 像素办公室对应小人切换“冒汗举牌”动画 → 顶部红点与弹窗提示，用户一键选择新 Agent（立即在**同一个 Worktree** 注入 `HandoffBundle` 续跑）或复制 Markdown 手动带走。
- **自动备选链（可选）**：若用户在该角色/任务开启了 `fallbackChain: ['codex', 'pi', 'claude']`，探测到限流后自动等待 2 秒提示并切到链中下一个健康引擎继续执行，界面记录接管轨迹。

---

### 3.5 图文并茂的离线 HTML 验收报告生成器

为彻底杜绝“AI 编造 Diff 行号”的幻觉问题，HTML 报告采用 **“确定性工程采集 + AI 语义增强 + 静态单文件打包”** 三段式生成：

1. **确定性采集层（Daemon 直接生成）**：
   - `git diff --numstat` & 完整语法高亮 Diff（按文件分组、可折叠展开）
   - 协作执行时间线（Boss → 各 Worker → Review 打回/通过记录、耗时、是否发生过换人接管）
   - 自动化测试/Lint 门禁执行命令与真实退出码
2. **AI 语义增强层（验收完成后由 Boss 或 Reviewer 执行一次轻量结构化总结）**：
   - 改动背景与核心设计决策（分模块白话说明）
   - 模块影响与调用链 Mermaid 图（由服务端或内嵌轻量渲染为 SVG，确保离线可看）
   - Reviewer 发现并拦截的隐患清单与最终评分
3. **离线单文件输出**：
   - 拼装为单个自包含 HTML（无外部 CDN 依赖，CSS/SVG/折叠脚本全内联），保存至 `<appData>/reports/task-<id>.html`，前端既可弹窗内嵌预览，也可一键在浏览器打开或分享给同事。

---

## 4. 数据存储 Schema（Node 原生 `node:sqlite`）

依托本机 Node v26 内置 `node:sqlite`（`DatabaseSync`），零额外原生依赖，所有状态存储在 `~/.crewdesk/state.db`：

| 表名 | 核心字段 | 用途 |
| :--- | :--- | :--- |
| `engine_profiles` | `id`, `adapter_type`, `display_name`, `binary_path`, `default_model`, `extra_args_json`, `status`, `avatar_key` | 管理本地 CLI 配置（Codex/Pi/Claude/Agy）、自定义参数与像素头像 |
| `tasks` | `id`, `title`, `target_dir`, `is_git_repo`, `worktree_path`, `branch_name`, `orchestration_mode` (`single`/`multi`), `auto_approve_plan`, `status`, `config_json`, `plan_json`, `report_path`, `created_at` | 并行任务主表，支持随时重启恢复 |
| `task_nodes` | `id`, `task_id`, `role` (`single`/`boss`/`worker`/`reviewer`), `title`, `agent_profile_id`, `session_id`, `worktree_path`, `status`, `depends_on_json`, `brief`, `round`, `started_at`, `ended_at` | 节点执行表（每个步骤/工位对应一条记录） |
| `events` | `id`, `task_id`, `seq`, `node_id`, `type`, `summary`, `payload_json`, `created_at` | 归一化事件流水表，支撑前端断线重连与历史回放 |
| `handoffs` | `id`, `task_id`, `node_id`, `from_profile_id`, `to_profile_id`, `reason`, `snapshot_md`, `created_at` | 限流与人工接管审计及快照归档 |

---

## 5. 本地 HTTP + SSE API 契约

本地服务默认监听 `http://127.0.0.1:4318`（仅绑定回环地址保证本机安全）：

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/engines` & `POST /api/engines/probe` | 列出已配置本地 CLI 引擎并实时探测本机安装/可用状态 |
| `GET /api/tasks` & `POST /api/tasks` | 获取并行任务列表 / 创建新任务（默认单 Agent，可选目录与模式） |
| `PATCH /api/tasks/:id/mode` | 顶部一键切换「单 Agent 模式」与「多 Agent 协作模式」 |
| `POST /api/tasks/:id/messages` | 发送用户需求、单 Agent 对话消息、或对 Boss/Worker 补充微调指令 |
| `POST /api/tasks/:id/plan/approve` | 批准（或带修改意见打回）Boss 制定的 Plan |
| `POST /api/tasks/:id/nodes/:nodeId/handoff` | 生成 Handoff 快照（导出 Markdown）或指定新引擎一键接管 |
| `GET /api/tasks/:id/diff` | 拉取当前任务最新文件变更列表与完整 Unified Diff |
| `GET /api/tasks/:id/events?afterSeq=0` | **SSE 长连接**，实时推送归一化节点事件与实时 Diff 增量 |
| `GET /api/tasks/:id/report` | 获取验收生成的离线图文 HTML 报告 |
| `POST /api/tasks/:id/land` | 执行代码落地动作（`merge_uncommitted` / `export_patch` / `keep_branch` / `discard`） |

---

## 6. 方案 A（像素办公室）前端架构与交互规范

在选定的**方案 A（复古暖米色像素办公室）**基础上，落实已对齐的交互优化：

1. **顶部模式切换（默认单 Agent 极简态）**：
   - **单 Agent 模式（默认）**：隐藏顶部“多人像素办公室舞台”，界面呈现「左侧并行任务栏 + 中间单 Agent 对话与折叠节点流 + 右侧实时 Diff（若为 Git 仓库）」，顶栏仅显示当前选中的 1 个 Agent 像素小头像与切换下拉框，零多余干扰。
   - **开启「多 Agent 协作」开关**：平滑展开顶部的**像素办公室工位舞台**（Boss / Worker-1..N / Reviewer 各自工位 + 动态气泡 + 冒汗/敲键盘/庆祝状态），下方保留「选中节点的适量 SSE 流 + 实时 Diff」左右分屏，点击任意工位卡片联动过滤下方 SSE。
2. **Plan 审批卡片**：Boss 输出 Plan 后，在主区域弹出像素风审批清单卡片，可查看每个子切片分配的模型、预期文件范围，支持“修改某切片指派模型 → 一键批准开工”。
3. **后续可平滑叠加的扩展位**：代码层面将像素舞台组件抽离为独立模块，后续可无痛扩展“一键折叠舞台”“全局办公室总览 Tab”“可拖拽分屏”等体验打磨，并直接复用于 Electron/Tauri 桌面打包。

---

## 7. 分期实施路线图

| 阶段 | 核心交付目标 | 验收标准 |
| :--- | :--- | :--- |
| **Phase 1：骨架 + 单 Agent 统一工作台** | 搭建 `pnpm` Monorepo、Hono Daemon + `node:sqlite` + SSE 通道；实现 `codex`、`pi`、`claude` 三个 CLI Adapter；实现多任务并行 + Git Worktree 隔离 + 实时 Diff + 方案 A 单 Agent 极简 UI。 | 浏览器打开 `localhost`，可并行开 2 个不同任务，分别用 `codex` 和 `pi` 干活、互不污染目录、实时看到适量折叠 SSE 和代码 Diff。 |
| **Phase 2：多 Agent 像素办公室闭环** | 实现顶部「多 Agent 模式」开关与像素办公室舞台；实现 Boss 结构化 Plan 生成与审批卡片、多 Worker 并行 sub-worktree 调度与自动合并（含依赖软链）、Reviewer 自动审阅与最多 2 轮返工循环；补齐 `agy`/Gemini CLI Adapter。 | 一个复杂需求由 Boss 拆成 2 个并行子任务，2 个像素小人并行写完自动合并，Reviewer 审阅把关直至通过。 |
| **Phase 3：额度接管 + 图文 HTML 报告 + 收口** | 实现 429/限流探测、`HandoffBundle` 快照生成（支持导出 Markdown + 一键切换接管 + 可选自动备选链）；实现离线图文 HTML 验收报告生成器与一键代码落地（合并/补丁/丢弃）。 | 模拟或真实触发限流后可无缝换模型在原 worktree 续写；验收后输出离线单文件图文 HTML 报告并一键把改动落回主工作区。 |
| **Phase 4（后续）：体验打磨与桌面端打包** | 根据实际日常使用反馈微调方案 A 布局（如分屏拖拽、全局办公室总览、自定义快捷键）、套壳 Electron 或 Tauri 打包为 macOS `.app`。 | 双击图标直接启动原生客户端，支持系统通知提醒审批与限流告警。 |

---

## 8. 关键技术风险与应对预案

1. **并行子 Worktree 跑测试缺依赖（`node_modules` 等）**：
   - *应对*：Worktree 初始化器自动扫描主仓库顶层常见依赖目录（`node_modules`、`.venv`），采用只读软链复用；若子任务修改了 `package.json` 依赖，则仅在该子 Worktree 内按需执行安装。
2. **CLI 升级导致 JSON 事件字段微调**：
   - *应对*：所有 Adapter 内部做宽容解析（未知事件类型降级为 `node.step` 文本摘要而非直接报错崩溃），并将各 Adapter 契约测试与 mock fixtures 纳入单元测试。
3. **Boss 输出非标准 JSON 导致编排卡住**：
   - *应对*：优先使用 CLI 原生 schema 约束（如 Codex `--output-schema`），辅以正则提取 JSON block + Zod 校验；校验失败时把 Zod 错误回喂给 Boss 自动修正（最多重试 2 次）。
4. **子进程孤儿进程残留**：
   - *应对*：Daemon 维护活跃子进程表（`pid -> taskId/nodeId`），支持界面一键强制停止，且在 Daemon 收到 `SIGINT`/`SIGTERM` 时统一回收所有子进程组。
