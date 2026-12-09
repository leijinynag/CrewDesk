# CrewDesk 开发任务拆解清单（Tasks）

> 基于 [docs/TECHNICAL_DESIGN.md](./docs/TECHNICAL_DESIGN.md) 拆解，严格按依赖顺序组织。每个切片均为**内聚、可独立验证的最小工程交付单元**。
> 建议按 Phase 1 → Phase 2 → Phase 3 → Phase 4 顺序推进，每完成一项更新复选框状态。

---

## Phase 1：Monorepo 骨架 + 单 Agent 集中工作台 MVP

**阶段目标**：浏览器访问 `http://127.0.0.1:5173`，可并行创建多个独立任务，默认以单 Agent 直连模式运行 `codex` / `pi` / `claude`，自动识别 Git 仓库并启用 Worktree 隔离，实时查看折叠式 SSE 节点流与代码 Diff。

### 1.1 工程初始化与共享协议层
- [x] **P1-01 初始化 `pnpm` Monorepo 与工程基建**
  - **依赖**：无
  - **范围**：配置 `pnpm-workspace.yaml`、根 `package.json`、共享 `tsconfig.base.json`、统一 `lint`/`typecheck`/`test`（Vitest）脚本，创建 `packages/shared`、`packages/daemon`、`packages/web` 三个包骨架。
  - **验收标准**：`pnpm install`、`pnpm typecheck`、`pnpm test` 全部零错误通过。

- [x] **P1-02 定义共享协议类型与 Zod Schema（`@crewdesk/shared`）**
  - **依赖**：`P1-01`
  - **范围**：定义 `EngineProfile`、`Task`、`TaskNode`、`NormalizedEvent`、`BossPlan`、`ReviewResult`、`HandoffBundle`、`DiffSnapshot` 及 REST API 请求/响应契约；提供严格 Zod 校验函数。
  - **验收标准**：所有核心 Schema 具备正负向单测（缺字段、非法枚举、边界值均正确拦截）。

### 1.2 本地 Daemon、存储与 SSE 基础设施
- [x] **P1-03 搭建 `node:sqlite` 持久层与迁移器（`packages/daemon/src/db`）**
  - **依赖**：`P1-02`
  - **范围**：基于 Node 原生 `node:sqlite`（`DatabaseSync`）实现 `~/.crewdesk/state.db` 初始化、schema 迁移（`engine_profiles`、`tasks`、`task_nodes`、`events`、`handoffs` 5 张表）及类型安全 Repository；支持 `:memory:` 测试库。
  - **验收标准**：覆盖 5 张表 CRUD、并发写与事务回滚、`afterSeq` 顺序查询的单元测试全绿。

- [x] **P1-04 搭建 Hono 本地服务与 SSE Event Bus（`packages/daemon/src/server.ts`）**
  - **依赖**：`P1-03`
  - **范围**：仅监听 `127.0.0.1:4318`；实现全局 Event Bus（内存广播 + SQLite 持久化）；实现 `GET /api/health`、`GET /api/tasks/:id/events?afterSeq=N` 断线重连补推 SSE 流；处理 `SIGINT`/`SIGTERM` 优雅退出与活跃子进程回收。
  - **验收标准**：集成测试验证断线后携带 `afterSeq` 重连不丢事件、不重推旧事件；优雅退出无僵尸进程残留。

### 1.3 统一 CLI Agent Adapter 层
- [x] **P1-05 设计 Adapter 抽象基类、进程托管与“适量 SSE”降噪器**
  - **依赖**：`P1-02`, `P1-04`
  - **范围**：实现 `AgentAdapter` 接口、统一子进程管理器（`pid -> taskId/nodeId`、强制取消/终止、进程组清理）、80ms `text_delta` 节流合并器、连续读操作折叠聚合器及 `EngineRegistry`（含 `POST /api/engines/probe` 本机 CLI 探测）。
  - **验收标准**：Mock 子进程测试验证取消信号立即杀掉子进程、高频 token 正确节流合并、本机探测可准确识别 `codex`/`pi`/`claude` 是否安装。

