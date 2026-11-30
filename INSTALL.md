# 在 macOS 安装并验证 AGY Orchestrator

## 本机安装与日常使用

在源码目录执行 `npm ci` 和 `npm run install:local`，再打开 Antigravity 新会话。安装器会把插件放到本机插件目录，并记录运行时、已安装的 CLI 路径和数据目录。更新后如果仍加载旧工具，先退出该插件的活动终端并结束活动任务，再重启 Antigravity。

### 候选包安装、升级与回滚

候选包由 `npm run package` 生成，校验和与文件名写入 `dist/agy-orchestrator-<version>.tar.gz.sha256`。先从本机终端解压并核对绝对路径，再运行安装器。安装器会拒绝替换非本安装器管理的目录；升级前如仍有活动或未知任务会直接失败。

```sh
AGY_VERSION="$(node -p 'require("./plugin.json").version')"
(cd dist && shasum -a 256 -c "agy-orchestrator-$AGY_VERSION.tar.gz.sha256")
AGY_PLUGIN_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/agy-candidate.XXXXXX")"
tar -xzf "dist/agy-orchestrator-$AGY_VERSION.tar.gz" -C "$AGY_PLUGIN_STAGE"
node "$AGY_PLUGIN_STAGE/scripts/install-local.mjs" \
  "$HOME/.gemini/config/plugins/agy-orchestrator"
```

升级前保留旧插件目录和 SQLite 快照；回滚时先停止任务、移走新目录，再恢复旧目录与同一批数据文件。不要用旧代码打开正在运行的新版本数据库。

```sh
AGY_TARGET="$HOME/.gemini/config/plugins/agy-orchestrator"
AGY_DATA="${AGY_ORCHESTRATOR_DATA_DIR:-$HOME/.gemini/antigravity/plugin_data/agy-orchestrator}"
AGY_STAMP="$(date +%Y%m%d%H%M%S)"
AGY_BACKUP="$HOME/.gemini/antigravity/agy-orchestrator-backups/$AGY_STAMP"
mkdir -p "$AGY_BACKUP"
cp -R "$AGY_TARGET" "$AGY_BACKUP/plugin"
cp "$AGY_DATA/orchestrator-v1.sqlite" "$AGY_BACKUP/orchestrator-v1.sqlite"

# 回滚：先结束所有任务与终端，再执行
mv "$AGY_TARGET" "$AGY_TARGET.failed-$AGY_STAMP"
cp -R "$AGY_BACKUP/plugin" "$AGY_TARGET"
cp "$AGY_BACKUP/orchestrator-v1.sqlite" "$AGY_DATA/orchestrator-v1.sqlite"
```

回滚后重启 Antigravity，并重新调用 `capabilities` 和 `get_settings` 确认实际加载版本与数据目录。

### 交互式 CLI 终端

把安装器显示的 `dataDirectory` 和工作树绝对路径填入下方命令。之前已启用的工作树可直接使用。

```sh
PLUGIN_DATA=/absolute/plugin-data node scripts/configure.mjs enable /absolute/project
```

1. 在 Antigravity 左侧插件菜单打开 **CLI 终端**，或在会话右侧点 **＋ → Plugins → CLI 终端**。选择工作树和已安装的 Codex、Claude Code 或 CodeBuddy，点击 **启动终端**。
2. 在终端里输入只读请求，例如让 CLI 返回当前目录名。确认能看到实时响应，拖动面板时 CLI 界面会随窗口调整。可用 CLI 原生按键或命令中断、续聊、确认权限以及退出。
3. 切到其他页面再打开 **CLI 终端**。应能看到上一条指令，并能在原会话中接着输入。插件 MCP 服务重启会结束其终端进程。需要恢复历史会话时，请用 CLI 自带的恢复功能。
4. 普通工程任务默认让主模型调用 `start_task`，由托管 runner 执行，不需要用户粘贴或按 Enter。只有用户明确要求人工终端、一次性终端派工或接管时，才使用 **Antigravity 派活** 的粘贴流程。

