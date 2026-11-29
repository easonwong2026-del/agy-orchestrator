# 工程复用索引（PRD v1.3）

> 核查日：2026-11-29。已合并代码：`b4c0b504cfc54c532afbe03e7ec9e6f51bfb1896`。待验收 PR #2：`c9277077f6fefe8511478a0c78d303053ba3eda9`，[差异实现](https://github.com/easonwong2026-del/agy-orchestrator/blob/c9277077f6fefe8511478a0c78d303053ba3eda9/scripts/diff.mjs)。PR #2 未合并，本文不把分支功能记入 main。
> 配套：[完整 PRD](PRD.md) · [下一步推进](NEXT.md) · [Phase 0](PHASE0.md)。

## 1. 必须遵守的复用顺序

1. **直接调用本机官方能力**：CLI 原生认证、模型选择、非交互执行、会话恢复、权限、事件、原生终端；Git 的对象、状态、worktree、diff；Node 的 subprocess、crypto、fs、SQLite。保持各端的真实语义。不得把模型或认证重新封装成另一套服务。
2. **先复用本仓库已存在的函数和测试**：能扩展现有任务、状态、验证和终端接口就不新建第二套框架。避免替换已验收模块。
3. **上游已有成熟实现时先看真实源码和对应测试**。小型、低耦合、许可证允许且契约一致的函数可直接提取或适配；大型框架优先借鉴算法、状态和回归案例，不整体搬运。不能仅凭函数名认定可直接移植。发现现成实现时，比较实际依赖、权限、数据格式、失败语义和平台，选择成本最低且符合 PRD 的路线。
4. **只自研插件特有的胶水**：Google 主模型选择方案、任务归属和授权、B→W 与 C 的版本绑定、候选冻结、真实证据和回写事务、跨端生命周期等无可替代的能力。不能因上游有 checkpoint 或 diff 就宣称已覆盖本产品的脏基线与回写契约。
5. 每个功能 PR 简短记录“原生调用 / 本仓库复用 / 上游直接复用或改编 / 上游设计参考 / 必须新写”，列出固定 commit、文件、符号、实际采用的代码路径与测试。没有采用的说明原因；不要求强行复制代码，不为复用指标增加依赖。复制代码时逐文件核对许可证、第三方声明及修改说明；新增依赖须说明体积与维护代价，不引入 Electron、整套 Orca、T3、Effect 运行时或账户托管体系。仅引用源码不意味着它已进入运行时。

术语：**直接**=运行中使用真实官方工具、依赖或已移植源码；**适配候选**=可提取小模块，尚未接入；**参考**=仅采用思路；**待验证**=未在目标环境实证。严禁把参考仓库名当作实际接入证明。

## 2. 当前仓库已经有的东西（先用这些）

