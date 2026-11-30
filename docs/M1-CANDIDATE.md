# M1 候选实现基线（0.10.1）

> 状态：**可安装候选版本，不是真机验收通过记录**。  
> 基线：`main` 为 `9c66f117da5df4f65564785b13b707f4aa227fc4`；PR #9 起始 HEAD 为 `6d4b56e70fc02b93b098a54a6978709d6f949fa5`。  
> 数据：SQLite schema v16。  
> 验证：本机 `npm test` 51 项全部通过，使用真实 SQLite、独立 MCP/worker Node 进程与测试 CLI。  
> 未验证：真实 Antigravity/Codex 原生接管、真实宿主重启、原生完成唤醒与目标 Mac 安装。未验证项不得记为通过。

## 1. 本轮实现范围

### 1.1 统一占用与派工

- `control` 是 runner、PTY、verify、apply、takeover 和恢复的唯一工作树占用。所有入口共用版本号、引用、进程指纹和人工解除审计。
- `dispatches` 以 `UNIQUE(project, request_id)` 跨通道去重，保留 `queued → maybe_sent → confirmed` 意图/回执，发送资格通过 `claimSend` 原子领取；不确定发送不自动重放。
- `process-ownership.mjs` 使用 PID、PGID、启动时间和命令行指纹判断进程归属，避免仅凭 PID 释放或误杀复用进程。
- 只有原始 PID、没有指纹的恢复与接管入口会把存活 PID 视为未核对占用，不再把“无法证明已退出”误判成可释放。
- 终端服务关闭时先保留占用，再停止 PTY；只有在退出确认后才释放普通终端，无法确认则保留未知占用。
- 迁移时归档旧跨通道重复派工，并对活动任务和控制权做首次对账。

### 1.2 B3 人工接管

`takeovers` 状态机为 `stopping → stopped → manual → returning/returned`，异常路径为 `blocked/cancelled`。

- 接管前必须确认准确 Codex 路径和版本；`codex resume --help` 缺少会话参数时保持关闭。
- `takeover_task` 先停止当前受管 run 并等待 runner/CLI 退出，再转移控制；不直接抢占运行中的进程。
- `takeover_resume` 使用 `codex resume <SESSION_ID>`，目录必须仍是原候选，候选 HEAD 变化时拒绝。
- 人工控制期间自动 `start_task`、续聊修复、验证、回写和恢复均受同一占用阻断。
- 人工终端自然退出或 `takeover_return` 主动停止后，控制保持到显式归还；归还重新审计候选、作废旧验证与回写授权、消费旧语义复核，再释放控制。
- 无法确认退出、路径/版本变化或控制版本变化时保持人工或未知，不自动抢回。

### 1.3 C 预算、取消与恢复

- workflow 总时限 60 分钟，单 run 20 分钟；续聊沿用原 workflow 截止时间。
- 每个 workflow 最多 8 次模型 CLI 启动，`workflow_launches` 在派发前预留，`task_id` 幂等去重。
- 同一 workflow 最多两轮自动返修；第三轮在创建任务前拒绝。
- 全局并发上限 2，计入活动任务和 `applying` 回写阶段；创建、worker 启动前、托管验证和回写入口都执行重检，同一工作树仍由统一占用保证单写者。
- 取消覆盖 runner、verify stage、相关 terminal、takeover 与派工；启动事务前、领取发送后和 spawn 后都复核停止意图。
- worker/runner 异常退出时不重放写入：CLI 仍存活则保留未知占用，重启对账；进程证据消失后才标记中断/取消并释放。
- `recover_task` 和 `recover_apply` 使用进程指纹与 journal 完成标记，不依赖陈旧 PID。

## 2. 参考源码对照记录

以下为按 PRD 固定提交阅读并采用的设计模式；本轮**没有**引入 T3、Orca 或 Herdr 的运行时、依赖或整包代码。

