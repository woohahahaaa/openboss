# 2026-09-05 WorkBuddy boss 工具从"识别不到"到"正常生效"的完整修复经验

> **最终结论**：WorkBuddy 的 `boss` 工具要能被模型调用并正确作用于 Center 的真实会话，需要解决两个互相独立的失效点：
> 1. **工具可见性** —— 模型看不到 `boss` 工具（靠用户级 MCP 配置 `~/.workbuddy/mcp.json` 修复，不依赖插件的 `.mcp.json`）；
> 2. **会话指向** —— 工具能调用但事件全部落在幽灵会话 `workbuddy-session` 上（靠 EYE `discoverSessionID()` 的 workspace→transcript 反查兜底修复）。

## 一、症状（三个阶段）

用户/模型的视角变化：

| 阶段 | 症状 |
|---|---|
| 1. 识别不到 | WorkBuddy 模型回复"本地没有 /boss 这个命令或 skill"；调用 `boss` 工具得到"没有这个工具"；所以直接输入 `/boss 30` 没有任何 OpenBoss 行为 |
| 2. 能识别但无效 | 模型能调用 `boss` 工具并返回"已设置"，但 Center 会话详情里静默阈值**不变**（还是默认 5 分钟） |
| 3. 正常运行 | 工具调用后 Center 真实会话的静默阈值正确更新为目标值 |

Center 侧对应的 debug 事件特征：

- 阶段 1：`user_command` 一直为 0，`boss_progress`/`boss_quiet` 为 0，只有零星 `boss_stop`（且 sessionID 是合成的 `workbuddy-se...`）。
- 阶段 2：`boss_quiet` 事件**到了 Center**，但 `sessionID` 是 `workbuddy-session`（合成占位符），覆盖写到了幽灵会话上，真实会话无变化。
- 阶段 3：`boss_quiet` 事件的 `sessionID` 是真实会话 id，Center 正常更新。

## 二、为什么"识别不到"（阶段 1 根因）

WorkBuddy 的 `boss` 工具是通过一个 **MCP stdio server**（EYE bundle `openboss-EYE.js --mcp`）暴露给模型的。工具进不了模型工具列表，有两条互不相关的断点，需要**分开排查**：

### 2.1 插件自带 `.mcp.json` 的静默失效

插件包按 manifest（`EYE/workbuddy/manifest.json`，对照 commit 5e406f2 / 08be54c）正确安装了五件套：

- 插件目录 → `~/.workbuddy/plugins/marketplaces/openboss-local/plugins/openboss-EYE`
- marketplace 注册 → `known_marketplaces.json`
- 启用 → `settings.json` 的 `enabledPlugins."openboss-EYE@openboss-local": true`
- tool-guide → `bin/tool-guide.md`
- agentmd → `~/.workbuddy/AGENTS.md`

但**模型仍然看不到工具**。排查发现：

- 插件的 `.mcp.json` server 实际上**被共享网关/预热池进程拉起**（`ps` 里能看到 `openboss-EYE.js --mcp` 子进程，父进程是 `codebuddy --serve --port 0` 或 `codebuddy --prewarm`）；
- 但**会话级 MCP 解析不把它注入模型工具列表**。会话的 sidecar spawn 参数里 `enabledPlugins` 明确包含 `openboss-EYE@openboss-local`，`--allowedTools` 却只有 7 项，没有 `boss`；
- `installed_plugins.json` 里 34 条插件记录**唯独没有 `openboss-EYE@openboss-local`** —— 说明目录型 marketplace 的插件没有被 WorkBuddy 的"已安装"清单承认，会话级工具注入因此跳过它。

**排查手段备忘**：
```text
1. 独立 spawn bundle，走 stdio JSON-RPC 探测服务端健康度：
   printf '{initialize}{tools/list}' | node .../openboss-EYE.js --mcp
   → 确认服务端本身能正常返回 boss 工具（排除 bundle 损坏）。
2. 进程树：ps 看 openboss-EYE.js --mcp 的父进程 → 判断是网关/prewarm 拉起的还是会话拉起的。
3. daemon.log 的会话 spawn details：--settings 里的 enabledPlugins、--allowedTools、以及 launch-spec resolved 的 mcpCount。
4. ~/.workbuddy/plugins/installed_plugins.json 是否有安装记录。
```