| 区域 | 确认位置 / 方法 | 下一次修改的起点 |
| --- | --- | --- |
| 原生 Codex CLI | [codex-review.mjs](../scripts/codex-review.mjs) 的 `reviewArgs()`、`candidateWriteVerified()`、`reviewBinding()`；[worker.mjs](../scripts/worker.mjs) 已 spawn 官方 exec，独立 pipes，解析 thread.started、turn.completed/failed、item.completed；有进程组停止与输出消费。 | 继续使用官方 CLI 与这些函数。补缺失的权限/事件/证据能力，不另建 Codex 客户端，不换用 app-server 仅为重构。当前探针和终态并非所有语义已证实。 |
| 现有配置和状态 | [state.mjs](../scripts/state.mjs) 的 `openState()`、`settings()`、`projectRoot()`、`gitOutput()`；[configure.mjs](../scripts/configure.mjs)；SQLite migration、projects/tasks/task_events/integrations。 | 沿用 SQLite 与当前项目授权；增量实现全局/项目执行方案和任务快照，现有 backend 仍固定 Codex。 |
| 异步任务与工具 | [tasks.mjs](../scripts/tasks.mjs) 的 `start()`、`view()`、`get()`、`cancel()`、`recover()`、`taskTools`；[server.mjs](../scripts/server.mjs) 的 `dispatch()`。 | tools/list 与 tools/call 使用同一工具定义；复用 request ID/SQLite、已有启动与取消；无必要不改 server 白名单。 |
| 增量候选 | [baseline.mjs](../scripts/baseline.mjs) 的 `captureBaseline()`、`snapshot()`；[candidate.mjs](../scripts/candidate.mjs) 的 `prepareCandidate()`；直接调用 Git。 | 保留现有固定 HEAD + 增量真实路径策略、原 index 检查；不换成 stash create 或整树扫描。 |
| 真实差异（仅 PR #2） | [candidate.mjs](https://github.com/easonwong2026-del/agy-orchestrator/blob/c9277077f6fefe8511478a0c78d303053ba3eda9/scripts/candidate.mjs) 存脏内容 blob；[diff.mjs](https://github.com/easonwong2026-del/agy-orchestrator/blob/c9277077f6fefe8511478a0c78d303053ba3eda9/scripts/diff.mjs) 的 `headEntry()`、`readBlob()`、`unified()`、`pageOf()`、`versionOf()`、`taskDiff()`；调用 Git cat-file/diff --no-index，不自研 diff 算法。[test/diff.test.mjs](https://github.com/easonwong2026-del/agy-orchestrator/blob/c9277077f6fefe8511478a0c78d303053ba3eda9/test/diff.test.mjs)。 | 保留 B→W、限制、错误分层和原有测试。尚待合并及 AGY 实机；后续按需求补差异版本/缺口定位和必要文件读取，不用上游 checkpoint 重写。 |
| 验证和应用 | [integration.mjs](../scripts/integration.mjs)：`candidatePlan()`、`workingDiff()`、`safeDestination()`、`writeFile()`、`integrationTools()`。当前 verify_candidate 实际是 file_checks；apply/recover 已有。 | 在现有 stage/事务内补真实 commandChecks、版本冻结和新父目录恢复；不重复开发回写器。 |
| 人工 CLI | [terminal.mjs](../scripts/terminal.mjs)：`launch()`、`openTerminal()`、`handlePending()`、`closeTerminals()`；[terminal.html](../ui/terminal.html)；[package.json](../package.json) 直接依赖 node-pty 1.1.0、@xterm/xterm 6.0.0、addon-fit 0.11.0。 | 继续复用原生 TUI 的登录、模型、命令、审批；持久派工/控制权接到同一 SQLite。不要自动向未知 TUI 状态粘贴+Enter，不解析 PTY 假装 JSONL。 |
| 主模型入口 | [skills/bridge/SKILL.md](../skills/bridge/SKILL.md)、[rules/orchestrator.md](../rules/orchestrator.md) 目前偏“明确要求时打开终端”，默认 `open_terminal`。 | 持久方案后把普通工程目标接入既有 start_task/resume_task/get_result/verify/apply；人工终端仅在用户请求或接管时打开。 |
| 诊断/分发 | [doctor.mjs](../scripts/doctor.mjs)、[probe-review.mjs](../scripts/probe-review.mjs)、[prepare-pty.mjs](../scripts/prepare-pty.mjs)、[install-local.mjs](../scripts/install-local.mjs)、[package.mjs](../scripts/package.mjs)、[ci.yml](../.github/workflows/ci.yml)。 | 复用路径和能力探针、打包及测试设施；增加真正行为探针，不增加另一套安装程序。 |

实际依赖清单未见 Orca 或 T3 包；PR #2 的 diff 代码使用 Node/Git 与本仓库模块，不能证明复制了它们的源码。该事实不否定其实现价值。B→W 核心比较直接复用 Git 是正确选择。

## 3. 官方 CLI 能力优先级（不是另造 CLI）