- [x] **P1-06 实现 Codex CLI Adapter（`codex exec --json`）**
  - **依赖**：`P1-05`
  - **范围**：封装 `codex exec --json -C <cwd> -m <model> -s workspace-write` 与 `codex exec resume`，将 Codex JSONL 事件流归一化为 `NormalizedEvent`，未知事件类型宽容降级不崩溃。
  - **验收标准**：基于真实输出样本的 fixture 单测全绿；本地 smoke test 可成功执行一条指令并产出归一化事件。

- [x] **P1-07 实现 Pi RPC Adapter（`pi --mode rpc`）**
  - **依赖**：`P1-05`
  - **范围**：封装 `pi --mode rpc --model <provider/id> --thinking <level> --session-id <id>`，实现 stdin RPC 请求与 stdout JSON 事件流解析（区分 thinking / tool_call / text_delta / completion）。
  - **验收标准**：fixture 单测全绿；本地 smoke test 验证同一 `session-id` 可连续多轮续接上下文。

- [x] **P1-08 实现 Claude Code Adapter（`claude -p --output-format=stream-json`）**
  - **依赖**：`P1-05`
  - **范围**：封装 `claude -p --output-format=stream-json --verbose --model <model>` 与 `--resume`，归一化工具调用、thinking 与最终输出。
  - **验收标准**：fixture 单测全绿；未知字段与非零退出路径均正确上报事件。

### 1.4 Git Worktree 隔离与实时 Diff 引擎
- [x] **P1-09 实现目录自动探测与任务主 Worktree 管理器**
  - **依赖**：`P1-03`
  - **范围**：自动判断 `targetDir` 是否为 Git 仓库；Git 仓库下自动在 `<repo>/.crewdesk/worktrees/task-<shortId>` 创建隔离分支 `cd/task-<shortId>`（并自动追加 `.crewdesk/` 到 `.git/info/exclude` 避免污染仓库），实现常见依赖目录（`node_modules`/`.venv`）只读软链复用；非 Git 目录降级为普通工作区。
  - **验收标准**：临时 Git 仓库集成测试验证并行创建 2 个任务互不干扰、不污染主仓库 `git status`、依赖软链可用、非 Git 目录优雅降级。

- [x] **P1-10 实现实时 Diff 监听与文件变更快照接口**
  - **依赖**：`P1-09`, `P1-04`
  - **范围**：基于 `fs.watch` + 300ms 防抖监听活跃 worktree（忽略 `.git`/`node_modules`/`dist`），执行 `git status --porcelain` 与 `git diff HEAD`（含未跟踪新文件内容补全），通过 `GET /api/tasks/:id/diff` 与 `diff.updated` SSE 实时推送；非 Git 目录推送文件列表变更。
  - **验收标准**：在临时 worktree 修改/新增/删除文件后 500ms 内触发准确 `diff.updated` 事件与准确 `+adds/-dels` 统计。

### 1.5 单 Agent 编排与方案 A 前端 MVP
- [x] **P1-11 实现单 Agent 直连编排器与任务管理 REST API**
  - **依赖**：`P1-05`~`P1-10`
  - **范围**：实现 `GET/POST /api/tasks`、`POST /api/tasks/:id/messages`、`POST /api/tasks/:id/stop`；支持默认 `single` 模式下的多轮对话、会话持久化与进程中止。
  - **验收标准**：端到端 API 测试验证并发运行 2 个单 Agent 任务互不阻塞，刷新服务后历史消息与节点完整恢复。

- [x] **P1-12 搭建方案 A（像素办公室）前端单 Agent 极简工作台（`packages/web`）**
  - **依赖**：`P1-02`, `P1-11`
  - **范围**：
    - 落地方案 A 暖米色像素风 Design Tokens 与复古边框组件；
    - 左侧并行任务池（新建任务弹窗：选目录、选本地 Agent、默认单 Agent 模式）；
    - 顶部栏（当前任务信息、单/多 Agent 模式开关占位、引擎在线状态）；
    - 主区左右分屏：左侧「对话 + 折叠式适量 SSE 节点流」+ 输入框，右侧「实时代码 Diff 视图（文件切换 + 语法高亮）/ 非 Git 产物列表」；
    - 接入真实 SSE 客户端与断线自动重连。
  - **验收标准**：本地启动 Daemon + Vite，实测同时开 2 个任务分别跑 `codex` 和 `pi`，实时看到折叠 SSE 与实时 Diff 刷新，前端零控制台报错。

