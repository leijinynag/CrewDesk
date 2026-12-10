# CrewDesk 多 Agent 协作架构升级任务清单（Tasks · Multi-Agent v2）

> 对应技术方案：[multi_agent_crew_room_design.md](file:///Users/leijinyang.686/.gemini/antigravity/brain/f81cd986-4d5d-4f33-8f48-9e5f85267498/multi_agent_crew_room_design.md)。
> 本清单独立于历史迭代主清单 [tasks.md](./tasks.md)，按 **阶段 1 → 阶段 2 → 阶段 3** 严格依赖顺序拆解。每个切片均为可独立验证、可独立勾选的最小工程交付单元；每完成一个切片并通过 `pnpm typecheck`、`pnpm test`、`git diff --check` 后同步勾选复选框。

---

## 阶段 1：多仓库项目 + 真·工程级多份 `PLAN.md` + 工作流模式升级

**阶段目标**：保留并升级现有默认工作流模式（`Planner -> Worker -> Reviewer`）：项目支持“1 主仓库 + N 次仓库”与按需 Worktree 隔离（同仓库活跃 Worker < 2 免子 Worktree）；各 CLI 适配器接入原生 Plan Mode 产出完整 `PLAN.md` 文档并支持单会话多份 Plan；Worker 获得完整架构上下文与上游真实变更摘要，合并后自动跑 `verifyCommands` 硬门禁。

### 1.1 多仓库项目工作区与按需隔离引擎
- [x] **MA-1-01 扩展共享协议与数据库多仓库/角色模板/Plan 基础表结构**
  - **依赖**：无
  - **范围**：
    - 在 `packages/shared/src/protocol.ts` 新增 `SecondaryRepoSchema`、`WorktreeIsolationModeSchema`、`CrewRoleTemplateSchema`、`TaskPlanStatusSchema`、`PlanDispatchSubtaskSchema`、`TaskPlanSchema` 及 `TeamSubModeSchema`（`'workflow' | 'group_chat'`）。
    - 在 `packages/daemon/src/db/schema.ts`、`database.ts`、`repositories.ts` 完成幂等迁移：`projects` 表新增 `secondary_repos_json`、`worktree_isolation_mode`、`role_templates_json`；`tasks` 表新增 `team_sub_mode`、`active_plan_id`；新建 `task_plans` 表与完整 CRUD。
  - **验收标准**：存量 SQLite 数据库无缝升级无报错；新协议与 `task_plans` CRUD 单测全绿。

- [x] **MA-1-02 实现多仓库配置接口与 `RepoConcurrencyGuard` 按需隔离调度**
  - **依赖**：`MA-1-01`
  - **范围**：
    - 扩展 `PATCH /api/projects/:id` 支持增删次仓库（校验目录存在并自动检测 `isGitRepo`）与切换 `worktreeIsolationMode`（默认 `'direct'`，可选 `'worktree'`）。
    - 新增 `packages/daemon/src/git/repoConcurrency.ts`，按规范化 `repoRoot` 追踪活跃写操作计数：同仓库活跃 Worker `< 2` 时直写目标目录免子 Worktree；同仓库活跃 Worker `≥ 2` 时自动拉临时子 Worktree 并在波次结束三方合并。
    - 前端 `ProjectSettingsModal.tsx` 常规/仓库区增加「次仓库列表」与「会话隔离开关」配置。
  - **验收标准**：新增 `repoConcurrency.test.ts`，覆盖跨仓库并发免子 Worktree、单仓库单 Worker 免子 Worktree、单仓库并发 ≥ 2 自动拉子 Worktree 并合并三种路径。

### 1.2 原生 Plan Mode 与多份 `PLAN.md` 引擎
- [x] **MA-1-03 统一 CLI 适配器原生 Plan / Readonly 模式参数映射**
  - **依赖**：`MA-1-01`
  - **范围**：
    - 扩展 `AgentRunOptions.executionMode`（`'auto' | 'plan' | 'readonly'`）并统一接入：`agy`（`--mode plan`）、`claude`（`--permission-mode plan`）、`codex`（`--sandbox read-only`）、`pi`（只读调研系统约束）。
    - 对不识别新 flag 的旧版 CLI 实现受控错误探测与提示词降级回退。
  - **验收标准**：适配器参数拼装与降级单测全绿，确保规划期不会误改业务代码。

- [x] **MA-1-04 实现 `PlanManager` 与会话级多份 `PLAN.md` REST 接口**
  - **依赖**：`MA-1-01`, `MA-1-03`
  - **范围**：
    - 新增 `packages/daemon/src/orchestrator/planManager.ts`：解析 Boss 输出的完整工程级 Markdown 正文 + 末尾 `crewdesk-manifest` JSON 块，自动落盘 `.crewdesk/plans/<taskId>/plan-NN-<slug>.md` 并持久化到 `task_plans` 表；支持同一会话连续产出 Plan #1 / Plan #2 / Plan #3。
    - 改造 `bossPlanner.ts` 接入 `PlanManager`，保留对旧 `BossPlan` JSON 的兼容解析。
    - 暴露 `GET /api/tasks/:id/plans`、`POST /api/tasks/:id/plans`、`PATCH /api/tasks/:id/plans/:planId`（支持前端在线编辑保存 `PLAN.md`）。
  - **验收标准**：新增 `planManager.test.ts`，覆盖多份 Plan 编号递增、Markdown+Manifest 提取、在线编辑回写磁盘与非法 Manifest 重试纠错。

### 1.3 富上下文交接、验证硬门禁与 `Plans (N)` 抽屉
- [x] **MA-1-05 升级 `DagScheduler` 富上下文交接、并发上限与 `verifyCommands` 硬门禁**
  - **依赖**：`MA-1-02`, `MA-1-04`
  - **范围**：
    - 升级 `dagScheduler.ts` 中 `buildWorkerPrompt`：注入 `PLAN.md` 绝对路径、全局架构摘要、对应章节正文、同波次其他 Worker 文件所有权边界，以及前置 Wave 真实 `git diff --stat` 与产出摘要。
    - 波次并发引入 `maxConcurrency` 池（默认 `3`），避免大波次打爆限流；对接 `RepoConcurrencyGuard` 实现按仓库按需子 Worktree。
    - 波次合并完成后在对应仓库真实执行 `verifyCommands`（支持 `AbortSignal` 与超时进程组清理），将退出码与报错日志广播至 SSE 并喂给 `ReviewRunner`（门禁失败禁止 Reviewer 直接 `PASS`）。
  - **验收标准**：更新并补充 `dagScheduler.test.ts` 与 `multiOrchestrator.test.ts`，验证富上下文注入、并发池限制与 `verifyCommands` 失败拦截 PASS 触发返工。

- [x] **MA-1-06 前端 `Plans (N)` 抽屉、Markdown 审批编辑与阶段 1 E2E 验收**
  - **依赖**：`MA-1-04`, `MA-1-05`
  - **范围**：
    - 新增 `PlansDrawer.tsx` 并在 `TopBar.tsx` 挂载 `Plans (N)` 入口：展示本会话全部 Plan 列表与状态徽章，支持 Markdown 预览与源码编辑保存。
    - 升级工作流审批卡片渲染完整 `PLAN.md` 摘要、各切片所属仓库标签及审批改派；`DiffDrawer` 在 `direct` 模式下明确提示当前直改主工作区。
    - 在隔离环境用 `ego-browser` 完成阶段 1 全链路可视化验收与截图留档。
  - **验收标准**：全量 `pnpm typecheck` / `pnpm test` / `pnpm build` / `git diff --check` 全绿，`ego-browser` 验收通过。

---

## 阶段 2：角色模板/Skill + 群聊模式（Crew Room）与 `@mention` 协作

**阶段目标**：在团队模式下新增 **「群聊模式」** 与工作流模式并存；支持项目级角色模板（含跨仓库绑定与专属 Prompt/Skill）；进入群聊全员常驻工位休眠待命，通过共享消息板 + 显式 `@mention` 唤醒持久化 `sessionId` 成员实时讨论、共创 `PLAN.md`，并支持一键转入工作流执行。

### 2.1 角色模板/Skill 与持久化成员存储
- [ ] **MA-2-01 新增 `crew_members`、`team_messages` 表与项目级角色模板配置**
  - **依赖**：`MA-1-01`
  - **范围**：
    - 在 `protocol.ts` 定义 `CrewMemberSchema`、`TeamMessageSchema`、`PostBoardMessageRequestSchema`、`BoardEvent` 类型。
    - 在 `schema.ts`、`database.ts`、`repositories.ts` 落地 `crew_members` 与 `team_messages` 表迁移及 CRUD（含 `afterSeq` 增量查询与 `last_read_msg_seq` 游标更新）。
    - 在 `ProjectSettingsModal.tsx` 新增 **「团队角色模板」** 页签：内置「全栈跨仓库（架构/前端/后端/审阅）」与「单仓库精简」一键预设，支持自定义 `@handle`、引擎/模型、仓库别名、`writable` 开关、`systemPrompt` 与 `skillPaths`。
  - **验收标准**：角色模板保存/加载与双表 CRUD 单测全绿，支持跨仓库别名绑定校验。

### 2.2 共享消息板路由器与一键转工作流桥接
- [ ] **MA-2-02 实现 `TeamBoardRouter` 核心状态机与 `@mention` 唤醒路由**
  - **依赖**：`MA-1-02`, `MA-2-01`
  - **范围**：
    - 新增 `packages/daemon/src/orchestrator/teamBoardRouter.ts`：
      - 切入 `group_chat` 子模式时按项目角色模板（或本机可用引擎默认配置）初始化持久化 `crew_members`（初始全部 `waiting`，0 Token 消耗）。
      - 实现显式 `@handle` 解析、单成员串行收件箱排队（工作中收到新 `@` 自动合并待消费队列）、增量消息投递（仅喂 `seq > last_read_msg_seq`）并复用成员原生持久化 `sessionId`；首轮自动注入角色 `systemPrompt` 与读取到的 `skillPaths` 摘要。
      - 对接 `RepoConcurrencyGuard`：单人写码或跨仓库并行直写对应目录，同仓库 ≥ 2 人并行自动隔离合并。
    - 暴露 REST 接口：`GET/POST /api/tasks/:id/board/messages`、`GET/POST/PATCH/DELETE /api/tasks/:id/crew`、`PATCH /api/tasks/:id/mode`（扩展 `teamSubMode`）。
  - **验收标准**：新增 `teamBoardRouter.test.ts`，覆盖显式 `@` 唤醒、无 `@` 不唤醒、串行收件箱合并、跨仓库并发免隔离与持久化 `sessionId` 续接。

- [ ] **MA-2-03 实现群聊 `PLAN.md` 共创评审与一键转入工作流执行**
  - **依赖**：`MA-1-04`, `MA-2-02`
  - **范围**：
    - 支持成员在群聊中产出或修订指定 `planId` 的 `PLAN.md` 并同步回 `task_plans` 表与磁盘文件。
    - 暴露 `POST /api/tasks/:id/plans/:planId/dispatch-workflow`：若草稿尚无合法 `manifest`，先唤醒 `@boss` 基于最新 `PLAN.md` 提取并校验调度清单，随后无缝切至 `workflow` 子模式进入审批/执行闭环。
  - **验收标准**：集成测试验证“群聊起草 Plan → `@reviewer` 提意见 → `@boss` 修订 → 一键转入工作流跑通 DAG”端到端闭环。

### 2.3 群聊高信噪比 UI 与工位详情联动
- [ ] **MA-2-04 前端团队子模式切换、群聊主频道与阶段 2 E2E 验收**
  - **依赖**：`MA-1-06`, `MA-2-02`, `MA-2-03`
  - **范围**：
    - `TopBar.tsx` 在团队模式下提供 `工作流 | 群聊` 紧凑子模式开关。
    - 新增 `GroupChatChannel.tsx`：高信噪比共享群聊气泡流（隐藏冗长工具日志，点击像素工位打开该成员的独立 `ChatWindow` 查看详细工具/思考流）；输入框支持输入 `@` 弹出成员自动补全与快捷 `@` 胶囊。
    - `PlansDrawer.tsx` 增加「`@` 成员评审」与「转入工作流执行」快捷操作按钮。
    - 隔离环境 `ego-browser` 端到端可视化验收与截图留档。
  - **验收标准**：全量门禁全绿，`ego-browser` 实测群聊 `@` 补全、多成员接力、工位详情窗分离与一键转工作流均正常。

---

## 阶段 3：执行期 `crewdesk-say` 实时互聊 + 防失控护栏 + 像素办公室联动

**阶段目标**：打通成员在**写代码做到一半时**主动向队友提问/同步接口的实时通信通道（零侵入外部 CLI），配齐防死循环与环形死锁护栏，并在像素办公室呈现成员间实时飞纸飞机与对话气泡的生动协作体验。

### 3.1 执行中途实时通信网关（`crewdesk-say`）
- [ ] **MA-3-01 实现本地受限通信网关与跨平台 `crewdesk-say` 脚本注入**
  - **依赖**：`MA-2-02`
  - **范围**：
    - Daemon 新增回环受限路由（校验任务级随机 `CREWDESK_BOARD_TOKEN`）：`POST /api/tasks/:id/board/agent-say` 与 `GET /api/tasks/:id/board/wait-reply`（事件挂起 + 超时优雅返回）。
    - 启动时在 `~/.crewdesk/bin/crewdesk-say` 生成零依赖 Node 可执行脚本；拉起群聊成员子进程时自动注入 `PATH`、`CREWDESK_BOARD_URL`、`CREWDESK_BOARD_TOKEN`、`CREWDESK_TASK_ID`、`CREWDESK_MEMBER`，使所有 CLI 引擎零改动即可中途发消息或 `--wait` 等答复。
  - **验收标准**：Mock 子进程端到端测试验证 Worker 执行中途调用 `crewdesk-say --to @backend --wait` 实时唤醒对方、拿到回复后继续完成代码修改。

### 3.2 防死循环、防死锁与成本护栏
- [ ] **MA-3-02 实现自动跳数限制、环形等待死锁拦截与一键暂停全体**
  - **依赖**：`MA-3-01`
  - **范围**：
    - `TeamBoardRouter` 追踪消息 `hopCount`（人类发言归零，Agent 间自动唤醒递增），达到 `maxAutoHops`（默认 `6`，可配置）自动停止派发、发布 `@human` 提示并触发桌面通知。
    - 维护 `waitingOn` 等待图，检测到 `A -> B -> A` 环形 `--wait` 立即拒绝阻塞并返回可读引导。
    - 强化 `writable: false` 只读成员以只读/Plan 模式运行；顶栏「停止」在群聊模式调用 `POST /api/tasks/:id/board/pause-all` 一键终止全体活跃成员并清空待唤醒队列。
  - **验收标准**：单元测试覆盖 6 跳熔断、环形死锁拦截、只读权限约束与一键暂停回收全部子进程无孤儿残留。

### 3.3 像素办公室实时互动与收官验收
- [ ] **MA-3-03 像素办公室常驻工位、纸飞机点对点连线与阶段 3 全量 E2E 验收**
  - **依赖**：`MA-2-04`, `MA-3-01`, `MA-3-02`
  - **范围**：
    - 扩展 `OfficeScene.tsx` / `OfficeEffects.tsx` / `PetBubble.tsx`：群聊模式下全员常驻工位（休眠/工作中/限流态分明）；收到含 `mentions` 的 `board.message` 时播放「发送者工位 → 目标工位」点对点纸飞机飞行动效并在双方头顶弹出实时对话摘要气泡。
    - 完成 3 阶段全量回归测试与隔离环境 `ego-browser` 端到端可视化验收，更新 `walkthrough.md`。
  - **验收标准**：`pnpm typecheck`、`pnpm test`、`pnpm build`、`git diff --check` 全绿；`ego-browser` 端到端实测完整闭环并留存验收截图。