| 执行端 | 默认直接采用 | 何时考虑另一条官方路径 | 插件自己的责任 |
| --- | --- | --- | --- |
| Codex / M1 | 当前 `codex exec --json`、指定 session ID 的 `exec resume`、实际 sandbox/permission 配置；官方原生 TUI 作人工入口。 | 需要结构化多轮/交互审批、精确 turn 中断、能力查询时才做 `codex app-server` 小型 PoC。不是 M1 重写要求。 | 解析原生事件、绑定目录/权限/会话、候选与任务证据。退出 0 或 turn 完成不代表已验收。 |
| Claude Code / M2 | 官方 [程序化调用](https://code.claude.com/docs/en/headless)、[CLI 参考](https://code.claude.com/docs/en/cli-reference)、原生 `--resume` 准确 ID、结构化输出与权限；按已装版本探针选参数。 | 确需多轮协议/审批且 CLI 单次调用不满足时再评估官方 Agent SDK；避免自行复制其会话/认证系统。 | 端独立适配，不能用权限名直接推导 OS 沙箱。 |
| CodeBuddy Code / M2 | 官方 [Headless](https://www.codebuddy.cn/docs/cli/headless)、[CLI 参考](https://www.codebuddy.cn/docs/cli/cli-reference)、`-p`、`--resume`、`stream-json` 或经实测的 [ACP](https://www.codebuddy.cn/docs/cli/acp)。 | 官方文档已区分单发与保持 stdin 的 stream-json 长连接、后台任务跨轮事件；如需持续交互，可优先评估原生协议而非 PTY。单发模式不冒称支持后台子任务；验证安全的禁用后台能力或明确拒绝不支持组合。 | 权限文档及非交互审批存在条件限制；不自动采用 -y/危险跳过审批；plan 非独立只读保证。身份/地区/额度实测，不冒充 WorkBuddy 桌面。 |

Codex 源码快照：`8b2a4a40a9fd10b7371ceaaf4d9b3d2cdcdef4df`（源码 main 的核查点，不是目标 Mac 安装版）。[exec JSONL 处理器](https://github.com/openai/codex/blob/8b2a4a40a9fd10b7371ceaaf4d9b3d2cdcdef4df/codex-rs/exec/src/event_processor_with_jsonl_output.rs) 的 EventProcessorWithJsonOutput、[app-server 协议源码说明](https://github.com/openai/codex/blob/8b2a4a40a9fd10b7371ceaaf4d9b3d2cdcdef4df/codex-rs/app-server/README.md)、[协议类型目录入口](https://github.com/openai/codex/blob/8b2a4a40a9fd10b7371ceaaf4d9b3d2cdcdef4df/codex-rs/app-server-protocol/schema/typescript/ClientRequest.ts) 用于识别官方事件/请求。目标版本以 help、可用 schema 和行为探针为准。[TurnDiffTracker](https://github.com/openai/codex/blob/8b2a4a40a9fd10b7371ceaaf4d9b3d2cdcdef4df/codex-rs/core/src/turn_diff_tracker.rs) 明确是从已应用 apply_patch delta 记录本轮净文本变化，并不重新读取整个工作区；可参考 revision 与缓存键，但不能覆盖 Shell 写入、生成文件、用户已有脏内容、所有文件类型、跨轮 B→W 或受控回写。原生 turn diff 即使可用也只作辅助证据，不替代独立候选文件观察。

## 4. 已定位的上游源码（按功能查，不按项目照搬）

### Orca — `aa7691f73aa8a758b11a862f4bfc41e8213ff783`

根 [LICENSE](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/LICENSE) 为 MIT（Lovecast Inc.）；按实际复用文件再核对。以下均已读取对应源码或指定接口，尚未引入本仓库运行时。

| 功能 | 源码与符号 | 采用决策 |
| --- | --- | --- |
| 差异读取 | [file-diff.ts](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/git/source-control/diffs/file-diff.ts) 的 getDiff()/loadDiffThroughSettledCache()；[git-blob-read.ts](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/git/source-control/diffs/git-blob-read.ts) 的 readGitBlobAtIndexPath()/readGitBlobAtOidPath()/readUnstagedLeftBlob()。 | 参考 raw blob、有界读取、缺失 vs failed、子模块/重命名和异常测试；Orca 比较 HEAD/index/工作树，不直接满足本产品自定义 B。它支持 textconv，本项目的机器证据必须继续禁用外部 diff/textconv。不要替换 PR #2 已有 Git 比较器。 |
| 差异缓存 | [worktree-diff-stamp.ts](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/git/source-control/input-stamps/worktree-diff-stamp.ts) 的 readWorktreeDiffStamp()/canProveUnchangedByStamp()；file-diff.ts 的 mutation fence。 | 参考输入戳与写入失效。仅在实测重复分页成本明显时考虑有界版本快照/缓存；mtime 不能单独替代真实候选内容版本。 |
| Worktree | [worktree-add.ts](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/git/worktrees/creation/worktree-add.ts) 的 addWorktree()/resolveWorktreeAddBaseContext()；[worktree-removal-preflight.ts](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/git/worktrees/removal/worktree-removal-preflight.ts) 的 assertWorktreeCleanForRemoval()。 | 参考创建/删除前置检查、风险数据保留；现有 prepareCandidate 继续保留。Orca 的远程分支同步、跨平台适配不引入。其 [worktree-checkpoints 文档](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/docs/site/content/docs/cli/worktree-checkpoints.mdx) 实际是工作区状态 comment，不是文件快照。 |
| Codex 协议 | [connection](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/codex/app-server/codex-app-server-connection.ts) 的 spawnCodexAppServerConnection()/openCodexAppServerConnection()；[handshake](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/codex/app-server/codex-app-server-handshake.ts) 的 initializeCodexAppServerConnection()；[process tree](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/codex/app-server/codex-app-server-process-tree-kill.ts) 的 killCodexAppServerProcessTree()。 | 若官方 app-server PoC 成立，小型握手、请求超时/关闭清理可提取，clientInfo 用本插件自身身份，capability 最小化。连接实现依赖 @orca/process-host 等私有仓库组件，不能整文件直接导入；不借用其账号/认证层。 |
| CodeBuddy | [CODEBUDDY_LAUNCH_SPEC](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/main/codebuddy/codebuddy-acp-launch-spec.ts)；[上下文交接](https://github.com/stablyai/orca/blob/aa7691f73aa8a758b11a862f4bfc41e8213ff783/src/shared/agent-session/conversation-context/agent-session-continuation.ts) 的 buildAgentSessionContinuationPrompt()（此前 PRD 已定位）。 | M2 ACP 启动参数、权限映射、有限上下文的参考；若用 ACP 只复用最小启动规格/协议处理，按本机权限实测。拒绝 AGY 凭据复制和套壳。 |

### T3 Code — `2933415fdf69ddf168db214264e80f3b3df2723f`

根 [LICENSE](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/LICENSE) 为 MIT（T3 Tools Inc.）。已核查以下源码；核心 orchestration 模块依赖 Effect 和项目内部契约，不能以 MIT 为由忽视架构耦合。

| 功能 | 源码与符号 | 采用决策 |
| --- | --- | --- |
| 文件差异摘要 | [Diffs.ts](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/checkpointing/Diffs.ts) 的 parseTurnDiffFilesFromNumstat()、isGitImport()。 | **小函数适配候选**：如果需要增删行数/rename 摘要，优先 Git --numstat -z 与该解析思路，适配现有 Node ESM 并补二进制（原函数把 '-' 转成 0，不能丢二进制含义）、特殊文件名测试。不是完整 patch、也不用于判定某文件一定由 CLI 修改。 |
| Checkpoint | [CheckpointStore](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/checkpointing/CheckpointStore.ts) 的 captureCheckpoint()/diffCheckpoints()；[GitVcsDriver](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/vcs/GitVcsDriver.ts) 的 checkpoints.captureCheckpoint（1280 行起）、临时 GIT_INDEX_FILE、write-tree、commit-tree、update-ref；[checkpointCaptureIndex](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/vcs/checkpointCaptureIndex.ts)；[CheckpointDiffQuery](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/checkpointing/CheckpointDiffQuery.ts)。 | 参考独立基线、差异查询、旧证据失效及缓存。T3 的 checkpoint 可能写 Git 对象/专用 refs，不能当成“完全不碰 Git 元数据”的实现，更不是本项目已采用方案。当前已保存 B 字节，不重新发明快照。若以后需优化，先证明无 index/业务 refs 污染、符合 FR13/FR22、保留回写恢复；默认不引入整个 checkpoint 系统。 |
| 派发意图/回执 | [EffectOutbox](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/orchestration-v2/EffectOutbox.ts#L150-L184) 中 PROCESS_BOUND_EFFECT_TYPES 和 REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS、持久状态/回执；[架构](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/docs/internals/01_architecture.md)。 | **直接采用设计原则**：在现有 SQLite 记录意图、外部调用和确认；区分进程绑定的 start/steer/interrupt 与可安全重试操作。T3 的安全分类是它自己的语境，不能自动照搬；本项目的 maybe_sent 写任务先对账，不重放。无需引入 Effect 或整套 event sourcing。 |
| 适配器 | [CodexAdapterV2](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts)、[ClaudeAdapterV2](https://github.com/pingdotgg/t3code/blob/2933415fdf69ddf168db214264e80f3b3df2723f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts)（spawnClaudeProcessGroup、CLAUDE_READ_ONLY_ALLOWED_TOOLS）。 | 大型端特有适配器参考状态、终态、进程与权限区别；若确实需要官方 SDK 或 app-server，按目标接口挑小逻辑与测试，不复制数千行适配器、账号托管或模型目录。Claude tools 列表不等于 OS 沙箱。 |

### 其他原有参考

- [antigravity-codex Skill](https://github.com/19zbhy/antigravity-codex/blob/fb35e42f37e822fe6505cf7e659df4f645a8f5d9/plugin/skills/codex/SKILL.md)、[run-codex.sh](https://github.com/19zbhy/antigravity-codex/blob/fb35e42f37e822fe6505cf7e659df4f645a8f5d9/plugin/skills/codex/scripts/run-codex.sh)：run_codex_cmd()/extract_session_id_from_jsonl()，继续参考现有轻量调用；不要复制 resume 权限扩张、全局历史扫描和退出桌面 App。
- Herdr / herdr-core：保留 PRD §15 的固定源码及 M3 可选引擎探针。只用 hc 托管 runner，绝不使用 PTY 充当 JSONL；不能以已安装 hc 代替原生唤醒验证。
- Codex 根 [LICENSE](https://github.com/openai/codex/blob/8b2a4a40a9fd10b7371ceaaf4d9b3d2cdcdef4df/LICENSE) 为 Apache-2.0。源码引用仅是参考，若未来直接移植需遵守适用通知/许可证要求。

## 5. 必须留在本项目的差异化工作

执行方案（全局/项目/单次、Session Pin）、Google 原生 Skill 触发与完成回传、不同 CLI 真实授权和会话绑定、脏基线 B 与候选 W 的归属、B→W 证据页与 C 漂移、独立验证/应用/恢复、业务仓零非必要污染。没有发现能完整替代这些契约且无需引入另一个宿主的上游模块。

评估结论：目前 PR #2 不需要为“直接复用 Orca/T3”而重写。成熟的 Git 原生比较已经在用；真正值得优先参考的是 T3 的持久意图与回执、Orca 的有限读取/工作树前置保护、各 CLI 原生结构化接口和端特有适配方式。必要时做小型 fixture/PoC 再决定是否移植，而不是先复制后修复耦合。

每次推进时以 [NEXT.md](NEXT.md) 为施工顺序，以 [PRD.md](PRD.md) 的 FR/A 为验收依据。该索引记录核查点与候选路径，不代表上游所有边界或目标 Mac 能力均已验证。
