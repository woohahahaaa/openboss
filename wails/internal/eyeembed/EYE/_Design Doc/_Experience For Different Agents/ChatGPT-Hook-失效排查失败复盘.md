# ChatGPT Hook 失效排查失败复盘

## 1. 事故现象

ChatGPT EYE 在 Center 的 debug console 中持续发送 heartbeat，说明 MCP 进程和 WebSocket 正常；但 ChatGPT 的 session 列表为空。用户在 ChatGPT 中发送消息后，新 session 仍未进入 Center。

针对本次“有 heartbeat、发送新消息后仍无新 session”的现象，最终确认的直接阻塞不是 Center 入表、EYE 配对、轮询或前端过滤，而是 Codex 已加载插件 hooks，但将它们标记为 `untrusted`，因此没有执行生命周期 hook。这一结论只解释本次 session 不入表故障，不代表 ChatGPT EYE 的其他功能没有独立问题。

## 2. 最终证据

在本机 Codex CLI `0.151.0-alpha.7.2` 中，`hooks/list` 返回 OpenBoss 的 7 个**实际加载** hooks：

- `enabled=true`
- `source=plugin`
- `pluginId=openboss-eye@openboss-local`
- `trustStatus=untrusted`

注意：插件 `payload/hooks.json` 声明了 9 类事件，但本机 Codex `0.151.0-alpha.7.2` 的 `hooks/list` 只加载了 7 类：

```text
PreToolUse
PostToolUse
SessionStart
SessionEnd
UserPromptSubmit
SubagentStop
Stop
```

`PostToolUseFailure` 和 `StopFailure` 没有出现在实际加载列表中。另有 warning 表明 `SessionEnd` 的配置超时从 5 秒被宿主强制压到 3 秒。因此下文的“7 个 hooks 全部 trusted”是指当前宿主实际加载的 7 个，不等于 payload 中声明的 9 个事件全部受支持。

把每个 hook 的 `currentHash` 写入 `~/.codex/config.toml`：

```toml
[hooks.state."<hook-key>"]
trusted_hash = "sha256:<currentHash>"
```

重新查询后，7 个 hook 全部变为 `trustStatus=trusted`。重启 ChatGPT 并发送 `3333` 后：

- `~/.codex/wogo-session.json` 立即写入真实 session ID；
- Codex 日志出现 `hook/started` 和 `hook/completed`；
- Center 自动显示 session；
- session name 正确补为 `3333`；
- `oc.session.get` 轮询返回 `ok`；
- 发送测试消息成功。

## 3. 关键操作：如何把 hooks 设置为 trusted

这是本次修复最关键、安装器最容易漏掉的操作。**安装插件、启用插件、启动 MCP 都不会自动信任插件 hooks。**

本次是在用户明确要求修复 OpenBoss 自动 hook 后，通过写入 Codex 的 hook 信任状态完成授权。今后的安装器不能把“同意安装插件”默认解释为“同意自动执行所有 hook 命令”；必须单独展示将执行的命令并取得明确同意，或者使用 Codex 提供的审核界面（若当前宿主提供）。

下面记录的是本机 Codex `0.151.0-alpha.7.2` 已验证有效的修复方法。`hooks/list` 和 `hooks.state` 属于宿主实现细节，升级 Codex 后应重新核对协议，不能永久写死为跨版本 API。

### 3.1 从 Codex 获取真实状态

不要自己计算 hash，也不要从旧版本复制 hash。应调用当前 Codex app-server 的 `hooks/list`，让宿主返回每个 hook 的：

- `key`
- `currentHash`
- `trustStatus`
- `enabled`
- `source`
- `pluginId`

请求方法是：

```text
hooks/list
```

请求参数应包含一个实际 ChatGPT workspace：

```json
{
  "cwds": ["/Users/Agent/Documents/Codex/实际会话目录"]
}
```

OpenBoss hook 的返回结果类似：

```json
{
  "key": "openboss-eye@openboss-local:hooks.json:user_prompt_submit:0:0",
  "currentHash": "sha256:3aae...",
  "enabled": true,
  "source": "plugin",
  "pluginId": "openboss-eye@openboss-local",
  "trustStatus": "untrusted"
}
```

经用户单独同意执行 OpenBoss hooks 后，只处理同时满足以下条件的记录，不能误信任其他插件：

```text
source == plugin
pluginId == openboss-eye@openboss-local
enabled == true
```

### 3.2 写入 `~/.codex/config.toml`