### 2.2 指令层：AGENTS.md 没进 system prompt

`~/.workbuddy/AGENTS.md` 里的 `[openboss]` 块**存在**，但从会话的 system prompt 文件（`/var/folders/.../workbuddy-prompts/<sessionId>.prompt.txt`）看，**没有** [openboss] 块——那两处 "boss" 只是用户记忆文本里提到 OpenBoss。

原因：WorkBuddy 每个会话用全新的 workspace 目录（`~/WorkBuddy/<时间戳>`），其 AGENTS.md 读取机制是**工作区/memory 型**（CLI 里的 `ConditionalRulesService` / `collectMemoryFiles`），全局 `~/.workbuddy/AGENTS.md` 不会被读进会话 prompt。

所以即使工具可见，模型也**不知道 `/boss` 是什么意思**、不会主动调用 `boss` 工具。这是"模型不知道 /boss 是什么"的根因。

### 2.3 事件层：/boss 文本直达识别（问题 1，遗留）

WorkBuddy 有两类事件通路：

- **hooks 通路**（`UserPromptSubmit` 等 → `user_text_input`/`agent_tool_call`）：不会产生 `user_command`，也不解析 `/boss` 前缀；
- **ACP 流通路**（`acp.ts` → `events.ts`）：`classifyRunEvent` 有 `/boss <args>` → `user_command` 的逻辑（测试齐全），但运行时 ACP 订阅**连上即断**（EYE diag 显示每次订阅 events=0/9 后立刻关闭，3 秒重试），真实 `/boss 30` 文本没被送到分类器。

这是遗留问题（问题 1），本经验文档不展开修法，只记录状态。

## 三、如何让模型"识别到"（阶段 2 修复：用户级 MCP 配置）

绕过插件的 `.mcp.json`，改用 WorkBuddy 的 **USER 级 MCP 配置文件**。从 CLI 代码（`app.asar.unpacked/cli/dist/codebuddy.js` 里的 `PathUtils.resolveMcpFilePath` / McpScope）挖出的解析顺序：

```text
McpScope.USER 候选文件（按序取第一个存在）:
  1. $HOME/.mcp.json
  2. $HOME/mcp.json
  3. $HOME/.workbuddy/mcp.json   ← WorkBuddy app 下 CODEBUDDY_CONFIG_DIR=~/.workbuddy
```

因此在 `~/.workbuddy/mcp.json` 写入：

```json
{
  "mcpServers": {
    "openboss-EYE": {
      "command": "node",
      "args": [
        "/Users/Agent/.workbuddy/plugins/marketplaces/openboss-local/plugins/openboss-EYE/bin/openboss-EYE.js",
        "--mcp"
      ],
      "env": {
        "OPENBOSS_EYE_BIN": "/Users/Agent/.workbuddy/plugins/marketplaces/openboss-local/plugins/openboss-EYE/bin/openboss-EYE.js",
        "OPENBOSS_EYE_PLUGIN_ROOT": "/Users/Agent/.workbuddy/plugins/marketplaces/openboss-local/plugins/openboss-EYE"
      }
    }
  }
}
```

**要点**：
- 路径写**绝对路径**最稳（CLI 有 `expandEnvVariables` 模板展开，但只读 spawn 进程自身的 `process.env`，prewarm env 里没有需要的变量）。
- **WorkBuddy 重启 + 新开会话**后才生效（MCP 工具列表在会话启动时注入；旧会话仍用旧工具集，这是正常现象，不是 bug）。
- 反之这也解释了"以前同一个安装为什么好像成功过"：成功的是**消息推送链路**（GUI bridge / extensions-dev，不走 MCP），不是 boss 工具注册。

## 四、为什么"能识别但无效"（阶段 3 修复：会话指向）

工具可见后，模型调用 `boss({action:"quiet", minutes:2})` 并报告成功，但 Center 里真实会话没变化。Center debug 日志显示事件**已到达**：

```text
workbuddy | workbuddy-se... | 调用 boss 工具：静默阈值 30 分钟
```

`workbuddy-se...` 就是合成占位符 `workbuddy-session`。根因在 EYE 的 `discoverSessionID()`：