---

## Phase 2：多 Agent 像素办公室闭环（Boss → 并行 Workers → Reviewer）

**阶段目标**：在顶部打开「多 Agent 模式」后展开像素办公室工位舞台，跑通 Boss 制定 Plan → 人工审批 → 多 Worker 子 Worktree 并行编码 → 自动合并/Boss 消解冲突 → Reviewer 验收与自动返工（≤2 轮）完整闭环。

- [x] **P2-01 实现 Boss 规划引擎与结构化 Plan 校验/重试**
  - **依赖**：`P1-11`
  - **范围**：编写 Boss Planning System Prompt 与输出契约；优先使用引擎 Schema 约束，辅以 fenced JSON 提取 + Zod 校验（解析失败自动回喂错误重试最多 2 次）；支持 `PATCH /api/tasks/:id/mode` 将单 Agent 任务无缝升级为多 Agent 模式。
  - **验收标准**：单测覆盖合法 Plan 解析、畸形 JSON 自动重试、DAG 环检测拦截。

- [x] **P2-02 实现 Plan 人工审批门禁与全自动开关**
  - **依赖**：`P2-01`
  - **范围**：实现 `PLANNING -> AWAITING_APPROVAL` 暂停状态与 `POST /api/tasks/:id/plan/approve`（支持直接批准、修改某子任务指派模型后批准、或附修改意见打回 Boss 重规划）；支持任务级 `autoApprovePlan` 开关跳过人工确认。
  - **验收标准**：API 测试覆盖“批准开工”“带意见重规划”“勾选全自动直接跳过审批”3 条路径。

- [x] **P2-03 实现单任务内并行 Sub-Worktree 调度与自动合并引擎**
  - **依赖**：`P1-09`, `P2-02`
  - **范围**：实现 DAG 拓扑层级调度器（同层无依赖子任务并发拉起 1..N 个 Worker）；为并行 Worker 分别创建子分支 `cd/task-<id>-<wId>` 与子 worktree（复用依赖软链）；同层全部完成后自动按序合入任务主分支并清理子 worktree；若遇合并冲突，自动定向唤醒 Boss 在任务主 worktree 消解冲突，消解失败则转为 `AWAITING_HUMAN`。
  - **验收标准**：Git 集成测试覆盖“2 个并行 Worker 无冲突自动合并”与“刻意构造同文件冲突 → 触发 Boss 消解/人工升级”两种场景。

- [x] **P2-04 实现 Reviewer 独立审阅与自动返工循环（上限 2 轮）**
  - **依赖**：`P2-03`
  - **范围**：合并完成后自动采集完整 `git diff` + Plan 验收清单 + Worker 测试结果喂给配置的 Reviewer Agent，输出结构化 `ReviewResult`（`PASS` / `CHANGES_REQUESTED` + 精确问题列表）；打回时自动定向驱动对应 Worker 返工（上限 2 轮，超限转 `AWAITING_HUMAN`）。
  - **验收标准**：Mock Reviewer 集成测试验证“第 1 轮打回 → Worker 返工 → 第 2 轮通过”与“连续 2 轮未通过 → 停止循环并请求人工介入”。

- [x] **P2-05 接入 Antigravity (`agy` CLI) / Gemini CLI Adapter**
  - **依赖**：`P1-05`
  - **范围**：实现 `AgyAdapter`（支持本机安装官方 `agy` CLI 或 `gemini` CLI），纳入 `EngineRegistry` 与角色配置下拉列表（默认推荐作为 Boss 引擎），并补充可配置自定义 CLI 命令模板作为通用兜底。
  - **验收标准**：fixture 单测通过；若本机已安装 `agy`/`gemini` 则端到端 smoke test 通过，未安装时界面清晰提示安装指引。