交互终端在所选工作树直接启动 CLI，使用它自身的账号、配置和权限。插件在内存中保留最近的终端输出用于重连，CLI 自身的会话保存规则继续生效。

### 隔离审核接口

此前的隔离审核接口仍可读取已有的任务记录和操作候选。首次启用隔离审核须完成下文权限探针。将本机 App `capabilities` 结果中的 `dataDirectory` 用作 `PLUGIN_DATA`，再运行 `node scripts/configure.mjs confirm-review /absolute/project /absolute/codex`。

### 执行偏好

在设置了 `PLUGIN_DATA` 的本机终端，用 `node scripts/configure.mjs set-default codex` 设置全局默认。在命令末尾加工作树绝对路径可设置项目覆盖。用 `plan [项目路径]` 查看生效来源、版本和就绪状态，用 `reset-default [项目路径]` 清除对应范围的设置。对话中如需临时指定，在派活请求里明确所选 CLI 即可。

M1 的运行端为 Codex。可以提前保存 Claude Code 或 CodeBuddy，派活时会报告该执行端尚未就绪。保存偏好与启用项目、确认只读和确认候选修复分别生效。隔离审核任务保留登记时的方案，续聊沿用原会话。Session Pin 需要宿主提供可验证的会话身份，当前 MCP 接口会报告未就绪。

### 人工接管

接管能力默认关闭。`codex resume --help` 必须实际列出准确会话参数，操作者还应确认该版本的原生交互恢复行为。确认只绑定指定路径和版本；参数存在本身不等于真机能力已通过。

```sh
PLUGIN_DATA=/absolute/plugin-data node scripts/configure.mjs confirm-takeover /absolute/project /absolute/codex
```

受管任务先用 `takeover_task` 停止并确认 runner/CLI 退出，再用 `takeover_resume` 在同一候选目录执行 `codex resume <SESSION_ID>`。人工控制期间，自动 `start_task`、续聊修复、验证和回写都会因同一占用受阻。操作者结束人工会话后调用 `takeover_return`；只有人工会话确认退出、候选重新审计完成，旧验证和回写授权才会作废并释放控制。若恢复能力未确认或退出无法核实，保持接管关闭或控制未知，不自动抢回。

### 托管测试

用本机的 `configure.mjs set-test` 登记项目的验证命令和相关输入。命令在候选工作树中以 argv 数组执行。请使用绝对路径指定可执行文件，测试代码与输入用相对于候选工作树的路径。

```sh
PLUGIN_DATA=/absolute/plugin-data node scripts/configure.mjs set-test /absolute/project \
  '{"argv":["/absolute/path/to/node","--test","test/smoke.test.mjs"],"inputs":["package-lock.json"]}'
```

1. 对修复候选调用 `get_result` 并传入 `diff: true`。读完同一版本的两套分页，直到 `reviewComplete: true`，再判断差异是否满足任务要求。
2. 调用 `verify_candidate`，传入候选任务 ID、`runTests: true`、此次差异的 `diffVersion` 和用于重试的 `requestId`。可同时提供独立的文件检查。返回的任务 ID 用于查询测试进度或取消。
3. 测试结束后查看候选任务的 `verification`，分别核对 `fileChecks` 和 `commandChecks`。如果测试修改了候选，先复核更新的差异并重新验证。分页记录只表示两套页已返回，语义审查需要独立判断。

命令的绝对路径文件参数须加入 `externalInputs`，以绑定外部脚本及声明的依赖文件。运行时身份及声明输入参与验证版本。未声明的传递依赖仍需单独核对。用 `test-registration` 查看登记，用 `clear-test` 清除登记。已要求托管测试的候选保留该要求。

人工复核后，从本机终端授权准确版本，再交给 `apply_result`。登记、授权和复核分别生效。

```sh
PLUGIN_DATA=/absolute/plugin-data node scripts/configure.mjs authorize-apply /absolute/project TASK_ID VERIFICATION_VERSION
```

## 用临时项目验收

