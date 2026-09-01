# 四个 Agent 的 Session 与消息事件获取方式

本文按 Agent 分别说明：EYE 的常驻形态、如何拿到 session info、如何感知用户/Agent 动作（上行）、以及 Center 如何向它们推送消息/任务（下行）。末尾附对照表与记忆口诀。

---

## opencode（宿主内常驻插件，双向走事件总线 + WebSocket）

**常驻形态**：插件加载进 opencode 进程内，随 opencode 生死。一条 WebSocket 常连 Center，上行事件与下行命令都走它。

**上行（感知动作）**——插件挂到 opencode 的事件总线，事件发生即触发：

```
用户/Agent 产生动作（发消息 / 调工具 / 会话建删 / 空闲）
  → opencode 事件总线触发（message.updated / message.part.updated / session.created / session.idle / session.deleted …）
  → EYE 的 eventHook 被调用
  → 分类：用户消息(user) / 工具调用完成(tool) / 输出(active) / 空闲(idle) / 删除(deleted)
  → sessionID 事件自带；需要时经 client.getSession 补会话名与模型
  → 组装标准帧 → WebSocket 发给 Center
```

**下行（Center 推任务）**：

```
Center 选中配对/归因的 EYE → WebSocket 发 send.message / abort 帧
  → EYE 调宿主适配器把内容注入会话（等价一次用户输入）
  → 提醒类消息先布"回声标记"（避免注入内容被当成真实用户输入上报）
  → 回 ack 帧给 Center
```

---

## openclaw（宿主内常驻插件，同 opencode 一类）

**常驻形态**：插件加载进 openclaw 网关进程，随网关生死；WebSocket 常连 Center。

**上行**：

```
用户/Agent 产生动作
  → api.on 触发（message_received / message_sent / subagent_spawned / session_start / agent_end）
  → handleEvent 分类（收到=user，发出=active，结束=stop/idle）
  → 从事件上下文取 sessionKey / sessionId / 工作区
  → 组装标准帧 → WebSocket 发给 Center
```

**下行**：与 opencode 相同——WebSocket 收 send.message / abort → 宿主适配器注入会话 → ack。

---

## chatgpt（进程外"两件套"：一次性 hook 进程 + 常驻 MCP server）

**常驻形态**：特殊，分两件套——
- **事件上报**：不常驻。Codex 的每个生命周期 hook 都会 spawn 一个一次性进程（`openboss-EYE.js --hook`），读完事件、上报完就退出；
- **工具与下行**：一个常驻 MCP server（`--mcp`），持有到 Center 的 WebSocket，提供 boss 工具族并接收下行。

**上行（感知动作）**——我们把 hook 配置装进 Codex（SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / SessionEnd / Stop 等 7 个）：

```
用户/Agent 产生动作
  → Codex 触发对应生命周期 hook
  → spawn 一次性进程 openboss-EYE.js --hook
  → stdin 读 hook JSON（session id、cwd、工具名等）
  → 分类 + 读 Codex 本地会话索引补信息
  → HTTP POST 上报 Center（hook 归因模式）→ 进程退出
```

**下行（Center 推任务）**——走常驻 MCP server 的 WebSocket：

```
Center → MCP server 收 send.message
  → 注入通道：codex queue --thread <会话id> --message <文本>
    （ChatGPT 桌面内置 codex 二进制，与桌面 UI 同一个本地 daemon，Agent 像读普通用户输入一样读到它）
  → 注入失败且是提醒类 → 降级为 macOS 系统通知（不伪造送达）
  → abort 同理经适配器中止会话
```

---

## workbuddy（进程外常驻 MCP 子进程，轮询发现 + 事件流拉取）

**常驻形态**：serve 的 MCP 子进程，随 WorkBuddy 启动而拉起、随 serve 死亡；WebSocket 常连 Center。

**上行（感知动作）**——WorkBuddy 不推任何东西，EYE 自己"找 + 听"：

```
WorkBuddy 启动 → serve 启动 → serve 拉起 EYE（MCP 子进程）
  → EYE 每 3 秒扫磁盘会话记录，问"最新活跃会话是谁"
  → 拿到会话 ID → 去 serve 接该会话的事件流
  → 流先倒尾部历史（已上报事件身份表去重，吞掉重放）→ 再实时推增量
  → 逐条分类：message.user=用户输入 / message.assistant=输出 / tool.completed=工具 / run.completed=空闲
  → 需要 title/model 时调 serve 的 getSession 补齐
  → 组装标准帧 → WebSocket 发给 Center
```

**下行**：与 opencode 相同——WebSocket 收 send.message / abort → 适配器把内容注入对应 run（POST serve 的 Gateway 接口）→ ack。

---

## 共同终点与对照表

上行最终都变成标准帧（event.active / event.idle / event.stop / event.abort …）进 Center 活动表；下行都从 Center 出发，经配对/归因路由找到"服务于该会话的 EYE"，再由 EYE 调宿主通道注入：

| | opencode | openclaw | chatgpt | workbuddy |
|---|---|---|---|---|
| EYE 常驻形态 | 宿主进程内常驻 | 宿主进程内常驻 | 一次性 hook 进程 + 常驻 MCP server | serve 的常驻 MCP 子进程 |
| session info 来源 | 事件自带 + getSession 补 | 事件上下文自带 | hook JSON + 本地会话索引 | 轮询发现 run id + getSession 补 |
| 上行感知 | 事件总线推 | 事件总线推 | 生命周期 hook 推（一次性进程） | 轮询发现 + 事件流拉 |
| 上行通道 | WebSocket | WebSocket | HTTP POST | WebSocket |
| 下行入口 | WebSocket 帧 | WebSocket 帧 | 常驻 MCP server 的 WebSocket | WebSocket 帧 |
| 下行注入通道 | 宿主 SDK 注入会话 | 宿主 API 注入会话 | codex queue 子命令（失败降级系统通知） | serve Gateway 接口注入 run |
| 生命周期 | 随 opencode | 随 openclaw 网关 | hook 用完即走 / MCP 随桌面 | 随 WorkBuddy serve |

记忆口诀：**openclaw/opencode 住在家里听广播、收家书；chatgpt 一个收快递一个守电话；workbuddy 自己贴上去听、隔着门递话**。