- [x] **P2-06 前端落地像素办公室工位舞台与 Plan 审批交互**
  - **依赖**：`P1-12`, `P2-02`, `P2-04`
  - **范围**：
    - 激活顶部「多 Agent 模式」开关：关闭时隐藏舞台保持单 Agent 极简态，开启后平滑展开方案 A 像素办公室工位舞台；
    - 渲染 Boss / Worker-1..N / Reviewer 像素工位卡片（动态头像动画：敲键盘/思考/审阅/冒汗/庆祝 + 实时对话气泡）；
    - 点击任意工位节点自动筛选下方适量 SSE 流与该节点的实时 Diff；
    - 新增像素风 Plan 审批卡片（展示 DAG 切片、可改派模型、一键批准或提意见打回）及角色编队配置弹窗。
  - **验收标准**：在浏览器端跑通一次完整的“开启多 Agent 模式 → Boss 出 Plan → 批准 → 2 个像素小人并行编码 → Reviewer 验收通过”全流程演示。

---

## Phase 3：额度耗尽 Handoff 接管 + 图文 HTML 验收报告 + 安全代码落地

**阶段目标**：解决多模型实战中的“半路没额度”痛点与“验收后交付审阅/安全合码”闭环。

- [x] **P3-01 实现多信号限流探测器（`QuotaDetector`）与现场安全冻结**
  - **依赖**：`P1-05`
  - **范围**：在各 Adapter 中统一捕获 HTTP 429、`rate_limit`、`insufficient_quota`、`RESOURCE_EXHAUSTED`、认证失效及心跳超时信号；触发时立即终止失控进程、保留 Worktree 磁盘全部改动、将节点置为 `PAUSED_QUOTA` 并广播 `node.quota_exceeded` 事件。
  - **验收标准**：针对 `codex`/`pi`/`claude` 各自限流报错样本的单元测试全绿，验证现场文件零丢失。

- [x] **P3-02 实现标准化 Handoff 快照生成器与混合接管机制**
  - **依赖**：`P3-01`, `P1-10`
  - **范围**：实现 `SnapshotBuilder` 自动汇总「任务目标 + 当前节点 Brief + 磁盘真实 `git diff --stat` + 近期关键步骤 + 已踩坑报错记录」为 `HandoffBundle`（存库并支持导出 Markdown）；实现 `POST /api/tasks/:id/nodes/:nodeId/handoff` 在**同一个 Worktree** 唤醒新 Agent 续跑；支持可选的角色/任务级“自动备选链”无人值守切换。
  - **验收标准**：集成测试验证节点触发限流暂停后，导出 `HANDOFF.md` 内容准确反映磁盘改动，一键切到另一个 Agent 后能在同一目录无缝接续完成任务。

- [x] **P3-03 实现图文并茂的离线单文件 HTML 验收报告生成器**
  - **依赖**：`P2-04`, `P1-10`
  - **范围**：构建“确定性采集（真实 `git diff`、文件变更统计、节点耗时与协作轨迹、测试退出码）+ AI 语义增强（分模块白话解读、调用链/架构 Mermaid→SVG 图、Review 拦截隐患摘要）”管线，输出零外部 CDN 依赖的单文件离线 HTML 至 `~/.crewdesk/reports/task-<id>.html`，暴露 `GET /api/tasks/:id/report`。
  - **验收标准**：生成的 HTML 断网在浏览器直接打开样式完整、SVG 图表清晰、Diff 折叠高亮正常且与真实 `git diff` 逐行一致。

- [x] **P3-04 实现安全代码落地接口（绝不自动 commit/push）**
  - **依赖**：`P1-09`, `P3-03`
  - **范围**：实现 `POST /api/tasks/:id/land`，支持 4 种用户显式动作：`merge_uncommitted`（将改动以未提交状态应用回主工作区）、`export_patch`（导出 `.patch`）、`keep_branch`（保留分支仅清理 UI 活跃态）、`discard`（安全清理 worktree 与临时分支）；前置校验主工作区是否存在冲突风险。
  - **验收标准**：Git 集成测试验证 4 种落地动作全部安全可控，且全过程零自动 `git commit` / `git push`。

- [x] **P3-05 前端落地限流接管弹窗、HTML 报告预览与代码落地操作条**
  - **依赖**：`P2-06`, `P3-02`~`P3-04`
  - **范围**：实现像素风限流告警红点 + 冒汗头像 + Handoff 弹窗（一键复制导出 Markdown / 选新 Agent 无缝接管 / 配置自动备选链）、验收后内嵌 HTML 报告预览模态框（支持浏览器新标签页打开与下载）、以及顶部/底部一键代码落地确认条。
  - **验收标准**：端到端验证手动/限流切换接管、查看离线 HTML 报告、一键将改动安全合回主仓库工作区。