对每个 OpenBoss hook，把返回的 `key` 作为 TOML section 名，把对应的 `currentHash` 写为 `trusted_hash`：

```toml
[hooks.state."openboss-eye@openboss-local:hooks.json:pre_tool_use:0:0"]
trusted_hash = "sha256:<该 hook 的 currentHash>"

[hooks.state."openboss-eye@openboss-local:hooks.json:post_tool_use:0:0"]
trusted_hash = "sha256:<该 hook 的 currentHash>"

[hooks.state."openboss-eye@openboss-local:hooks.json:session_start:0:0"]
trusted_hash = "sha256:<该 hook 的 currentHash>"

[hooks.state."openboss-eye@openboss-local:hooks.json:session_end:0:0"]
trusted_hash = "sha256:<该 hook 的 currentHash>"

[hooks.state."openboss-eye@openboss-local:hooks.json:user_prompt_submit:0:0"]
trusted_hash = "sha256:<该 hook 的 currentHash>"

[hooks.state."openboss-eye@openboss-local:hooks.json:subagent_stop:0:0"]
trusted_hash = "sha256:<该 hook 的 currentHash>"

[hooks.state."openboss-eye@openboss-local:hooks.json:stop:0:0"]
trusted_hash = "sha256:<该 hook 的 currentHash>"
```

注意事项：

1. 必须合并写入现有 `config.toml`，不能覆盖整个文件。
2. 必须保留其他插件、模型、MCP 和项目配置。
3. `trusted_hash` 写在 `config.toml` 的 `hooks.state`，**不是写进插件的 `hooks.json`**。
4. 每个 hook 的 hash 不同，不能用一个 hash 填全部。
5. 任何插件升级或 hook 定义变化后，都必须重新读取 `currentHash`；不要假设旧 hash 仍有效。
6. 本次返回的 `command` 已展开为包含 `0.1.6` cache 路径的绝对命令，但我们没有审计 Codex 的 hash 算法，因此不能断言版本号或路径必然是 hash 的独立组成字段；唯一可信来源是当前 `hooks/list.currentHash`。
7. 这是执行本地命令的安全授权，必须获得用户对 hooks 的单独明确同意，不能仅凭插件已安装就自动授信。

### 3.3 再次验证

写入后再次调用 `hooks/list`。成功标准不是“配置写过了”，而是 OpenBoss 的每一项都必须返回：

```text
enabled=true
trustStatus=trusted
```

只要还有一项**已加载且预期启用**的 OpenBoss hook 是 `untrusted` 或 `modified`，就不能宣称 hook 安装完成。不能拿 payload 文件里的声明数量硬套：必须以当前 Codex 实际加载结果为准，并单独检查 loader 的 warnings/errors。

本机当前存在以下兼容性告警，安装器和测试不应忽略：

```text
clamping SessionEnd hook timeout to 3s
```

此外，payload 声明但未被 `hooks/list` 返回的事件必须记录为“当前宿主未加载/待确认支持”，不能宣称已成功安装或已信任。

最后完整重启 ChatGPT，并发送一条普通消息。必须同时验证：

- Codex 日志出现 `hook/started` 和 `hook/completed`；
- `~/.codex/wogo-session.json` 写入这条消息的真实 session ID；
- Center 出现该 session；
- name 能在 hook 当下或后续轮询中补齐。

### 3.4 为什么用户以前没有手动点击

用户没有手动批准过 hooks 并不表示此前没有信任记录。旧备份 `~/.codex/config.toml.bak-wogo-143108` 中存在多条：

```toml
[hooks.state."<plugin-id>:<hook-key>"]
trusted_hash = "sha256:..."
```

但必须准确区分：该备份中的记录属于旧插件 `wogo-bridge@wogo-local`，**不是** `openboss-eye@openboss-local` v0.1.4 的直接信任记录。它能证明的是：此前确实存在由安装流程或协助安装的 AI 自动写入 `hooks.state.*.trusted_hash` 的做法，因此用户无需手点；它不能单独证明 v0.1.4 OpenBoss 的每个 hash 是何时、由谁写入的。

本次可直接证明的是：0.1.6 的 7 个已加载 hooks 起初全部是 `untrusted`；写入它们各自的 `currentHash` 后全部变为 `trusted`，重启并发送真实消息后 session、name 和轮询恢复正常。

## 4. 为什么 `b7c3e8b` 当时能用

提交 `b7c3e8bc298c61cd11b30c3bf4bd99394bf80c49` 的时间是 `2026-08-30 22:18:34 +08:00`，提交说明为：

