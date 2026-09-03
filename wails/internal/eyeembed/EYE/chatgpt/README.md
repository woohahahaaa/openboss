# OpenBoss EYE for ChatGPT / Codex

EYE 插件体系的 ChatGPT/Codex 宿主适配包（`EYE/chatgpt/`）。把正在运行的
ChatGPT 桌面（Codex 宿主）会话接入 OpenBoss Center 看门狗，通过共享的
`manager` 与 Center 通信（`ws://127.0.0.1:<port>/eye`，port 来自
`~/.openboss/port`，可被 `OPENBOSS_PORT` 覆盖，默认 `18799`）。

与 OpenCode（在宿主进程内加载 JS 插件）不同，ChatGPT/Codex **没有进程内
插件加载器**（EYE/_Design Doc/Architecture.md §8）：JavaScript 以**外部 Node 进程**形态
运行——一个长期存活的 **MCP stdio server** 进程加若干**短生命周期 hook
进程**，再配合 **Skills / Commands / 资源打包**。本包即按该形态交付。

## 交付物

```
EYE/chatgpt/
├── package.json / tsconfig.json
├── src/                     # 宿主实现（6 个固定 sub-function、adapter、MCP、translator）
├── scripts/                 # sync-source / build-manifest / emit-plugin-files
├── payload/                 # codex-plugin 静态模板（构建时拷贝进 plugin/）
├── plugin/                  # 构建产物：宿主实际加载的 codex-plugin 负载
├── manifest.json            # Center 安装器 manifest（由 manifest 源组合生成）
└── README.md
```

构建产物 `plugin/` 是**真实 Codex 插件目录**（官方格式，
https://developers.openai.com/codex/plugins/build ）：

| 路径 | 作用 |
| --- | --- |
| `.codex-plugin/plugin.json` | 插件元数据：`skills` / `mcpServers` / `hooks` 指向（version 来自 `EYE_VERSION`，build 生成） |
| `.mcp.json` | `openboss-eye` MCP server：`node ./scripts/openboss-EYE.js --mcp`（STDIO，外部 Node 进程） |
| `hooks.json` | 生命周期 hook：`SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `PostToolUseFailure` / `SubagentStop` / `Stop` / `StopFailure` / `SessionEnd` → `node "${PLUGIN_ROOT}/scripts/openboss-EYE.js" --hook` |
| `resources/skills/boss/SKILL.md` | Codex skill：教模型把 `/boss <N>`、`boss <N>`、`boss_stop` 调用成 MCP 工具 |
| `commands/boss/` | `command.json` + `run` CLI：`boss <minutes|stop>` 直接经 Center HTTP 设置静默阈值（无需权限弹窗） |
| `scripts/openboss-EYE.js` | 打包后的 EYE 入口（含 `--mcp` / `--hook` / `--command` / `--smoke` 四个模式） |
| `marketplace.json` | 本地 marketplace 条目，让 ChatGPT 桌面在 Plugins 目录里看到 openboss-eye |

## 运行时形态

```
ChatGPT 桌面 (Codex 宿主)
  ├─ .mcp.json ──spawn──▶ node scripts/openboss-EYE.js --mcp   （长期进程）
  │                          ├─ EyeManager ──WebSocket──▶ OpenBoss Center
  │                          ├─ MCP tools: boss / boss_stop
  │                          └─ 路由 Center 命令 → 6 个固定 sub-function
  └─ hooks/hooks.json ──spawn──▶ node scripts/openboss-EYE.js --hook （每次事件）
                                    │  events.ts（translator）翻译 → POST
                                    └─▶ Center /api/eye/hook?agent=chatgpt
