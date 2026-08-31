# ChatGPT Hook 失效排查失败复盘

## 1. 事故现象

ChatGPT EYE 在 Center 的 debug console 中持续发送 heartbeat，说明 MCP 进程和 WebSocket 正常；但 ChatGPT 的 session 列表为空。用户在 ChatGPT 中发送消息后，新 session 仍未进入 Center。

最终确认的根因不是 Center 入表、EYE 配对、轮询或前端过滤，而是 Codex 已加载插件 hooks，但将它们标记为 `untrusted`，因此没有执行生命周期 hook。

## 2. 最终证据

Codex `hooks/list` 返回 OpenBoss 的 7 个 hooks：

- `enabled=true`
- `source=plugin`
- `pluginId=openboss-eye@openboss-local`
- `trustStatus=untrusted`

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

## 3. 为什么 `b7c3e8b` 当时能用

提交 `b7c3e8bc298c61cd11b30c3bf4bd99394bf80c49` 的时间是 `2026-08-30 22:18:34 +08:00`，提交说明为：

> Workbuddy和ChatGPT都能够正常显示进程，显示此session并且获取name，只是有时候速度慢一点

这个提交本身只删除了 WorkBuddy 中 4 行代码，没有修改 ChatGPT。它记录的是一个当时已经可用的系统状态，不是 ChatGPT 修复提交。

当时运行的是 ChatGPT EYE v0.1.4。Codex 日志明确显示 v0.1.4 hooks 正在执行。旧安装流程或当时协助安装的 AI 已把 hooks 的信任 hash 写入 `~/.codex/config.toml`，所以用户不需要手动点击信任。

升级插件后，hook 命令中的 cache 版本路径从 `0.1.4` 变成 `0.1.5`/`0.1.6`。Codex 的 hook hash包含实际命令和路径；路径变化后旧 hash 不再匹配，新 hooks 回到 `untrusted`。MCP 不依赖这组 hook 信任，因此仍有 heartbeat，形成了“插件在线但 session 永远不出现”的误导性现象。

## 4. 本次排查犯过的错误

### 4.1 把 heartbeat 当成整个插件正常

heartbeat 只能证明 MCP WebSocket 在线，不能证明生命周期 hooks 已执行。ChatGPT EYE 有两条独立链路：

```text
MCP 子进程 -> WebSocket -> heartbeat、命令收发
Codex hook -> 短进程 --hook -> HTTP /api/eye/hook -> session 入表
```

以后看到“有 heartbeat、无 session”，第一步必须检查 hook，不应先修改配对逻辑。

### 4.2 没有第一时间读取 debug console 和 Codex 原生日志

前期反复猜测 cache、安装路径、Center 清理和 hook schema，浪费了大量时间。实际上应立即检查：

- Center `/api/debug/events?agent=chatgpt`；
- `~/.codex/wogo-session.json` 的更新时间和 session ID；
- `~/.codex/logs_2.sqlite` 中是否有 `hook/started`、`hook/completed`；
- Codex app-server 的 `hooks/list`。

尤其要注意：Center debug console 当前主要观察 WebSocket 协议和 watchdog，hook 通过 HTTP 进入，不一定直接显示为 hook 事件。不能因为 debug console 只有 heartbeat，就断言 hook 的具体失败位置。

### 4.3 直接恢复参考 commit

用户要求“参考完整可用版本如何完成关键操作”，错误地理解成了直接恢复 `b7c3e8b`。这会回退后来新增的发送注入、重连和 Center hook-attributed 路由，无法解释真正差异。

正确方法应是：

1. 查看该提交本身相对父提交改了什么；
2. 查看该提交 tree 与当前版本的功能差异；
3. 对照当时的外部运行状态（安装目录、Codex 配置、信任 hash、日志）；
4. 只移植缺失的关键行为。

### 4.4 反复 remove/add 插件

在没有理解 hook 信任机制前执行 `codex plugin remove/add`，会重建 cache 和 hook 注册，使信任问题更复杂。插件重装不是通用修复手段。