| 参考仓库 | 固定提交 | 实际对照文件 | 采用方式 | 本仓库落点 |
| --- | --- | --- | --- | --- |
| [T3 Code](https://github.com/pingdotgg/t3code) | `2933415` | `apps/server/src/orchestration-v2/EffectOutbox.ts`、`EffectWorker.ts`、`EventSink.ts`、`EventSink.test.ts`、`EffectWorker.test.ts` | 设计参考 | `dispatches` 持久意图/领取/回执；`worker` 领取与取消；`task_events` 事件记录。没有照搬 Effect 服务层或事件平台。 |
| [Orca](https://github.com/stablyai/orca) | `aa7691f` | `src/main/codex/app-server/codex-app-server-connection.ts`、`codex-app-server-handshake.ts`、`src/shared/agent-session/conversation-context/agent-session-continuation.ts` | 设计参考 | `terminal.mjs` 的 PTY 生命周期、进程指纹与退出确认；`takeover.mjs` 的准确 session 恢复与控制权交接。没有引入 Orca 桌面壳、账号或凭据管理。 |

对照结论：

- T3 的 outbox 重点是“意图先落盘、领取可恢复、失败不假装成功”。本仓库以 SQLite 唯一键和显式状态实现同等边界，避免为每个入口另建互斥表。
- T3 的 worker/event sink 将执行与事件观察分开。本仓库保留 `worker` 的独立 pipes 和 `progress.mjs` 事件，不让 PTY 屏幕输出冒充原生终态。
- Orca 的连接层在 root exit 已被证明、输出 drain 完成前不宣称退出。本仓库的 `processGroupState`、`stopSession` 和 takeover 停止确认采用同一原则；无法证明时标未知并保留占用。

## 3. 验证证据

| 范围 | 测试入口 | 结果 |
| --- | --- | --- |
| 统一占用、派工去重、跨进程领取、未知 PID 阻止恢复、终端关闭对账、结束回写不误占 | `test/control.test.mjs`、`test/dispatch.test.mjs`、`test/limits.test.mjs`、`test/terminal.test.mjs` | 通过（模拟/真实 SQLite） |
| schema v16、迁移、执行方案持久化 | `test/execution-plan.test.mjs`、`test/baseline.test.mjs` | 通过 |
| 只读、续聊、候选修复、托管验证、回写与恢复 | `test/tasks.test.mjs`、`test/writeback-directories.test.mjs` | 通过（模拟 CLI / 临时 Git） |
| B3 接管状态机、能力门禁、停止确认、原生 resume、人工期间阻断、归还作废旧证据 | `test/takeover.test.mjs` | 通过（模拟 CLI + 真实 PTY/SQLite/MCP） |
| 两并发、跨项目回写并发、20/60 分钟、8 次启动、两轮返修、迟到启动、runner 强退与重启对账 | `test/limits.test.mjs`、`test/tasks.test.mjs` | 通过（模拟 CLI、独立 worker、真实 SQLite/MCP） |
| MCP stdio、工具列表、终端 UI 资源 | `test/server.test.mjs`、`test/terminal.test.mjs` | 通过 |

全量命令：

```sh
npm test
```

本轮结果：`tests 51 / pass 51 / fail 0`。这里的“通过”仅指仓库内模拟与集成测试，不等同于 A01–A48 真机验收通过。

## 4. A01–A48 验收矩阵

状态说明：

- **模拟通过**：仓库测试、模拟 CLI 或临时 Git 覆盖产品入口，可作为候选证据。
- **代码完成，真机待验收**：实现与本地测试存在，但缺少目标 AGY/Codex 实机证据。
- **未验证/关闭**：能力未证明，产品或文档保持关闭/未就绪。
- **M2/M3**：不属于本轮 M1 交付。

| 编号 | 场景 | 当前状态 | 证据与待办 |
| --- | --- | --- | --- |
| A01 | 原生安装与启用 | 代码完成，真机待验收 | 候选包与 `install:local` 已就绪；目标 AGY 加载待验收 |
| A02 | GUI 路径与运行时 | 代码完成，真机待验收 | `doctor` 固定 Node/CLI 路径；PTY 在本机测试通过，AGY 环境待测 |
| A03 | 固定方案持久化 | 模拟通过 | `execution-plan`/`tasks` 测试覆盖重启后方案沿用 |
| A04 | 项目与全局覆盖 | 模拟通过 | 项目覆盖、全局默认与真实工作树解析已测 |
| A05 | 临时指定与 Session Pin | 代码完成，真机待验收 | 请求优先级与内存 Pin 已实现；宿主会话身份仍报告未就绪 |
| A06 | 角色映射与允许列表 | M2 | 本轮仅固定执行端约束 |
| A07 | 备用执行端 | 模拟通过（默认受阻） | 未就绪执行端拒绝；备用自动接手留 M2 |
| A08 | 运行时改配置 | 模拟通过 | 运行中任务保留方案快照；禁用会取消活动任务 |
| A09 | 自然语言自动委派 | 模拟通过 | `start_task` 默认路径已覆盖；真实自然语言链路待目标 Mac |
| A10 | 目标权限与数据 | 模拟通过 | 分析/修复/回写授权分离；输出按数据脱敏 |
| A11 | 依赖与预算 | 模拟通过 | 60/20 分钟、8 次启动、两轮返修、并发 2 已测；真实到期待验收 |
| A12 | 任务包最小范围 | 模拟通过 | 有界差异、文件清单与截断标记已测 |
| A13 | 异步主对话 | 模拟通过 | 任务异步登记，MCP 调用短返回 |
| A14 | 断连与启动回复丢失 | 模拟通过 | `queued/maybe_sent/confirmed` 与跨进程领取已测 |
| A15 | 关闭 AGY 与重载插件 | 未验证 | hc/后台不在 M1；关窗与真实重载待测 |
| A16 | 主模型离线 | 未验证 | 当前只承诺连接内模式与降级说明 |
| A17 | 无后台引擎 | 代码完成，真机待验收 | 连接内生命周期已明确；AGY 实机待测 |
| A18 | 引擎崩溃与系统重启 | 模拟通过（服务恢复） | runner SIGKILL 后保留未知占用，重启对账释放；整机重启待测 |
| A19 | 管道与 MCP 协议 | 模拟通过 | 独立 pipes、stderr、JSON 事件与 MCP stdio 已测 |
| A20 | hc 终端与原生事件 | M3 | 未引入 hc 运行时 |
| A21 | 三端首次 review | M1：Codex 模拟通过 | Codex 探针与只读测试通过；三端待 M2 |
| A22 | review 继续与转 fix | 模拟通过 | 准确 session、候选绑定、接管期间停写已测 |
| A23 | 多会话与目录变更 | 模拟通过 | session ID、目录和 binding 不一致时拒绝 |
| A24 | MCP、hooks 与 provider | 代码完成，真机待验收 | 仅记录可观察参数；真实 provider/hook 行为待测 |
| A25 | 增量基线初始化 worktree | 模拟通过 | 临时 Git 仓库覆盖脏增量与候选 |
| A26 | 新增、删除与重命名 | 模拟通过 | 新目录、逐项记录与回写恢复已测 |
| A27 | 内容类型与索引边界 | 模拟通过 | 指纹、索引与符号链接边界测试 |
| A28 | 增量缺口与敏感文件 | 模拟通过（部分） | 缺内容受阻；真实大仓库规模待测 |
| A29 | 独立依赖与测试 | 部分完成 | 当前不承诺完整依赖克隆重建；待 M1 真机/后续 |
| A30 | 退出 0 但任务受阻 | 模拟通过 | 缺原生终态仍判受阻 |
| A31 | 模型声称测试通过 | 模拟通过 | `file_checks` 与命令执行证据分离 |
| A32 | 验证版本与权限 | 模拟通过 | 候选、环境、argv、退出与截断绑定已测 |
| A33 | 自动返修上限 | 模拟通过 | 两轮后第三轮在创建前拒绝 |
| A34 | 无冲突回写 | 模拟通过 | 保留 index、HEAD 不变、不自动 stage/commit |
| A35 | 默认与严格漂移策略 | 模拟通过 | 无交集漂移与严格阻断已测 |
| A36 | 应用中断或失败 | 模拟通过 | 逆序恢复、外部编辑保护、目录归属已测 |
| A37 | 准备及运行中取消 | 模拟通过 | 取消覆盖 runner/verify/terminal；迟到 launch 不执行 |
| A38 | 强杀、PID 复用或逃逸 | 模拟通过 | 进程指纹、未知占用与恢复入口已测 |
| A39 | 人工接管 | 模拟通过 | 能力门禁、停止确认、resume、人工期间阻断、归还审计已测；真机待验收 |
| A40 | 停止与回写竞态 | 模拟通过 | 取消优先、回写中断与恢复测试 |
| A41 | 全局历史与清理 | 部分完成 | 不删除外部历史/凭据；完整保留策略待后续 |
| A42 | 额度与身份未知 | 未验证 | 不猜账号/额度；真实身份显示待目标 Mac |
| A43 | 隐私导出与落盘 | 模拟通过 | 常见凭据样例脱敏；未知秘密不承诺全识别 |
| A44 | 小版本自动能力探针 | 代码完成，真机待验收 | 仅参数级探针；真实语义行为待测 |
| A45 | 面板关闭和重开 | 模拟通过（服务存活） | 终端重连与持久任务读取已测；真实 AGY 重开待测 |
| A46 | 低磁盘、日志与保留 | 部分完成 | 有界输出与截断已测；完整保留/回收策略待后续 |
| A47 | 升级、停用与卸载 | 代码完成，真机待验收 | `install:local` 有备份与活动任务检查；真机升级/回滚待测 |
| A48 | 原生唤醒自动闭环 | 未验证 | 本轮不宣称；按 Phase 0/M2 处理 |

## 5. 安装候选包

构建与校验：

```sh
npm ci
npm test
npm run package
```

产物：`dist/agy-orchestrator-0.10.1.tar.gz`。SHA-256 记录在 `dist/agy-orchestrator-0.10.1.tar.gz.sha256`。

当前构建校验（2026-11-30，本机 macOS arm64）：

```text
SHA-256  abe6013c0b745b115a50582eed2c0516133df5eba2002860960a696d46eafa56
文件     dist/agy-orchestrator-0.10.1.tar.gz
大小     3,117,491 bytes
```

校验命令：

```sh
(cd dist && shasum -a 256 -c agy-orchestrator-0.10.1.tar.gz.sha256)
```

候选 Release（标记为 prerelease，仅用于目标 Mac 验收）：

```text
https://github.com/easonwong2026-del/agy-orchestrator/releases/tag/v0.10.1-m1-candidate.1
```

本机已用最终归档解压并执行 `install-local.mjs` 到临时目录，确认 `plugin.json` 为 `0.10.1`、`mcp_config.json` 被改写为绝对 Node 路径且包含数据目录与托管安装标记。此验证不等于 Antigravity 已加载该候选包。

安装、升级与回滚步骤见 [INSTALL.md](../INSTALL.md) 的“候选包安装、升级与回滚”。安装后必须重新调用 `capabilities` 和 `get_settings`，确认实际加载版本、数据目录、Codex 路径和目标工作树。

## 6. 真实宿主待验收清单

以下必须在目标 Mac 的真实 Antigravity 中完成，当前只能标“候选”：

1. 从普通 Google 对话发起 `start_task`，完成 Codex 自动执行、候选修复、托管测试、语义复核、本机一次性授权与安全回写。
2. 用真实 Codex 版本确认 `confirm-takeover`；执行停止确认、`codex resume <SESSION_ID>`、人工控制期间自动入口阻断、退出确认与 `takeover_return`。
3. 真实宿主重启后，检查未知控制、活动任务、派工状态和人工终端不会自动重放或误杀。
4. 验证 60 分钟 workflow、20 分钟 run、8 次 CLI 启动、两轮返修上限在真实时钟与真实进程下生效。
5. 验证面板关闭/重开、MCP 进程重启、AGY 重载后的任务与终端视图。
6. 记录 Antigravity、Node、Codex 版本与绝对路径、候选版本、任务 ID、会话 ID、退出码、验证与回写证据。

## 7. 已知边界

- 接管能力只在准确 Codex 路径/版本被本机确认后开放；未确认组合只能查看或安全停止。
- 模拟 CLI 不能证明真实 Codex 的交互恢复、原生唤醒或 provider/hook 行为。
- 全局并发 2 是产品层限额；同一工作树仍由统一占用保证单写者。
- 不确定发送、未知进程和未确认人工退出保持未知/人工占用，不自动重放或自动抢回。
- 不开放无人值守自动回写；本机一次性授权仍是回写前置条件。
