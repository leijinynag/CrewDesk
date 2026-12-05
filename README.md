# CrewDesk

> **你的本地多 Agent 编程工作台与像素办公室。**
> 默认是一个清爽集中的单 Agent 统一界面；需要攻坚复杂需求时，一键开启「多 Agent 模式」，让 Boss 拆解方案、并行唤醒多个本地 CLI Worker 协同编码、由独立 Reviewer 找 Bug 把关，并输出图文并茂的离线 HTML 验收报告。

[![License: MIT](https://img.shields.io/badge/License-MIT-F4C95D.svg?style=flat-square&labelColor=7A1E2C)](./LICENSE)
[![Status: Design & Prototyping](https://img.shields.io/badge/Status-Phase%200%20Ready-2F7D4E.svg?style=flat-square&labelColor=3B2D26)](./tasks.md)

---

## 为什么做 CrewDesk？

日常写代码时，我们常常希望组合不同模型的最强项——比如用 **Antigravity / Gemini** 做全局架构规划、用 **Codex** 或 **Pi (DeepSeek)** 高效写代码、再用找 Bug 更敏锐的 **Claude** 做 Code Review。但它们分散在不同的客户端和 CLI 中，手工来回复制上下文、切窗口、盯进度、处理限流极其繁琐。

**CrewDesk** 用你本机已有的 CLI 订阅工具，在一个本地界面里解决这些痛点：

- **默认极简 · 按需多 Agent**：每个任务默认直连 1 个本地 Agent（当统一工作台用）；点击顶部开关即可随时升级为「多 Agent 协作模式」。
- **多任务强隔离**：支持同时并行跑多个 Coding 或通用任务；Git 仓库自动启用 `git worktree` 隔离，单任务内多 Worker 并行采用独立 sub-worktree + 依赖软链复用 + 自动合并。
- **像素办公室 × 工程可视化**：致敬 [Munder Difflin](https://github.com/HarnessMD/munder-difflin) 的复古像素工位趣味感，同时坚持结构化 RPC/JSON 事件流（零 `node-pty` 脏文本），提供折叠式适量 SSE 节点流与实时代码 Diff。
- **额度耗尽无缝接管（Quota Handoff）**：上下文真相保存在 CrewDesk 本地，遇到 429/限流时自动冻结 worktree 现场并生成标准化 `HandoffBundle` 快照，支持一键导出 Markdown 或换另一个本地 Agent 在同一目录无缝续写（支持可选自动备选链）。
- **图文并茂的离线 HTML 验收报告**：绝不自动 `git commit` / `git push`；验收通过后自动拼装单文件离线 HTML 报告（真实高亮 Diff + 模块调用链 SVG 图 + AI 分模块解读 + 测试/Review 结论），并由你一键决定合并、导出 Patch 或丢弃。

---

## 文档与原型导航

- 📐 **完整技术方案**：[docs/TECHNICAL_DESIGN.md](./docs/TECHNICAL_DESIGN.md)
- ✅ **分期开发任务拆解**：[tasks.md](./tasks.md)
- 🎨 **交互原型预览**：[prototypes/ui-prototypes.html](./prototypes/ui-prototypes.html)（可直接用浏览器打开体验方案 A/B/C 交互原型，最终选定方案 A 为基调）

---

## 技术栈概览

- **架构模式**：本地守护服务（Local Daemon）+ Web 前端，先跑本地服务 + 浏览器调试，后期平滑封装 Electron / Tauri 桌面端
- **后端**：Node.js + TypeScript + Hono + Node 原生 `node:sqlite` + SSE
- **前端**：React + Vite + Tailwind CSS + Zustand
- **工程组织**：`pnpm` Monorepo（`@crewdesk/shared`、`@crewdesk/daemon`、`@crewdesk/web`）
- **优先支持引擎**：`codex`、`pi`、`claude`、`agy`（Antigravity CLI）/ `gemini`

---

## 路线图

- [x] **Phase 0**：需求对齐、3 版交互原型验证、技术方案沉淀与任务拆解
- [ ] **Phase 1**：Monorepo 骨架 + 本地 Daemon/SQLite/SSE + `codex`/`pi`/`claude` Adapter + 单 Agent 极简工作台 + Worktree 实时 Diff
- [ ] **Phase 2**：顶部多 Agent 模式开关 + 像素办公室舞台 + Boss Plan 审批 + 多 Worker 并行 sub-worktree + Reviewer 审阅返工闭环 + `agy` 接入
- [ ] **Phase 3**：429 限流探测与跨引擎 Handoff 接管 + 离线单文件图文 HTML 验收报告 + 一键安全代码落地
- [ ] **Phase 4**：交互深度打磨与原生桌面端打包

详细里程碑与每个切片的验收标准见 [tasks.md](./tasks.md)。

---

## License

本项目基于 [MIT License](./LICENSE) 开源。