> Workbuddy和ChatGPT都能够正常显示进程，显示此session并且获取name，只是有时候速度慢一点

这个提交本身只删除了 WorkBuddy 中 4 行代码，没有修改 ChatGPT。它记录的是一个当时已经可用的系统状态，不是 ChatGPT 修复提交。

该提交 tree 中 ChatGPT EYE 版本是 v0.1.4。结合当时段 Codex 日志中的 `hook/started`、`hook/completed`、Center 收到的 ChatGPT session 活动以及提交说明，可以确认当时用于 session 上报的 hook 链路确实在运行。现有证据无法还原 v0.1.4 的具体 `openboss-eye` 信任条目，也不能确定它是通过界面批准、旧插件迁移还是协助安装的 AI 写入；只能确认用户本人没有手动操作，而当时的有效运行状态已经具备执行权限。

新版本中，`hooks/list` 展示的实际命令包含新的 cache 版本路径，而新加载的 hooks 状态为 `untrusted`。因此可以确认新版本没有继承可用信任；不能仅凭现有证据断言具体是“路径变化”这一项导致 hash 变化，因为 Codex 的 hash 算法没有被审计。MCP 不依赖这组 hook 信任，因此仍有 heartbeat，形成了“插件在线但 session 永远不出现”的误导性现象。

## 5. 本次排查犯过的错误

### 5.1 把 heartbeat 当成整个插件正常

heartbeat 只能证明 MCP WebSocket 在线，不能证明生命周期 hooks 已执行。ChatGPT EYE 有两条独立链路：

```text
MCP 子进程 -> WebSocket -> heartbeat、命令收发
Codex hook -> 短进程 --hook -> HTTP /api/eye/hook -> session 入表
```

以后看到“有 heartbeat、无 session”，第一步必须检查 hook，不应先修改配对逻辑。

### 5.2 没有第一时间读取 debug console 和 Codex 原生日志

前期反复猜测 cache、安装路径、Center 清理和 hook schema，浪费了大量时间。实际上应立即检查：

- Center `/api/debug/events?agent=chatgpt`；
- `~/.codex/wogo-session.json` 的更新时间和 session ID；
- `~/.codex/logs_2.sqlite` 中是否有 `hook/started`、`hook/completed`；
- Codex app-server 的 `hooks/list`。

尤其要注意：Center debug console 当前主要观察 WebSocket 协议和 watchdog，hook 通过 HTTP 进入，不一定直接显示为 hook 事件。不能因为 debug console 只有 heartbeat，就断言 hook 的具体失败位置。

### 5.3 直接恢复参考 commit

用户要求“参考完整可用版本如何完成关键操作”，错误地理解成了直接恢复 `b7c3e8b`。这会回退后来新增的发送注入、重连和 Center hook-attributed 路由，无法解释真正差异。

正确方法应是：

1. 查看该提交本身相对父提交改了什么；
2. 查看该提交 tree 与当前版本的功能差异；
3. 对照当时的外部运行状态（安装目录、Codex 配置、信任 hash、日志）；
4. 只移植缺失的关键行为。

### 5.4 反复 remove/add 插件

在没有理解 hook 信任机制前执行 `codex plugin remove/add`，会重建 cache 和 hook 注册，使信任问题更复杂。插件重装不是通用修复手段。

以后执行 remove/add 前必须先记录：

- 当前安装版本和 cache 路径；
- `hooks/list` 的 key、currentHash、trustStatus；
- `~/.codex/config.toml` 中对应的 `hooks.state`；
- MCP 和 hook 是否分别正常。

### 5.5 把 manifest/schema 当成唯一根因

当前 0.1.6 产物使用 hooks 文件引用：

```json
{
  "hooks": "./hooks.json"
}
```

不能把旧内嵌对象直接定性为本次故障：`b7c3e8b` 的 v0.1.4 manifest 使用内嵌对象，当时 hooks 实际执行成功。改成当前文档示例式的文件引用有利于匹配现版本插件结构，但本次 session 不入表的决定性证据是 `trustStatus=untrusted`，不是 manifest 形态。0.1.6 被 Codex 正确发现后仍因未信任而不执行，说明必须区分“已加载”和“已获准执行”。

### 5.6 用手动 `--hook` 成功替代自动触发验证

手动运行 bundle 的 `--hook` 能证明：

- bundle 可执行；
- Center hook endpoint 可达；
- session 能入表；
- name 和轮询链路可工作。