以后执行 remove/add 前必须先记录：

- 当前安装版本和 cache 路径；
- `hooks/list` 的 key、currentHash、trustStatus；
- `~/.codex/config.toml` 中对应的 `hooks.state`；
- MCP 和 hook 是否分别正常。

### 4.5 把 manifest/schema 当成唯一根因

当前 Codex 插件 manifest 应使用 hooks 文件引用，例如：

```json
{
  "hooks": "./hooks.json"
}
```

将旧内嵌对象改成文件引用是正确的兼容性修复，但仅完成加载，不会自动建立信任。0.1.6 已被 Codex 正确发现，仍因 `trustStatus=untrusted` 不执行。必须继续检查运行策略，不能把“已加载”误认为“已获准执行”。

### 4.6 用手动 `--hook` 成功替代自动触发验证

手动运行 bundle 的 `--hook` 能证明：

- bundle 可执行；
- Center hook endpoint 可达；
- session 能入表；
- name 和轮询链路可工作。

但它不能证明 Codex 会自动调用 hook。最终验证必须由用户在 ChatGPT 中发送一条新消息，并同时观察真实 session ID、hook 日志和 Center 状态。

### 4.7 没有先区分正常清理和新消息未上报

用户曾有约一小时没有操作。旧 session 因 EYE 断线或终态超过 grace 被清理，可能是正常行为，不能仅凭空表判断故障。

正确判断条件是：用户发送一条新消息后，新 session 是否立即进入表。没有新的真实操作，就不能验证 hook 是否失效。

## 5. 正确排查顺序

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

## 6. 安装器必须承担的责任

用户不应在每次升级后手工寻找并信任 7 个 hooks。正式安装/升级流程至少应：

1. 安装新插件版本；
2. 通过 Codex app-server `hooks/list` 获取本插件每个 hook 的 key 和 currentHash；
3. 明确告知用户这些 hooks 会执行什么命令；
4. 在用户授权安装 OpenBoss 后，将对应 hash 写入 `~/.codex/config.toml` 的 `hooks.state`；
5. 保留其他插件和用户 hooks 的状态，不覆盖整个配置；
6. 升级版本或命令路径变化后重新计算并迁移信任；
7. 安装完成后再次调用 `hooks/list`，所有 OpenBoss hooks 必须是 `trusted`；
8. 用真实 ChatGPT 消息做端到端验证，不能只检查 MCP heartbeat。

如果安全策略不允许安装器自动写入信任，安装器必须提供清晰的审核界面或终端 TUI 操作指引，并把“hook 未信任”显示为安装未完成，而不是提示插件安装成功。

## 7. 发布和版本规则

- 修改插件 manifest、hook 命令、bundle 路径或版本号都会影响 hook hash。
- 不能覆盖同一版本 cache 后假设 Codex 会自动接受新内容。
- 每个行为变化都应提升 patch 版本并生成新 cache 路径。
- 发布检查必须包含 `hooks/list` 的 trustStatus，而不仅是 build/test/typecheck。
- `bun test`、typecheck 和手动 `--hook` 均不能覆盖宿主信任策略的端到端测试。

## 8. 本次修复后的有效状态

- ChatGPT EYE：v0.1.6；
- 插件 manifest：hooks 使用文件引用；
- 7 个 OpenBoss hooks：全部 `trusted`；
- MCP heartbeat：正常；
- 自动 hook：正常；
- session 自动进入 Center：正常；
- name 获取：正常；
- `oc.session.get`：`ok`；
- 发送测试消息：成功。

## 9. 最重要的经验

1. 在线不等于可用，必须按通道分别验证。
2. 参考可用 commit 时，要比较代码、配置、安装状态和宿主策略，不能只看 Git diff。
3. 遇到宿主扩展问题，优先读取宿主自己的状态 API和日志，不要靠路径与版本猜测。
4. 安装成功不等于 hook 获得执行权限。
5. 最终结论必须由真实用户操作形成的端到端证据证明。
