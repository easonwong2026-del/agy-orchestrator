# M1 下一步推进清单（PRD v1.3）

> 2026-11-29 · 已合并 main `b4c0b504cfc54c532afbe03e7ec9e6f51bfb1896`；PR #2 待验收 HEAD `c9277077f6fefe8511478a0c78d303053ba3eda9`。该提交的 [CI](https://github.com/easonwong2026-del/agy-orchestrator/actions/runs/46228955840) 已成功（自动检查）；目标 Mac/AGY 未由本次规划重跑。所有后续代码 PR 从最新已合并 main 起步，合并前复核其准确 HEAD 与 CI。本文不授权自动合并或新增产品范围。

目标不变：在官方 AGY 中只与 Google 主模型谈工程目标，保存 CLI 方案后由主模型使用受管结构化任务；人工终端是辅助。继续执行 [26 FR / 48 A](PRD.md)，采用 [复用索引](REUSE.md) 的先原生、再本仓、再上游小模块的顺序。每步小 PR，已有成功分支不重复开发。

## 0. 完成 PR #2 验收（不另起 diff 框架）

- 核对 PR #2 最新 HEAD 和 CI；报告的 16/16、真实 B→W、分页、blob、权限和协议测试属于已报告的 fixture/CI 证据，不代表 Mac/AGY 实机。继续保留 Git --no-index、真实基线 blob、现有 test/diff.test.mjs。
- 源码复核新增一个小而具体的边界：`versionOf()` 当前以变更路径与前后指纹计算 digest，未包含实际渲染内容或 diffAvailable/reason；普通 blob 文件从可读变为缺失，或渲染失败恢复时，文件指纹可相同而可拼接字节流改变。补一个针对性 fixture，证明旧 cursor 在这种变化时被拒或读的是同一固定快照；若复现则把渲染/可用性及排序绑定版本。检查 UTF-8 游标仅接受合法边界、单条元数据/异常和累计渲染预算真实有界。不声称这些已实测复现。
- `changesTruncated` 当前只有摘要/计数，不提供独立翻页；不能把所有变化文件都能按版本定位或必要文件可读标为 A12 已通过。若影响实际审查，本轮收口最小按版本读取入口；无关增强后置，不做大型缓存。
- 用目标 AGY 读取一个带原有未提交改动、多个分页、二进制/模式变化的候选。验证工具契约、完整/缺口/失效语义，留真实记录；无目标机器证据则标待验证。用户验收后才合并。

依据：FR05、FR13、A12/A25/A28/A46 的差异相关分支（不是整项通过）。

## 1. 持久执行方案 + 默认结构化编排入口（下一份功能 PR）

**这是下一步最优先任务。** 复用 `state.mjs/openState()/settings()`、configure.mjs、tasks.mjs/start()/taskTools、现有 SQLite migration、doctor 与 server 动态 schema。不要另建调度器、配置 GUI 或接其他 CLI。当前 rules/Skill 仍把默认委派指向 open_terminal，这是必须接通的产品缺口。

- 最小增量 schema：全局默认、真实项目覆盖、用户可明确单次指定；记录 backend、来源、配置 revision 和任务快照，沿用既有项目 enabled/review_path/review_version/fix_enabled 安全约束。全局选端不等于启用每个项目/授权写入。只启用已验证 Codex；允许保存未来端但显示未就绪，不暗中改用 Codex。
- 优先级保持 PRD §03（本次明确指定 > 当前目标已确认快照 > 可用 Session Pin > 项目 > 全局 > 允许继承的 CLI 默认）。活动 run 始终沿用启动快照；区分普通方案变化与明确撤销授权/停用，后者按原安全约束阻止后续动作。不得仅为了保留快照删除 integration.mjs 的授权守卫；为策略/授权 revision 建立明确语义。任务与 requestId 重试使用原快照；内容冲突明确拒绝。
- 对话/文本 get_settings/save_settings 使用同一数据库与校验；兼容旧项目和旧任务，迁移前后验证已有项目启用/禁用、fix gate、准确续聊、回写约束。无可靠宿主会话 ID 时 Pin 明确未就绪，不写全局/进程变量冒充。待宿主探针支持后补该分支。
- 修改现有 rules/orchestrator.md 与 skills/bridge/SKILL.md：已启用项目中明确的用户工程目标按保存方案调用现有结构化 start_task / resume_task，返回任务 ID；查看进度/结果使用 get_task/get_result，现有隔离候选审查路径继续保留。open_terminal 仅人工操作/接管。不能把一般聊天全自动交给 CLI、不能绕过分析/写授权。当前没有 commandChecks 时如实标未运行，不能因此直接宣称完整闭环。
- 回归：旧 SQLite 迁移、全局/项目/单次优先级、真实路径别名、未就绪端不切换、方案改变前后任务快照、显式停用/撤销、幂等及协议透传。AGY 真机一次自然语言发起受管 Codex run，不需粘贴提交；缺目标环境证据记待验证。