但它不能证明 Codex 会自动调用 hook。最终验证必须由用户在 ChatGPT 中发送一条新消息，并同时观察真实 session ID、hook 日志和 Center 状态。

### 5.7 没有先区分正常清理和新消息未上报

用户曾有约一小时没有操作。旧 session 因 EYE 断线或终态超过 grace 被清理，可能是正常行为，不能仅凭空表判断故障。

正确判断条件是：用户发送一条新消息后，新 session 是否立即进入表。没有新的真实操作，就不能验证 hook 是否失效。

## 6. 正确排查顺序

以后遇到 ChatGPT “有 heartbeat、无 session”，严格按以下顺序：

1. 请用户在 ChatGPT 中发送一条可识别的新消息。
2. 从 `~/.codex/session_index.jsonl` 取得新消息的真实 session ID 和 name。
3. 检查 `~/.codex/wogo-session.json` 是否同步更新为该 ID。
4. 检查 `~/.codex/logs_2.sqlite` 是否出现对应时间的 `hook/started`、`hook/completed`。
5. 调用 app-server `hooks/list`，检查 hook 是否存在、enabled、source、currentHash 和 trustStatus。
6. 若 hook 未加载，检查插件 manifest 的 hooks 文件引用和 cache 内容。
7. 若 hook 已加载但 untrusted，把 `currentHash` 作为 `trusted_hash` 写入对应的 `[hooks.state."<key>"]`。
8. 若 hook 已执行但 `wogo-session.json` 未更新，检查 hook stdin schema和 `runHookForwarder`。
9. 若 session 文件已更新但 Center 无节点，手动运行同一 bundle 的 `--hook`，检查 HTTP endpoint、端口发现和 Center 入表。
10. 若已入表但随后消失，再检查 `oc.session.get`、`not_found`、EYE 断线和 grace eviction。

不要跳过前面的证据，直接修改配对、轮询或前端。

## 7. 安装器必须承担的责任

用户不应在每次升级后手工寻找并信任 7 个 hooks。正式安装/升级流程至少应：

1. 安装新插件版本；
2. 通过 Codex app-server `hooks/list` 获取本插件每个 hook 的 key 和 currentHash；
3. 明确告知用户这些 hooks 会执行什么命令；
4. 单独展示 hooks 的来源、事件和实际命令；仅在用户明确同意执行这些 hooks 后，才将对应 hash 写入 `~/.codex/config.toml` 的 `hooks.state`；
5. 保留其他插件和用户 hooks 的状态，不覆盖整个配置；
6. 升级版本或 hook 定义变化后重新读取宿主提供的 `currentHash`，不得自行计算或盲目迁移旧信任；
7. 写入后再次调用 `hooks/list`，当前宿主实际加载且预期启用的 OpenBoss hooks 必须是 `trusted`；
8. 用真实 ChatGPT 消息做端到端验证，不能只检查 MCP heartbeat。

还必须比较“payload 声明事件”和“宿主实际加载事件”：缺失事件与 warnings/errors 要作为兼容性结果展示，不能静默忽略。本机当前就是 9 类声明、7 类加载，且 `SessionEnd` 超时被压为 3 秒。

安装器不得静默自动授信。如果宿主提供审核界面，应优先使用；若只能写入 `hooks.state`，也必须先展示每条命令并取得单独明确同意。用户未同意或 hooks 仍未信任时，应将状态显示为“插件已安装，但自动 hooks 未启用”，不能笼统提示全部安装完成。

## 8. 发布和版本规则

- 修改插件 manifest、hook 命令、bundle 路径或版本号后都必须重新查询 hook hash；不要基于未公开算法预测哪些变化一定会或不会改变 hash。
- 不能覆盖同一版本 cache 后假设 Codex 会自动接受新内容。
- 每个行为变化都应提升 patch 版本并生成新 cache 路径。
- 发布检查必须包含 `hooks/list` 的 trustStatus，而不仅是 build/test/typecheck。
- `bun test`、typecheck 和手动 `--hook` 均不能覆盖宿主信任策略的端到端测试。

## 9. 本次修复后的有效状态

- ChatGPT EYE：v0.1.6；
- 插件 manifest：hooks 使用文件引用；
- 当前 Codex 实际加载的 7 个 OpenBoss hooks：全部 `trusted`；
- payload 额外声明的 `PostToolUseFailure`、`StopFailure`：当前 `hooks/list` 未加载，待做版本兼容处理；
- `SessionEnd`：当前宿主将 timeout 强制压为 3 秒；
- MCP heartbeat：正常；
- 自动 hook：正常；
- session 自动进入 Center：正常；
- name 获取：正常；
- `oc.session.get`：`ok`；
- 发送测试消息：成功。