---

## Phase 4（后续迭代）：体验精修与原生桌面端打包

- [x] **P4-00A 项目文件夹模型、SQLite 存量自动迁移与 `/api/projects` CRUD**
  - **范围**：新增 `Project` 与 `WorktreeHooksConfig` 协议；新增 `projects` 表与 `tasks.project_id` 幂等迁移（启动时自动把存量任务按 `target_dir` 归类）；实现 `/api/projects` 列表、创建、重命名、置顶、删除，以及从项目创建会话和会话重命名。
- [x] **P4-00B 项目级 Worktree 初始化钩子（`.crewdesk.yaml` + UI 配置）**
  - **范围**：实现零依赖 `.crewdesk.yaml` 解析与 UI 合并；创建主 Worktree 与并行子 Worktree 时安全执行 `copyFiles`、`symlinkDirs`、`setupCommands` 与环境变量注入，清理前自动摘除自定义软链，禁止路径穿越。
- [x] **P4-00C 项目 Git 分支与 Worktree 实时检视接口**
  - **范围**：暴露 `GET /api/projects/:id/git` 与 `POST /api/projects/:id/worktrees/prune`，采集本地分支、当前分支、脏文件数、远端、所有 Worktree 与关联任务，安全清理孤立 CrewDesk Worktree。
- [x] **P4-00D 左侧边栏项目文件夹模式重构与项目设置弹窗**
  - **范围**：侧栏重构为紧凑树形「项目文件夹 → 会话列表」（支持置顶、折叠、项目内直接新建会话、会话快速重命名/删除）；新增像素风三页签项目设置弹窗（常规 / Git 与 Worktree / Worktree 钩子）。
- [x] **P4-01A 外部应用探测、安全直达与全局高信号 SSE 事件流**
  - **范围**：扩展 `@crewdesk/shared` 外部应用与高信号事件协议；实现 `externalOpener.ts` 跨平台探测及路径白名单校验、`GET /api/system/external-apps`、`POST /api/system/open-external` 与 `GET /api/events` 低带宽跨任务通知流。
- [x] **P4-01B 桌面友好宿主桥接层与跨任务通知中心**
  - **范围**：新增 `CrewDeskHostBridge`（`window.__CREWDESK_HOST__` 注入优先级与浏览器 Notification / 标题角标降级）、`notificationCenter` 跃迁去重逻辑，以及 `useCrewStore` 全局 SSE 订阅与通知/过滤偏好持久化。
- [x] **P4-01C 外部直达下拉按钮、侧栏全局搜索过滤与 `⌘K` 命令面板**
  - **范围**：在顶栏与项目 Worktree 列表集成外部打开组合按钮；在顶栏新增通知静音开关与 `⌘K` 入口；侧栏支持关键字搜索与状态胶囊过滤；新增 `CommandPaletteModal` 支持键盘模糊跳转。
- [x] **P4-01D 全量门禁与 `ego-browser` 端到端验收**
  - **范围**：完成跨任务通知桥接、外部直达菜单、侧栏过滤与 `⌘K` 快速跳转的端到端可视化测试与截图留档，通过全包 `typecheck` / `test` / `build` / `git diff --check`。
- [ ] **P4-01 方案 A 交互深度打磨**
  - **范围**：支持像素舞台一键折叠、可拖拽分屏比例、Diff 双栏（Side-by-Side）与全屏模式、全局多任务像素办公室总览视图、常用快捷键。
- [ ] **P4-02 原生桌面端打包（Electron / Tauri）**
  - **范围**：新增 `packages/desktop` 包装本地 Daemon 与前端静态构建产物，接入 macOS 原生系统通知（Plan 待审批 / 额度耗尽 / 验收完成提醒）与开机/托盘常驻能力。
- [ ] **P4-03 开源发布与生态扩展**
  - **范围**：补充贡献指南（`CONTRIBUTING.md`）、自定义 CLI Adapter 扩展文档、Demo 录屏 GIF 与 GitHub Actions CI（lint + typecheck + test）。