对应 FR02/FR03/FR06/FR10/FR26，A03/A04/A05/A06/A07/A08/A09/A10/A14 相关分支。Pin 和完整 A09 等尚未完成不得标通过。上游参考只用必要的 adapter 启动/上下文方式（Orca）及 T3 的持久意图原则；现阶段不需要上游设置系统或新 provider 框架。

## 2. 托管验证与返修计数

复用 integration.mjs 的 candidatePlan/verify_candidate/integrationTools、worker.mjs 的进程管理模式和 SQLite；保持 file_checks 兼容。项目登记的 argv、候选真实目录、环境/输入/版本、权限、超时、取消及输出预算进入验证 stage。优先实际调用项目自己的 npm test/pytest 等，不自造测试框架。不得把 CLI 被拒的操作绕到裸宿主 shell；无安全能力时阻断该验证模式。每条 commandChecks 记录真实退出、信号、日志截断，和 fileChecks、CLI 自述、Google 语义审查分开；候选变化使相关证据失效，验证后重新登记。初始执行 + 最多两轮自动返修，workflow 持久计数与期限覆盖非模型 stage；重启/新 task ID 不重置，显式新授权另记。测试模拟退出 0 但证据不足、权限拒绝、非零、候选变化、取消与截止竞态。

FR04/FR11/FR15/FR16/FR18/FR19，A11/A30–A33/A37 相关分支。先验证命令不扩大权限；不要求为此迁移到 app-server。

## 3. 回写新增父目录与恢复

扩展 integration.mjs 的 safeDestination/writeFile/apply_result/recover_apply 和当前逐文件恢复记录。复用 baseline/candidate 路径检查、Git index/漂移检查、Orca assertWorktreeCleanForRemoval 的安全前置思路。只在确认路径归属和候选版本时创建父目录，记录本次新建目录、逆序恢复；只清理本次创建且仍安全为空的目录，保留外部编辑，禁止递归误删。拒绝越界/父目录符号链接/文件目录冲突；保留索引、不自动 stage/commit/push。验证新增多层目录、部分应用中断、原有目录保留、外部文件出现、相关/非重叠漂移。

FR13/FR17/FR20，A26/A27/A34–A36/A40 相关分支。

## 4. 统一终端派发、任务归属、取消与控制权

扩展现有 terminal.mjs 和 SQLite，而非第二套调度器。重点参考 T3 EffectOutbox 的 process-bound 分类：事务登记意图，外部提交，实际回执；queued/maybe_sent/confirmed，重启先对账。不把粘贴或 PTY 存活算执行确认，不自动重放不确定写任务。runner 与终端共用占用/停止/归属，人工接管遵循 FR21 的停止确认后同目录准确原生会话恢复，不盲发 Enter。检查取消启动竞态、断连/进程身份/迟到事件、未知恢复，不仅凭 PID。原生终端设置与审批继续复用。FR06/FR07/FR20/FR21/FR26，A14/A19/A37–A40/A45 相关分支。

## 5. M1 联调与之后

Phase 0 三组探针按 [PHASE0.md](PHASE0.md) 尽早记录（A48 原生唤醒、Codex 权限/配置/续聊、hc 冷启动保活；hc 后台能力不阻断 M1，另有 PTY 前置）。A48 不支持时明确等待用户继续，不做模型短等待循环；Session Pin 无可靠身份时标不支持/未验证。M1 最终实机：选择一次 Codex → Google 普通工程目标 → 隔离候选 → 读真实 B→W 差异 → 受控测试 → Google 复核/至多两轮返修 → 授权回写/恢复 → 汇报。不得混淆候选验证与最终主工作区验证；不得人工搬运任务/结果。

M2 按原 PRD 接 Claude Code、CodeBuddy 独立适配、角色分工、跨 CLI 审查和实测支持的 A48。优先官方结构化接口，参照 REUSE.md 的 Orca/T3 小模块；每端先做本机权限、准确 ID 与终态探针，再决定是否需要 app-server/ACP/SDK。M3 仍是经验证的 hc 可选后台和按需增强。保留全部 48 项验收编号，部分/不支持如实登记，不提前改写产品完成标准。

## 每个 PR 的交付格式

- 基准与最终 HEAD、PR/CI 链接、实际变更、对应 FR/A 分支。
- 复用说明：官方调用、本仓已有函数、上游固定源码与采用方式、未采用原因、仅参考 vs 实际接入。
- 测试先复现问题再修复；既有 npm test / npm run package、当前 HEAD CI、需真宿主的独立证据。
- 剩余限制、迁移与恢复影响、是否阻塞该步；等待用户验收，不自动合并。不将此规划当作代码已开发。
