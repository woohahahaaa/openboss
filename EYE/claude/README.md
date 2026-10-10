# OpenBoss EYE for Claude Code

EYE 插件体系的 Claude Code 宿主适配包（`EYE/claude/`）。把正在运行的
Claude Code 会话接入 OpenBoss Center 看门狗，通过共享的 `manager` 与
Center 通信（`ws://127.0.0.1:<port>/eye`，port 来自 `~/.openboss/port`，
可被 `OPENBOSS_PORT` 覆盖，默认 `18799`）。

与 OpenCode（在宿主进程内加载 JS 插件）不同，Claude Code **没有进程内
插件加载器**（EYE/_Design Doc/Architecture.md §8）：JavaScript 以**外部 Node 进程**形态
运行——一个长期存活的 **MCP stdio server** 进程加若干**短生命周期 hook
进程**，再配合 **Skill / Command / 资源打包**。本包即按该形态交付（与
EYE/chatgpt 同构）。

## 交付物

```
EYE/claude/
├── package.json / tsconfig.json
├── src/                     # 宿主实现（固定 sub-function、adapter、MCP、translator）
├── scripts/                 # sync-source / build-manifest / emit-plugin-files
├── payload/                 # claude-plugin 静态模板（构建时拷贝进 plugin/）
├── plugin/                  # 构建产物：宿主实际加载的 claude-plugin 负载
├── manifest.json            # Center 安装器 manifest（由 manifest 源组合生成）
└── README.md
```

构建产物 `plugin/` 是**真实 Claude Code 插件目录**（官方格式，
https://code.claude.com/docs/en/plugins ）：

| 路径 | 作用 |
| --- | --- |
| `.claude-plugin/plugin.json` | 插件元数据（默认位置自动加载其余组件；version 来自 `EYE_VERSION`，build 生成） |
| `.mcp.json` | `openboss-eye` MCP server：`node ${CLAUDE_PLUGIN_ROOT}/scripts/openboss-EYE.js --mcp`（STDIO，外部 Node 进程） |
| `hooks/hooks.json` | 生命周期 hook：`SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `PostToolUseFailure` / `SubagentStop` / `Stop` / `StopFailure` / `SessionEnd` → `node ${CLAUDE_PLUGIN_ROOT}/scripts/openboss-EYE.js --hook`（exec 形式） |
| `skills/boss/SKILL.md` | Claude skill：教模型把 `/boss <N>`、`boss <N>`、`boss_stop` 调用成 `boss` MCP 工具 |
| `commands/boss.md` | `/openboss-eye:boss` 命令：把参数转成一次 `boss` MCP 工具调用 |
| `scripts/openboss-EYE.js` | 打包后的 EYE 入口（含 `--mcp` / `--hook` / `--smoke` 三个模式） |
| `marketplace.json` | 本地 marketplace 描述（安装到 `<marketplace>/.claude-plugin/marketplace.json`） |

## 运行时形态

```
Claude Code
  ├─ .mcp.json ──spawn──▶ node scripts/openboss-EYE.js --mcp   （长期进程）
  │                          ├─ EyeManager ──WebSocket──▶ OpenBoss Center
  │                          ├─ MCP tools: boss
  │                          └─ 路由 Center 命令 → 7 个固定 sub-function
  └─ hooks/hooks.json ──spawn──▶ node scripts/openboss-EYE.js --hook （每次事件）
                                    │  events.ts（translator）翻译 → POST
                                    └─▶ Center /api/eye/hook?agent=claude