## 10. 最重要的经验

1. 在线不等于可用，必须按通道分别验证。
2. 参考可用 commit 时，要比较代码、配置、安装状态和宿主策略，不能只看 Git diff。
3. 遇到宿主扩展问题，优先读取宿主自己的状态 API和日志，不要靠路径与版本猜测。
4. 安装成功不等于 hook 获得执行权限。
5. 最终结论必须由真实用户操作形成的端到端证据证明。

## 11. 后续正式接管流程（待实现完成后必须保持）

ChatGPT 的正式接管不应再只有“复制插件文件”一步。自动接管流程必须分为以下独立阶段：

1. Center 将完整插件 payload 写到 Codex 本地 marketplace 实际读取的 `$HOME/plugins/openboss-eye`。
2. Center 调用 Codex 官方 `plugin remove/add openboss-eye@openboss-local`，刷新 cache 到当前版本；不能只覆盖旧 cache 文件。
3. Center 调用当前 Codex 的 `hooks/list`，只展示 `source=plugin`、`pluginId=openboss-eye@openboss-local`、`enabled=true` 的实际 hook 命令。
4. UI 单独展示事件名、实际 command、当前信任状态、未加载事件和 Codex warnings；用户必须单独明确同意执行这些命令。
5. 用户同意后，Center 再次读取 `hooks/list` 的当前 hash，仅将用户确认的 OpenBoss hook 的 `currentHash` 合并写入 `~/.codex/config.toml` 的 `hooks.state`。
6. Center 再次调用 `hooks/list`，确认当前实际加载且预期启用的 hooks 是 `trusted` 或 `managed`。
7. 只有授权成功后，ChatGPT 才应被标为已接管并加入 Center Agent 列表。
8. UI 必须提示用户完整退出 ChatGPT（Command+Q）并重新打开；不要自动杀掉 ChatGPT 主进程。
9. 用户发送一条普通消息后，安装完成标准是：Codex 有 hook 日志、`wogo-session.json` 为真实 ID、Center 出现 session、name 可获取。

远程接管不能由本机 Center 读取或修改目标机器的 `~/.codex/config.toml`。手动步骤必须把“插件文件已复制”和“hooks 已信任”分开说明，要求用户在目标机器执行相同的 inspect、审核、授权、复查和完整重启流程。

## 12. 配对模式改为可选项（本次设计变更）

本次把 session↔EYE 配对从“默认开启”改为“默认关闭、按 Agent 可选”，理由是上一节确认的结论：不配对是常见且正常的形态，只有需要精确区分“这个 session 属于哪个 EYE”时才要配对。

- **配置**：`~/.openboss/config.json` 新增 `pairingEnabled`（按 agent 的布尔 map，默认全关）。
- **Center 行为**（`wsserver/server.go`）：
  - `observe()` 在开关关闭时仍保留观察，但不 claim 配对、不写 `sessionPairedEye`；
  - `resolveSendTarget` / `BindSessionSource` 在开关关闭时跳过配对，统一按“session 归属 agent → 任一在线 EYE”兜底路由（命令照常送达）；
  - 开关开启时恢复原有观察式配对与“命令只发配对 EYE”的约束。
- **支持/不支持**：支持白名单存放在 source 文件 `center/internal/eyeconnect/pairing-supported.json`（`go:embed`）；仅 opencode/openclaw 支持（`TypePaired`，可观察式配对）。WorkBuddy、chatgpt 产品层不支持（WorkBuddy 工程上虽可观察式配对，但 `-1` 哨兵只表示不能按进程身份配对；产品决策是不对 WorkBuddy 开放配对开关）。
- **开启失败**：开启配对是"尝试开启"——必须在白名单、配置已开、运行时就绪（该 agent 有兼容已注册 EYE）三者兼备才激活。装旧版插件未注册 → 开启失败，降级非配对运行，UI 显示"开启失败"。
- **界面**：设置新增“配对模式”面板；未开启配对的 Agent 不显示 EYE 数量，会话详情不显示配对 EYE 字段。
- **API**：`/api/config` GET/POST 透传 `pairingEnabled`；`/api/state` 每个 agent 返回 `pairingEnabled`+`pairingSupported`。
- 设计详见 `EYE/_Design Doc/eye-session-pairing-modes.md`。