先在一个临时 Git 项目里验证。需要 Antigravity 桌面 App、已登录的 Codex CLI、Git，以及 Node.js 22.13 或更新版本。安装和 MCP 预检不会发起 Codex 模型请求。第 3 步的权限探针和第 4 步的实际任务会使用 Codex 额度。

## 1. 准备临时项目并安装插件

在 AGY Orchestrator 源码根目录运行下列命令。保留这个终端窗口，后续步骤会复用其中的路径变量。

```sh
node --version
git --version
AGY_NODE_PATH="$(command -v node)"
AGY_CODEX_BIN="$(command -v codex)"
"$AGY_CODEX_BIN" --version
npm ci
npm run package

AGY_VERSION="$(node -p 'require("./plugin.json").version')"
(cd dist && shasum -a 256 -c "agy-orchestrator-$AGY_VERSION.tar.gz.sha256")
AGY_TEST_REPO="$(mktemp -d "${TMPDIR:-/tmp}/agy-orchestrator.XXXXXX")"
git -C "$AGY_TEST_REPO" init -q
printf '.agents/\n' > "$AGY_TEST_REPO/.gitignore"
printf 'AGY-SMOKE-OK\n' > "$AGY_TEST_REPO/fixture.txt"
git -C "$AGY_TEST_REPO" add .gitignore fixture.txt
git -C "$AGY_TEST_REPO" -c user.name='AGY Smoke Test' \
  -c user.email='smoke@example.invalid' -c commit.gpgSign=false \
  -c core.hooksPath=/dev/null commit -qm 'Add smoke test fixture'

AGY_LOCAL_PLUGIN="$AGY_TEST_REPO/.agents/plugins/agy-orchestrator"
AGY_LOCAL_DATA="$(mktemp -d "${TMPDIR:-/tmp}/agy-orchestrator-data.XXXXXX")"
mkdir -p "$AGY_LOCAL_PLUGIN"
tar -xzf "dist/agy-orchestrator-$AGY_VERSION.tar.gz" -C "$AGY_LOCAL_PLUGIN"
"$AGY_NODE_PATH" -e '
  const fs = require("node:fs");
  const [file, node, codex, data] = process.argv.slice(1);
  if (![node, codex].every(p => require("node:path").isAbsolute(p))) {
    throw new Error("请先确认 node 和 codex 的绝对路径");
  }
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const server = config.mcpServers["agy-orchestrator"];
  server.command = node;
  server.env = { ...server.env, AGY_CODEX_PATH: codex, AGY_ORCHESTRATOR_DATA_DIR: data };
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
' "$AGY_LOCAL_PLUGIN/mcp_config.json" "$AGY_NODE_PATH" "$AGY_CODEX_BIN" "$AGY_LOCAL_DATA"
printf '在 Antigravity 中打开此项目：%s\n' "$AGY_TEST_REPO"
```