```

- **活动上报**：Claude Code 没有可观察的 SSE 流，会话活动来自宿主自身的
  lifecycle hooks；每次 hook 触发一个短暂的 `--hook` 进程，经 `events.ts`
  （translator）把原始 hook JSON 翻译成 Center 的 hook 端点负载后
  POST 上报（Center 由此构建 activity sheet，见
  `center/internal/app/app.go` 的 `/api/eye/hook`）。
- **Center → 会话命令**：由共享 `manager` 路由到 7 个固定 sub-function。
  MCP 是唯一长期存活进程，所以它持有 manager 的 WebSocket。
- **boss**：会话内 `/boss N`、`boss_stop` 由 hook 进程直接走 Center HTTP
  （无权限弹窗）；模型自主使用时调用 `boss` MCP 工具（经 manager 发送
  `tool.boss` 帧并先发 `event.active{tool:true}` 锚定会话节点）。
- **提醒**：`send.reminder` 把文本投递为 **macOS 通知**（Claude Code 没有
  可注入会话的控制面）。通知发生在会话之外，不会产生 hook 回显。
- **转录可读**：Claude Code 把会话写成明文 JSONL
  （`~/.claude/projects/<slug>/<session_id>.jsonl`），所以
  `get.user_message` / `get.agent_message` 是**真读转录**的实现。

## 能力矩阵（诚实约束：没有真实后端的一律 `unsupported`）

| 能力 | 文件 | 本宿主行为 |
| --- | --- | --- |
| `get.session_info` | get-session-info.ts | ✅ 会话列表/单会话：扫 `~/.claude/projects/*/*.jsonl`（id + summary/标题）；`status` 视图 → `unsupported`（无状态 API） |
| `get.user_message` | get-user-message.ts | ✅ 读会话转录 JSONL 的最后/指定一条用户消息 |
| `get.agent_message` | get-agent-message.ts | ✅ 读会话转录 JSONL 的最后/指定一条助手消息 |
| `get.session_message` | get-session-message.ts | ❌ `unsupported`（生命周期事件由独立的 hook 进程上报，MCP 进程内无截获归档） |
| `send.message` | send-message.ts | ⚠️ 无注入控制面：reminder 降级为 macOS 通知；其余类型返回真实失败原因 |
| `set.agent_md` / `check.agent_md` | set/check-agent-md.ts | ✅ 写/校验 `~/.claude/CLAUDE.md` 的 `[openboss]` 指纹块 |

未支持的能力返回带具体原因的稳定 `unsupported`，绝不伪造成功
（Architecture.md §5）。

## 构建与验证

```bash
cd EYE/claude
bun install
bun run check       # plugincheck：sub-function 同名 / 共享模块逐字节一致 / manifest 组合一致
bun run typecheck   # tsc --noEmit
bun run test        # sub-function + manager + translator + adapter + manifest 测试
bun run build       # check → sync → emit 负载 → bundle → manifest → check --strict-missing-manifest
```

## 安装与加载（Center 安装器）

```bash
cd <repo-root>
OPENBOSS_EYE_DIR=EYE go run ./center/cmd/install-eye --agent claude
```

`manifest.json` 的 `operations` 会（全部为本地文件操作，**不需要
`claude` CLI、不需要联网**）：

1. 把完整 `plugin/` 负载拷贝到 `~/.claude/openboss-marketplace/openboss-eye/`；
2. 把 marketplace 描述写到
   `~/.claude/openboss-marketplace/.claude-plugin/marketplace.json`；
3. 在 `~/.claude/settings.json` 写入
   `extraKnownMarketplaces.openboss-local`（`directory` 源，原地读取）和
   `enabledPlugins["openboss-eye@openboss-local"] = true`（用户级，所有项目生效）；
4. 用 Center 当前配置刷新 `~/.claude/CLAUDE.md` 顶部的 `[openboss]` 指纹块。

Claude Code 在会话启动时从 `settings.json` 发现 workspace 并后台加载；
安装后**新开一个会话**（或运行中的会话执行 `/reload-plugins`）即可生效。
检测规则 `detect` 用 `EYE_VERSION` 正则从
`~/.claude/openboss-marketplace/openboss-eye/scripts/openboss-EYE.js` 读版本。

### 手动安装

```bash
# 构建出负载后
mkdir -p ~/.claude/openboss-marketplace
cp -R plugin/. ~/.claude/openboss-marketplace/openboss-eye/
mkdir -p ~/.claude/openboss-marketplace/.claude-plugin
cp plugin/marketplace.json ~/.claude/openboss-marketplace/.claude-plugin/marketplace.json
# 然后在 ~/.claude/settings.json 中声明 marketplace 并启用插件（见上）
```

### 前置条件

- **OpenBoss Center 正在运行**（`~/.openboss/port` 存在或 `OPENBOSS_PORT`
  已设置）。
- **Node ≥ 22.7**（依赖全局 `WebSocket` 与 .js ESM 语法检测；构建产物为
  ESM bundle）。系统 `node` 不够新时，把 `.mcp.json` / `hooks/hooks.json`
  里的 `node` 换成更新的绝对路径。
- macOS（提醒投递走 `osascript`）。

## 调试

- `OPENBOSS_EYE_DEBUG=1` 使 manager 发送净化后的 `debug.info` 帧。
- `node plugin/scripts/openboss-EYE.js --smoke`：连一次 Center、注册后 2 秒退出，
  验证负载可执行、端口发现与身份注册正常。
- `echo '{"hook_event_name":"Stop","session_id":"s1"}' | node plugin/scripts/openboss-EYE.js --hook`
  验证 hook 翻译与上报。

## 版本

- 0.2.0 — 首版。MCP server 暴露 `boss` 工具；9 个 lifecycle hook 上报
  活动；会话列表/消息读取基于明文转录；AGENTS.md 指纹块对应
  `~/.claude/CLAUDE.md`；提醒投递为 macOS 通知；无注入控制面
  （`send.message` 非 reminder 稳定报错）。
- Claude Code：通过 claude-plugin 负载加载（`.mcp.json` STDIO MCP +
  `hooks/hooks.json` + skill + command）。