### 4.1 prewarm 池架构让 cmdline 反查失效

`discoverSessionID()` 原本的发现顺序：
1. env `OPENBOSS_EYE_SESSION_ID`
2. 父进程 cmdline 里的 `--session-id`（`ps -o command= -p ppid`）

但 WorkBuddy 用 **prewarm 池**：MCP 子进程的父进程是 `codebuddy --prewarm --prewarm-id ...`（或共享网关 `--serve --no-session-persistence --port 0`），**cmdline 里根本没有 `--session-id`** → 回退到 `workbuddy-session`。

排除过的路：
- MCP 配置 env 模板 `${CODEBUDDY_SESSION_ID}`：展开只读 spawn 进程 env，prewarm 的 env 里没有 session id（`ps eww` 实测）。
- MCP 子进程 env 里直接注入 session：prewarm spawn 时还不知道会话。

### 4.2 可行的反查链：workspace → transcript

WorkBuddy 给了每个会话一个**唯一 workspace 目录**，且 transcript 按 cwd 编码存放，文件名就是 session id：

```text
MCP 子进程
  → LSOF 父进程 cwd = ~/WorkBuddy/2026-09-05-00-18-07   （每会话唯一）
  → slug = 把路径分隔符换成 '-'  →  Users-Agent-WorkBuddy-2026-09-05-00-18-07
  → ~/.workbuddy/projects/<slug>/<sessionId>.jsonl       （文件名 = session id）
  → 取 mtime 最新的 .jsonl
```

注意同一 workspace 下可能有多个 transcript（多会话复用工作区），取 **mtime 最新**即当前活跃会话。实测命中测试会话 `78adda37-fbc1-...` 正确。

### 4.3 实现

`EYE/workbuddy/src/openboss-EYE.ts` 的 `discoverSessionID()` 增加第三级兜底 `discoverSessionIDFromParentWorkspace()`：

```ts
1. env OPENBOSS_EYE_SESSION_ID
2. 父进程 cmdline --session-id
3. 新增：lsof 父进程 cwd → 必须是 ~/WorkBuddy/ 下 → slug → projects 目录 → mtime 最新 .jsonl 文件名
4. 全失败才回退 "workbuddy-session"
```

验证步骤（文档内自检）：
- `tsc --noEmit` 无错误；`bun test` 152 全过；
- 部署：`bun build` 重建 bundle 覆盖到安装目录（用户级 mcp.json 是绝对路径，覆盖即生效）；**新会话**用新 bundle，旧会话仍跑旧代码。

## 五、可复用快查清单

遭遇"工具调用了但 Center 没反应 / 模型说没这个工具"时按序排查：

1. **模型说没工具**：
   - `ps` 看 `openboss-EYE.js --mcp` 是否存活、父进程是谁（网关/prewarm/会话 serve）。
   - 独立 stdio 探测 bundle（initialize + tools/list）确认服务端健康。
   - 检查 `~/.workbuddy/mcp.json`（USER 级）是否注册；没有就按 §三 写入并重启 WorkBuddy + 新会话。
2. **能调用但 Center 无效**：
   - `grep boss_quiet ~/.openboss/debug.log.jsonl` 看事件是否到达、`sessionID` 是不是 `workbuddy-session`。
   - 如果是合成 sid：确认 MCP 子进程父进程有无 `--session-id`；没有 → 走 workspace→transcript 反查（§4.3），重建部署。
3. **/boss 文本直达识别**（问题 1）：仍属遗留，见 §2.3。

## 六、遗留问题

- `/boss <args>` 文本直接识别（`user_command`）仍未打通：hooks 通路不解析斜杠，ACP 流订阅连上即断。候选修法：hook 通路在 Center/EYE 侧解析 prompt 前缀，或修 ACP 订阅。
- `[openboss]` 指令块（AGENTS.md）仍未注入会话 system prompt：WorkBuddy 会话用全新 workspace，全局 AGENTS.md 不被读取；需要找到 WorkBuddy 真正读取的全局记忆/指令路径。
- 阶段 2 期间写入幽灵会话 `workbuddy-session` 的静默阈值 override 属无害残留，不需要清理。