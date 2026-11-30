# AGY Orchestrator

在 Antigravity 内调用本机 CLI 的工程任务编排插件。产品目标和后续开发以 [PRD v1.3](docs/PRD.md) 为准，当前处于 Phase 0 和 M1 收口阶段。

当前候选版本为 **0.10.0**，可在 Antigravity 面板直接操作本机 CLI，也提供 Codex 只读任务、按原会话 ID 续聊、隔离候选修复、真实验证、受控回写、统一占用、预算与人工接管状态机。候选版本只有真机任务历史，不等同于 M1 已通过；本机模拟验收与真实宿主待验收项见 [M1 候选实现基线](docs/M1-CANDIDATE.md)。

## 项目文档

- [完整 PRD v1.3](docs/PRD.md)：默认 Google 主模型编排、执行方案与 Session Pin、双通道、26 项功能需求、48 条终态验收、复用优先与不重复开发清单、本仓库模块地图与外部实现定位、PR 推进顺序及每个 PR 的复用说明模板。
- [Phase 0 目标 Mac 能力探针](docs/PHASE0.md)：先确认原生完成唤醒、Codex 权限与准确续聊、可选 hc launchd 的实际边界。
- [M1 候选实现基线](docs/M1-CANDIDATE.md)：B3/C 实现、SQLite schema v16、参考源码对照、A01–A48 验收矩阵、安装候选包与真实宿主待验收项。
- [当前安装与验收记录](INSTALL.md)：现有版本的操作方式与验证说明。

PRD 描述目标规格，本文下方描述当前预览版；文档更新不表示 M1 或全部验收已完成。

## 当前预览版用法

在 Antigravity 左侧插件菜单打开 **CLI 终端**，选择已启用的 Git 工作树和已安装的 CLI，点击 **启动终端**。续聊、权限确认、修改、中断和退出都在 CLI 自己的界面操作。只要插件 MCP 服务保持运行，重新打开面板即可接回原来的终端。

在已启用的 Antigravity 项目里直接提出工程目标即可：普通任务默认通过 `start_task` 交给托管 runner，用户不需要粘贴提示词或按 Enter。`open_terminal` 只用于登录、原生设置、人工查看、一次性显式终端派工或接管。修复任务使用 `workspace: "candidate"` 的隔离候选，`resume_task` 只在明确 `mode: "fix"` 时进入候选修改。

人工接管默认关闭。操作者先用本机 `configure.mjs confirm-takeover` 确认准确 Codex 路径和版本；`takeover_task` 会先停止当前受管 run 并确认进程退出，再用 `codex resume <SESSION_ID>` 在同一候选目录恢复原生会话。人工控制期间自动派对、返修、验证和回写全部受阻。`takeover_return` 确认人工会话退出、重新审计候选并作废旧验证/授权后，才释放控制。

在 macOS 上运行 `npm ci` 和 `npm run install:local` 可将插件安装到 Antigravity 本机插件目录，并固定当前 Node 和已找到的 CLI 路径。启用按 Git 工作树生效。首次配置见 [安装与启用](INSTALL.md)。

按 [macOS 真机安装与验收说明](INSTALL.md) 安装到临时 Antigravity 项目，再验证 MCP、Codex 只读权限和候选任务。

派工记录持久化在 SQLite：`queued`（已登记、未发送）→ 发送前 `maybe_sent` → 取得可关联的 CLI 原生回执才是 `confirmed`。人工确认单独存 `operator_ack_at`，不能冒充原生确认。进程中断或 MCP 重启后，未确认的写任务保持未知状态，不会自动重发。

## 本地验证

使用 Node.js 22.13 或更新版本和 Git。

```sh
npm ci
npm test
npm run doctor
npm run package
```

`doctor` 只执行版本和帮助命令。结果中的参数可用性与真实运行行为分别记录。GUI 的 PATH 可能比 Terminal 窄，必要时可为 MCP 进程提供绝对路径 `AGY_CODEX_PATH`。

