# AGY Orchestrator

在 Antigravity 内调用本机 CLI 的工程任务编排插件。按照 PRD 1.1 从 Phase 0 和 M1 开始开发。

当前预览版提供原生插件结构、`/bridge` Skill、MCP stdio、无模型预检和 Codex 连接内只读任务。只读任务可以在源工作树或隔离候选中运行。真实宿主安装、权限和续聊行为仍待验收。

按 [macOS 真机安装与验收说明](INSTALL.md) 安装到临时 Antigravity 项目，再验证 MCP、Codex 只读权限和候选任务。

## 本地验证

使用 Node.js 22.13 或更新版本和 Git。

```sh
npm test
npm run doctor
npm run package
```

`doctor` 只执行版本和帮助命令。结果中的参数可用性与真实运行行为分别记录。GUI 的 PATH 可能比 Terminal 窄，必要时可为 MCP 进程提供绝对路径 `AGY_CODEX_PATH`。

如果已安装 Antigravity CLI，可以运行 `agy plugin validate --strict .`，然后运行 `agy plugin install .`。安装后在 Antigravity 中调用 `capabilities` 获取宿主环境的报告。插件配置格式见 [Google 官方构建文档](https://antigravity.google/docs/build-plugins)。

## 只读任务预览

任务默认停用。运行 `node scripts/probe-review.mjs /absolute/codex` 在临时 Git 仓库验证 Codex 只读权限。确认目标宿主使用对应的 Codex 路径、版本和预期配置后，用目标宿主的 `PLUGIN_DATA` 启用指定 Git 工作树。

```sh
PLUGIN_DATA=/absolute/plugin-data node scripts/configure.mjs confirm-review /absolute/project /absolute/codex
```

`get_settings` 读取持久设置。`start_task` 接受 `project`、`requestId`、`goal` 和可选的 `workspace`。默认 `source` 在源工作树运行，`candidate` 先创建含当前未提交内容的隔离候选工作树，回执提供 `runDirectory` 和 `baselineHead`。用 `get_task` 或 `get_result` 读取终态，或用 `cancel_task` 请求停止。连接内任务在连接断开时请求停止。执行端返回原生终态后仍需主模型复核。落盘内容包含有限的模型摘要和执行证据，原始 stdout、stderr 和提示词保留在运行过程内。命令使用 Codex 的只读沙箱和 `never` 审批策略，外部工具及 provider 按目标宿主实测确认。

`disable` 停止接收该工作树的新任务。未确认归属的任务会阻止新的相关任务。写任务、候选回收、自动恢复入口、原生续聊和回写仍在开发中。候选工作树目前保留给人工检查。

## 里程碑

| 阶段 | 交付范围 | 状态 |
| --- | --- | --- |
| Phase 0 | Codex 权限和续聊、AGY 原生完成唤醒、hc launchd 保活 | Terminal 版本和参数预检已完成，App 行为待实测 |
| M1 | Codex 连接内运行、方案与任务状态、候选工作树、证据和回写 | 开发中 |
| M2 | 后台托管、多 CLI、角色路由与人工接管 | 待开发 |
| M3 | 设置和任务面板、三端验证与终态验收 | 待开发 |

### 当前验收证据

| PRD 验收项 | 已验证分支及环境 | 待验证 |
| --- | --- | --- |
| A13、A14、A19 | 本地 MCP 和模拟 CLI。异步状态、请求去重、stdin 交付以及协议输出隔离。 | 真实 AGY 对话、派发进程崩溃后的恢复。 |
| A30、A31、A37、A43 | 模拟 CLI。缺原生终态时受阻、复核与验证单列、执行中取消、常见凭据样例脱敏。 | 真实运行证据、准备阶段取消。 |
| A25–A28 | 临时 Git 仓库和模拟 CLI。只采集增量，候选叠加脏内容并保留主索引。模拟 CLI 从任务指定的候选目录读到了未提交改动。 | 真实宿主运行、完整覆盖范围及规模测试。 |
| A01、A02、A21–A24、A44 | 在 macOS arm64 的 Terminal 检测到 Codex 和 hc，Codex 首次及续聊参数可见。 | 在 AGY 进程中验证路径、安装、实际权限和准确续聊。 |
| A15、A16、A20、A48 | 源码预检保留对应能力状态。 | 在 AGY 实测 hc launchd 和原生完成唤醒。 |