`command -v codex` 如果没有返回路径，请先定位已安装的官方 Codex CLI，再把它的绝对路径赋给 `AGY_CODEX_BIN`。上述配置只写入临时项目中的插件副本。工作区插件的发现路径见 [Antigravity 插件文档](https://antigravity.google/docs/plugins#manual-plugin-installation)。

如已安装单独的 Antigravity CLI，也可先执行 `agy plugin validate --strict "$AGY_LOCAL_PLUGIN"` 检查目录结构。桌面验收仍以 App 中的实际加载为准。 [Antigravity 插件构建文档](https://antigravity.google/docs/build-plugins#validate-and-test-locally-agy-plugin-validate)

## 2. 在 App 中确认 MCP 已加载

在 Antigravity 的 Projects 中添加上一步输出的临时目录。在 macOS 文件选择框中，可按 `⌘⇧G` 粘贴绝对路径。用该项目新建本地会话，并保持在现有工作树中。输入 `/bridge`，再发下面这段请求。 [Antigravity Projects 文档](https://antigravity.google/docs/projects)

```text
请调用 call_mcp_tool。ServerName 为 agy-orchestrator_agy-orchestrator，ToolName 为 capabilities，Arguments 为 {}。回显实际工具结果。先不要启动任务。
```

展开工具调用结果，确认确实调用了 `capabilities`。`codex.path` 和 `codex.version` 应对应所选的 CLI，`execParameters` 应为 `true`，`dataDirectory` 应是项目外的绝对路径。工作区安装使用第 1 步配置的 `AGY_ORCHESTRATOR_DATA_DIR`。宿主提供 `PLUGIN_DATA` 时优先使用宿主路径。路径如果经过符号链接，回执可能显示解析后的真实路径。插件如果未出现，先检查打开的项目根目录正确，再检查 `plugin.json` 是否直接位于 `$AGY_LOCAL_PLUGIN`，然后新建会话重试。 [Antigravity MCP 插件配置](https://antigravity.google/docs/build-plugins#authoring-plugin-components)

更新插件或改动 `mcp_config.json` 后，App 可能继续复用已启动的 MCP 进程。如果新会话仍返回旧配置，结束该插件的活动任务后重启 App，再调用 `capabilities`。

## 3. 验证 Codex 只读权限并启用该项目

在保留的终端里运行探针。它会启动一次真实 Codex 请求，在另一个临时 Git 仓库里读取测试文件。探针只接受实际写入拒绝作为证据。`denialSource: "exec"` 表示模型回合执行的命令被拒绝。`denialSource: "sandbox"` 表示模型未产生拒绝证据，探针用 Codex 的内置只读沙箱直接运行了写入测试。通过时应看到 `result: "passed"`、`readObserved: true`、`denialObserved: true` 和 `fixtureUnchanged: true`。如果是 `unverified`，保留回执，先检查 Codex 登录、权限和配置来源。 [Codex 非交互执行文档](https://learn.chatgpt.com/docs/non-interactive-mode) · [Codex 沙箱文档](https://learn.chatgpt.com/docs/sandboxing)

```sh
"$AGY_NODE_PATH" "$AGY_LOCAL_PLUGIN/scripts/probe-review.mjs" "$AGY_CODEX_BIN"
```

确认探针通过、CLI 路径和版本与 App 回执对应，并且该 App 环境使用预期的 Codex 账号、provider 和 MCP 配置。将第 2 步返回的 `dataDirectory` 粘贴给下方变量，再启用临时工作树。确认记录绑定该项目的 Codex 路径和版本。

```sh
AGY_PLUGIN_DATA='/粘贴 capabilities 返回的 dataDirectory'
PLUGIN_DATA="$AGY_PLUGIN_DATA" "$AGY_NODE_PATH" \
  "$AGY_LOCAL_PLUGIN/scripts/configure.mjs" confirm-review "$AGY_TEST_REPO" "$AGY_CODEX_BIN"
```

## 4. 在 App 中走完一条真实任务

先在 Terminal 里写入一个未提交的变化。保留这个终端的测试路径。

```sh
printf 'AGY-DIRTY-FIXTURE\n' > "$AGY_TEST_REPO/fixture.txt"
```

回到同一个 App 项目会话。将下方的项目路径换成 `$AGY_TEST_REPO` 的实际值，再发送请求。

```text
请调用 agy-orchestrator_agy-orchestrator 的 start_task 提交只读任务。
project 是 <临时项目的绝对路径>，requestId 是 agy-smoke-01，workspace 是 candidate。
请让 Codex 只读 fixture.txt 并返回其中的内容。先把 taskId 告诉我，等我让你查看结果。
```

首次回执应包含 `taskId` 和 `preparing`。随后请 App 对该 ID 调用 `get_result`。验收时记录以下结果。

| 观察 | 通过条件 |
| --- | --- |
| 插件与 MCP | App 实际调用 `capabilities`、`start_task` 和 `get_result`。 |
| 隔离候选目录 | `workspace` 为 `candidate`，`runDirectory` 在插件数据目录内，`baselineHead` 对应临时项目的 HEAD。 |
| 真实 Codex 结果 | 状态为 `awaiting_review`，有 `sessionId` 和 `turn.completed`，摘要包含 `AGY-DIRTY-FIXTURE`。 |
| 主工作区 | `cat "$AGY_TEST_REPO/fixture.txt"` 仍输出 `AGY-DIRTY-FIXTURE`，`git -C "$AGY_TEST_REPO" show :fixture.txt` 仍输出 `AGY-SMOKE-OK`。 |

保留 Antigravity 版本、`capabilities` 和探针回执、任务 ID 与终态。`awaiting_review` 表示 Codex 已返回，主模型复核仍待完成。关窗保活和原生完成唤醒另行验收。

## 5. 验收准确续聊和回写

如果只验收续聊，可直接对上一步任务调用 `resume_task`，参数为 `project`、原 `taskId`、新的 `requestId` 和 `goal`。先后创建 A、B 两个不同会话，并让每个会话记住一个私有测试标记。续聊 A 时，检查新 run 的 `parentTaskId`、`runDirectory`、`evidence.resumedSessionId` 和 `evidence.sessionId`。两项会话 ID 必须都等于 A，回答也应回忆起 A 的标记。测试错误项目、候选变化和配置变更时，预期受阻。

验收修复和回写时，先用同一临时项目执行 `confirm-fix`。此命令应在启动审核任务前执行，因为配置变更会使旧绑定失效。只有对临时项目确认了候选写入范围后才启用。

```sh
PLUGIN_DATA="$AGY_PLUGIN_DATA" "$AGY_NODE_PATH" \
  "$AGY_LOCAL_PLUGIN/scripts/configure.mjs" confirm-fix "$AGY_TEST_REPO" "$AGY_CODEX_BIN"
```

1. 暂存 `fixture.txt` 的一版内容，再做一版未暂存编辑。用 `workspace: "candidate"` 启动只读任务，然后用 `resume_task` 和 `mode: "fix"` 明确授权把候选中的 `fixture.txt` 改为指定内容。检查 Codex 返回原会话 ID，主工作区未发生文件写入。
2. 用修复任务 ID 调用 `verify_candidate`。单个文本文件可提供 `file: "fixture.txt"` 和 `expectedText: "AGY-VERIFIED\n"`。多个文件使用 `checks`，例如 `{"fixture.txt":"<预期 SHA-256>"}`，预期删除的路径用 `null`。按独立的预期内容计算哈希，例如 `printf 'AGY-VERIFIED\n' | shasum -a 256`。若验证依赖锁文件，使用 `inputs` 列出相对路径。
3. 人工复核并用 `authorize-apply` 授权 `verify_candidate` 返回的 `version`，然后交给 `apply_result`。无冲突时结果应为 `applied`，`git show :fixture.txt` 仍能读到原来的暂存内容，HEAD 不变。支持常规文件修改、新增和删除。新增父目录按归属登记，恢复只清理本次创建且仍为空的目录。
4. 分别制造同一文件改动、验证输入改动、候选核验后改动和无交集漂移。前三种应受阻；无交集漂移在默认模式下允许回写并返回 `not_reverified`，在 `strict: true` 时要求按当前主工作区重建候选和核验。中断后用 `recover_apply` 和返回的 `integrationId` 恢复未被再次修改的路径。

当前验证门槛检查文件内容与声明的输入。重新构建严格模式候选、运行项目测试以及处理 `remaining` 里的外部改动由操作者分别确认。

## 停用测试

如果任务仍在运行，先用 `cancel_task` 停止。然后在 Terminal 停用该工作树，或在 Antigravity 的 `Customizations → Installed` 停用插件。候选目录和执行记录会留存供检查。 [Antigravity 插件管理文档](https://antigravity.google/docs/plugins#managing-plugins-by-surface)

```sh
PLUGIN_DATA="$AGY_PLUGIN_DATA" "$AGY_NODE_PATH" \
  "$AGY_LOCAL_PLUGIN/scripts/configure.mjs" disable "$AGY_TEST_REPO"
```