如果已安装 Antigravity CLI，可以运行 `agy plugin validate --strict .`，然后运行 `agy plugin install .`。安装后在 Antigravity 中调用 `capabilities` 获取宿主环境的报告。插件配置格式见 [Google 官方构建文档](https://antigravity.google/docs/build-plugins)。

## 隔离审核接口

任务默认停用。运行 `node scripts/probe-review.mjs /absolute/codex` 在临时 Git 仓库验证 Codex 只读权限。确认目标宿主使用对应的 Codex 路径、版本和预期配置后，用目标宿主的 `PLUGIN_DATA` 启用指定 Git 工作树。

```sh
PLUGIN_DATA=/absolute/plugin-data node scripts/configure.mjs confirm-review /absolute/project /absolute/codex
```

`get_settings` 读取持久设置。`start_task` 接受 `project`、`requestId`、`goal` 和可选的 `workspace`。默认 `source` 在源工作树运行，`candidate` 先创建含当前未提交内容的隔离候选工作树，回执提供 `runDirectory` 和 `baselineHead`。用 `get_task` 或 `get_result` 读取终态，或用 `cancel_task` 请求停止。连接内任务在连接断开时请求停止。执行端返回原生终态后仍需主模型复核。落盘内容包含有限的模型摘要和执行证据，原始 stdout、stderr 和提示词保留在运行过程内。命令使用 Codex 的只读沙箱和 `never` 审批策略，外部工具及 provider 按目标宿主实测确认。

`resume_task` 默认延续只读模式，复用准确的会话 ID 和目录。经项目确认且显式选择 `mode: "fix"` 时，修复限定在隔离候选。`verify_candidate` 绑定独立提供的文件 SHA-256 预期，`apply_result` 检查候选版本、主工作区漂移和暂存状态。`recover_apply` 按回写记录恢复可确认的文件。候选工作树目前保留给人工检查。

候选任务的基线会一并保存任务开始时的原脏内容，`get_result` 传 `diff: true` 即可读取 **B→W 的实际差异**；差异从该基线起算，不把相对 HEAD 的全部脏修改当成本次任务改动。首页返回 `version`；diff 与文件清单各自分页，续页必须带同一个 `version`：diff 用 `cursor`／`nextCursor`，清单用 `changesCursor`／`changesNextCursor`。候选内容或渲染结果一变，旧 `version` 直接拒绝，要求从 `cursor: 0` 重读，不会静默改读新版本。

每页 diff 上限 32 KiB，按 UTF-8 字节并以序列化后的长度计量；超长行按字符边界分块，不会撑破单页。文件清单每页最多 8 KiB，包含路径、类型、前后指纹、`diffAvailable` 与不可用原因；`changeCount` 与 `summary` 始终给出。

逐文件降级（`diffAvailable: false` 并给出原因，`complete: false`）：旧基线没有原内容、内容文件丢失或不可读、单文件超过 8 MiB、路径类型不支持、Git 未输出可解释的差异。整体拒绝（直接报错）：基线绑定不一致或清单损坏、内容指纹不符、内容引用非法或不是常规文件。差异由受控的 `git diff --no-index --no-ext-diff --no-textconv` 生成，退出码 1 表示存在差异，外部 diff、颜色与本地化不参与结果。

审查结论只能建立在完整读取之上：`complete` 为 true、`changesTruncated` 为 false、diff 页读到 `truncated` 为 false，三者同时满足才算读完；任何版本漂移、未读完或不可用文件都只能记为未验证。

回写前还必须记录一次语义复核：`record_semantic_review` 绑定 `diffVersion`、`verificationVersion`、结论和问题说明，程序会校验分页已读全、差异可完整复核、核验版本一致。记录是主模型声明的判断，不代表程序认证了模型身份；候选或核验证据变化会让该记录失效。`file_checks` 路径可以回写，但复核结果会标 `testsRun: false`，不得当作测试已运行。本机一次性授权仍由 `configure authorize-apply` 签发，MCP 不能自行产生该授权。旧候选缺少差异版本或分页覆盖时，需要重新读取、核验并复核；既有回写记录和 `recover_apply` 不受影响。

`disable` 停止接收该工作树的新任务。归属未知或回写待恢复时会阻止新的相关任务。当前回写支持已存在目录内的常规文件。严格模式有漂移时受阻并要求重建候选；项目测试通过 `set-test` 登记、`verify_candidate` 托管执行并单独记录命令退出、截断与文件检查证据。

## 里程碑

| 阶段 | 交付范围 | 状态 |
| --- | --- | --- |
| Phase 0 | Codex 权限和续聊、AGY 原生完成唤醒、hc launchd 保活 | App MCP、首次只读、准确续聊及候选写入边界已记录；唤醒和 hc 待真机验证 |
| M1 | Codex 默认编排收口、持久方案与 Pin、统一两通道归属、真实验证、安全回写、B3 接管与 C 预算/恢复 | 代码与模拟验收完成，候选包 0.10.0；PR #9 待合并，目标 Mac 待验收 |
| M2 | 多 CLI 适配、角色路由、跨 CLI 候选审查；宿主支持时接入原生完成唤醒 | 待开发；唤醒能力先在 Phase 0 探测 |
| M3 | 可选 hc 后台、通知与复核体验、终态验收记录收口 | 按需推进；未实现或不支持不计通过 |

### 已有验收记录（不代表 PRD v1.3 全部通过）

| PRD 验收项 | 已验证分支及环境 | 待验证 |
| --- | --- | --- |
| A13、A14、A19 | 模拟 CLI 覆盖异步、去重与管道。真实 App 会话取得 `preparing` 回执和后续 Codex 终态。 | 派发进程崩溃后的恢复。 |
| A30、A31、A37、A43 | 模拟 CLI。缺原生终态时受阻、复核与验证单列、执行中取消、常见凭据样例脱敏。 | 真实运行证据、准备阶段取消。 |
| A25–A28 | 临时 Git 仓库、模拟 CLI 和真实 App。真实 Codex 在隔离候选中读到未提交的测试内容，源文件、HEAD 和暂存内容保持原样。 | 完整覆盖范围及规模测试。 |
| A01、A02、A21–A24、A44 | macOS arm64、Antigravity 2.36.0、Codex CLI 0.171.0-alpha.13.2。真实 MCP 流程按 ID 续接 A（即使 B 更新），App 中转为候选修复后仍返回 A 的会话 ID 和独有的标记。Codex 路径专用配置实测允许候选内写入、拒绝候选外测试写入。 | 其他后端及版本的行为。 |
| A32、A34–A36、A40 | 真实 App 的候选验收和回写均通过，主工作区得到预期内容，Git 索引字节和 HEAD 保持不变。真实 CLI 与 MCP 测试验证同文件冲突阻断、无关漂移的默认回写和严格模式阻断。回归测试覆盖验证失效、取消优先、部分失败恢复及保留外部新编辑。 | 严格模式自动重建和项目命令验证，以及真实宿主进程强退后的恢复。 |
| A12、A45 | Antigravity 2.36.0 真机。全局安装后从面板直接启动真实 Codex、自动观察阶段和原生返回结果、停止另一个任务，重开后读取持久记录。回归测试检查 MCP UI 资源和按任务游标读取事件。 | 跨宿主界面和版本兼容性。 |
| A11、A18、A33、A37、A38、A39 | 模拟 CLI、真实 SQLite、独立 MCP/worker 进程：两并发上限、20/60 分钟、8 次启动、两轮返修、取消后迟到启动不执行、runner 强退保留占用并在重启后对账。接管覆盖能力门禁、停止确认、`codex resume`、人工期间阻断自动验证/回写、归还后旧证据失效。 | 真实 AGY/Codex 接管、真实宿主重启与预算到期验收。 |
| A15、A16、A20、A48 | 源码预检保留对应能力状态。 | 在 AGY 实测 hc launchd 和原生完成唤醒。 |

