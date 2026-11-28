# AGY Orchestrator

在 Antigravity 内调用本机 CLI 的工程任务编排插件。按照 PRD 1.1 从 Phase 0 和 M1 开始开发。

当前版本提供 Antigravity 原生插件结构、`/bridge` Skill、MCP stdio 和无模型能力预检。真实宿主安装、权限及会话行为仍需验收。

## 本地验证

使用 Node.js 22.13 或更新版本和 Git。

```sh
npm test
npm run doctor
npm run package
```

`doctor` 只执行版本和帮助命令。结果中的参数可用性与真实运行行为分别记录。GUI 的 PATH 可能比 Terminal 窄，必要时可为 MCP 进程提供绝对路径 `AGY_CODEX_PATH`。

如果已安装 Antigravity CLI，可以运行 `agy plugin validate --strict .`，然后运行 `agy plugin install .`。安装后在 Antigravity 中调用 `capabilities` 获取宿主环境的报告。插件配置格式见 [Google 官方构建文档](https://antigravity.google/docs/build-plugins)。

## 里程碑

| 阶段 | 交付范围 | 状态 |
| --- | --- | --- |
| Phase 0 | Codex 权限和续聊、AGY 原生完成唤醒、hc launchd 保活 | Terminal 版本和参数预检已完成，App 行为待实测 |
| M1 | Codex 连接内运行、方案与任务状态、候选工作树、证据和回写 | 开发中 |
| M2 | 后台托管、多 CLI、角色路由与人工接管 | 待开发 |
| M3 | 设置和任务面板、三端验证与终态验收 | 待开发 |