```

- **活动上报**：Codex 没有可观察的 SSE 流，会话活动来自宿主自身的
  lifecycle hooks；每次 hook 触发一个短暂的 `--hook` 进程，经 `events.ts`
  （translator）把原始 hook JSON 翻译成 Center 的 hook 端点负载后
  POST 上报（Center 由此构建 activity sheet，见
  `center/internal/app/app.go` 的 `/api/eye/hook`）。
- **Center → 会话命令**：由共享 `manager` 路由到 6 个固定 sub-function。
  MCP 是唯一长期存活进程，所以它持有 manager 的 WebSocket。
- **boss / boss_stop**：MCP 工具，经 manager 发送 `tool.boss` /
  `tool.boss_stop` 帧（`boss` 同时先发 `event.active{tool:true}` 锚定
  会话节点）。
- **提醒**：`send.reminder` 把文本投递为 **macOS 通知**（宿主机唯一真实
  通道）。通知发生在会话之外，不会产生任何 hook 回显，因此本宿主无需
  opencode 那种 reminderTracker 回显抑制。

## 能力矩阵（诚实约束：没有真实后端的一律 `unsupported`）

| 能力 | 文件 | 本宿主行为 |
| --- | --- | --- |
| `get.session_info` | get-session-info.ts | ✅ 单会话/会话列表：读 `~/.codex/session_index.jsonl`（Codex 自带会话索引，id + 标题）；`status` 视图 → `unsupported`（无状态 API） |
| `get.user_message` | get-user-message.ts | ❌ `unsupported`（消息正文在应用私有存储，无读取 API，不伪造） |
| `get.agent_message` | get-agent-message.ts | ❌ `unsupported`（同上） |
| `send.prompt` | send-prompt.ts | ❌ `unsupported`（无控制面 API 可注入会话消息） |
| `send.reminder` | send-reminder.ts | ✅ macOS 通知投递（`accepted` = 通知已发出；冷却/计数由 manager 负责） |
| `send.abort` | send-abort.ts | ❌ `unsupported`（无控制面 API 可中止会话） |

未支持的能力返回带具体原因的稳定 `unsupported`，绝不伪造成功
（Architecture.md §5）。

## 构建与验证

```bash
cd EYE/chatgpt
bun install
bun run check       # plugincheck：sub-function 同名 / 共享模块逐字节一致 / manifest 组合一致
bun run typecheck   # tsc --noEmit
bun run test        # sub-function + manager + translator + adapter + manifest 测试
bun run build       # check → sync → emit 负载 → bundle → manifest → check --strict-missing-manifest
```

## 在真实 Codex/ChatGPT 中的安装与加载

### 方式一：OpenBoss Center 安装器（推荐）

Center 支持从 `EYE/<agent>/manifest.json` 安装（EYE 根优先）：

```bash
cd <repo-root>
OPENBOSS_EYE_DIR=EYE go run ./center/cmd/install-eye --agent chatgpt
```

`manifest.json` 的 `operations` 会：
1. 把完整 `plugin/` 负载拷贝到 `$HOME/plugins/openboss-eye/`。这是当前
   Codex 本地 marketplace 实际读取的源目录；不要只覆盖
   `~/.codex/plugins/cache/`。
2. 刷新 `~/.agents/plugins/marketplace.json` 的本地 marketplace 条目。
3. 调用 Codex 官方 `plugin remove/add openboss-eye@openboss-local`，以当前
   payload 重建 Codex cache。
4. **单独审核并授权 hooks**：Center UI 会调用 Codex `hooks/list` 展示实际
   命令、当前 hash、信任状态和宿主 warning。只有用户明确同意后，才把本次
   `currentHash` 写入 `~/.codex/config.toml` 的 `hooks.state`。文件复制成功
   不等于自动 session 上报已启用。
5. 完整退出 ChatGPT（Command+Q）并重新打开，再发送一条普通消息验证。

检测规则 `detect` 用 `EYE_VERSION` 正则从
`$HOME/plugins/openboss-eye/scripts/openboss-EYE.js` 读版本。

### 方式二：手动安装

```bash
# 构建出负载后
mkdir -p ~/plugins/openboss-eye ~/.agents/plugins
cp -R plugin/. ~/plugins/openboss-eye/
cp plugin/marketplace.json ~/.agents/plugins/marketplace.json
codex plugin remove openboss-eye@openboss-local
codex plugin add openboss-eye@openboss-local
```

之后必须**单独审核 hooks**。在目标机器的 Center UI 中打开 ChatGPT 的安装
流程，确认每条实际命令均为 OpenBoss 的
`node .../openboss-EYE.js --hook`，再点击“我已审核，同意执行并授权”。
Center 会用目标机器 Codex 返回的 `currentHash` 更新
`~/.codex/config.toml`，随后复查 `trustStatus=trusted`。不要自行从旧版本复制
hash，也不要把 `trusted_hash` 写入插件的 `hooks.json`。

如果使用无 UI 的 CLI，`boss-install-eye --agent chatgpt` 会安装文件、刷新
Codex cache 并打印实际 hook 命令，但不会静默授信。仅在已经审核输出命令后，
才使用显式授权参数：

```bash
boss-install-eye --agent chatgpt --authorize-chatgpt-hooks
```

最后完整退出并重开 ChatGPT，发送一条普通消息。确认 Codex 出现
`hook/started` / `hook/completed`，且 Center 收到该真实 session。

### 加载过程（Codex 实际读取什么）

1. ChatGPT 桌面在 Plugins 目录发现 marketplace 中的 `openboss-eye`；
2. 从 `.codex-plugin/plugin.json` 读取元数据，按其指向发现
   `resources/skills/`（skill）、`hooks.json`（hook 命令收到
   `PLUGIN_ROOT` 环境变量）与 `.mcp.json`（MCP server）。发现不表示可执行：
   非托管 command hook 必须处于 `trusted` 状态；
3. 会话启用/进行时，Codex 为每个 hook 事件 spawn 一个短暂的
   `--hook` 进程（stdin 传 hook JSON，5s 超时）；MCP server 在首个用到
   boss/boss_stop 工具的会话中被 spawn 为 STDIO 子进程；
4. `openboss-eye` MCP 子进程拥有与 Center 的 WebSocket，负责注册、心跳、
   接收 Center 命令与投递提醒。

### 前置条件

- **OpenBoss Center 正在运行**（`~/.openboss/port` 存在或 `OPENBOSS_PORT`
  已设置）。
- **Node ≥ 22.7**（依赖全局 `WebSocket` 与 .js ESM 语法检测；构建产物为
  ESM bundle）。系统 `node` 不够新时，把 `.mcp.json` / `hooks.json` 里的
  `node` 换成 ChatGPT 自带的
  `/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node`。
- macOS（提醒投递走 `osascript`）。

## 调试

- `OPENBOSS_EYE_DEBUG=1` 使 manager 发送净化后的 `debug.info` 帧（Debug.md
  §4/§8）。
- `node scripts/openboss-EYE.js --smoke`：连一次 Center、注册后 2 秒退出，
  验证负载可执行、端口发现与身份注册正常。
- `node scripts/openboss-EYE.js --hook`：读一条 stdin 上的 hook JSON 上报后
  退出（可用 `echo '{"hook_event_name":"Stop","session_id":"s1"}' | node ... --hook` 验证）。

## 版本

- 0.1.0 — 首版。MCP server 暴露 `boss`/`boss_stop`；lifecycle hooks 上报
  活动；`get.session_info` 读会话索引；提醒投递为 macOS 通知；无控制面能力
  （消息读取/注入/中止）稳定返回 `unsupported`。
- ChatGPT 桌面：Codex 宿主，通过 codex-plugin 负载加载（`.mcp.json` STDIO
  MCP + `hooks/hooks.json` + skill + command）。
