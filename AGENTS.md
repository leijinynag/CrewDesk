# CrewDesk 仓库规范与代码不变量

> 本文件沉淀本仓库的核心架构约束，供所有后续切片遵循。新增代码前请先通读；任何违反下述不变量的改动都应被拦下。

## 工程基建

- 使用 `pnpm` Monorepo，`packages/*` 下为 `@crewdesk/shared`、`@crewdesk/daemon`、`@crewdesk/web` 三个包。
- TypeScript 全程开启 `strict`，**禁止使用 `any`**；不确定的 JSON 值统一声明为 `unknown`，经 Zod 校验收窄后再使用。
- 提交前必须依次通过 `pnpm typecheck`、`pnpm test`、`git diff --check`。

## 协议与数据

- 所有跨进程 / HTTP / SSE / CLI JSON 载荷都必须走 `@crewdesk/shared` 中的 Zod Schema 校验，禁止手写重复 interface 造成运行时校验与类型漂移。
- 新增协议字段先修改 `packages/shared/src/protocol.ts`；Schema 与 `z.infer` 类型一一对应，消费方通过类型自动获得新字段。

## Daemon 安全边界

- Daemon 仅监听 `127.0.0.1`，绝不绑定公网地址。
- **绝不自动执行 `git commit` 或 `git push`**；代码落地只提供“合并到工作区 / 导出补丁 / 保留分支 / 丢弃”等需人工确认的动作。
- 所有异步 CLI 子进程任务必须支持 `AbortSignal` 取消，并在取消 / 退出时回收整组子进程，不留孤儿进程。

## 注释与可维护性

- 关键状态机、并发锁、边界保护与协议约束必须写清晰中文注释，解释“为什么”与不变量，不逐行复述代码。
- 路径与错误消息要清晰可读，不静默吞错。

## 任务进度同步

- 每次完成一个独立模块 / 切片并通过门禁验证后，必须同步更新 `tasks.md` 中对应任务的复选框状态（`- [ ]` → `- [x]`）。

## 仓库不可变文件

- 禁止修改：`README.md`、`LICENSE`、`.gitignore`、`.editorconfig`、`docs/TECHNICAL_DESIGN.md`、`prototypes/ui-prototypes.html`。
