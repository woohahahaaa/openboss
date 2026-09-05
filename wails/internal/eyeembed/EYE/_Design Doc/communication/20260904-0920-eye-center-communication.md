# EYE ↔ Center 通信模型

本文件说明四个 EYE 插件（opencode / openclaw / chatgpt / workbuddy）怎么把信息传给 Center：用什么方式传、传什么格式、有哪些字段、字段有哪些取值。

## 一、怎么传（传输方式）

Center 只开一个端口（默认 18799，写在 `~/.openboss/port`），插件往这个端口传。方式有两种：

### 方式 1：WebSocket 长连接（四个插件都有，主链路）

- 地址固定为 `ws://127.0.0.1:{port}/eye`，连上后一直保持；
- 连接后先发 `register` 报到，之后用 `event.active` 等帧持续上报；
- 每 12 秒发一次 `heartbeat`；Center 若 30 秒收不到心跳就认为连接死掉；
- 只有 opencode 额外支持远程 Center（`OPENBOSS_CENTER_URL` 环境变量），其它三个不支持。

### 方式 2：HTTP 钩子 POST（只有 chatgpt、workbuddy 用，补充通道）

- 地址 `http://127.0.0.1:{port}/api/eye/hook?agent=<名字>`，发完就断；
- 原因：Codex / CodeBuddy 的钩子事件是"事件来了拉起一个短进程、执行完就退"，没有常驻进程能保持 WS 连接，所以只能一次一次 POST；
- opencode、openclaw 不需要，纯 WebSocket。

| 插件 | WS 主链路 | HTTP 钩子 |
|---|---|---|
| opencode | ✓ | 无 |
| openclaw | ✓ | 无 |
| chatgpt | ✓（报到 + 收 Center 命令） | ✓（活动/生命周期全靠它） |
| workbuddy | ✓（上报活动） | ✓（生命周期补充） |

### 两种方式的区别

| | POST | WS |
|---|---|---|
| 连接 | 一次性，发完就断 | 常驻长连接 |
| 方向 | 只能插件 → Center | 双向，Center 也能主动下发（提醒、终止、查询） |
| 心跳 | 不需要 | 需要（12 秒一次） |
| 开销 | 每次重新握手 | 建连后开销小 |

## 二、传什么（数据格式）

### 1. 每条消息的外壳（帧信封，四字段）

| 字段 | 必填 | 说明 |
|---|---|---|
| type | 必须 | 这条消息是什么（枚举值见下），路由用，不能为空 |
| id | 可选 | 请求和回应配对用：Center 下发命令带 id，插件回 ack 带回同一个 id |
| ts | 必须 | 事件发生的毫秒时间戳 |
| payload | 必须 | 真正的数据内容；可以是空对象 `{}`（如 heartbeat） |

### 2. type 字段的所有枚举值

**插件 → Center（25 种）**

| 分组 | 取值 |
|---|---|
| 连接 | `register`（报到）、`heartbeat`（心跳）、`unregister`（注销） |
| 会话事件 | `event.active`（有活动）、`event.stop`（停止）、`event.abort`（中止）、`event.idle`（空闲）、`event.deleted`（删除）、`event.command`（命令）、`event.session_info`（会话信息）、`event.system_notice`（系统提示）、`event.waiting_decision`（等待决策） |
| 工具 | `tool.boss`、`tool.boss_stop`、`tool.boss_progress` |
| 回应 Center | `oc.session`、`oc.status`、`oc.aborted`、`send.message.ack`、`abort.ack`、`tool.boss_stop.ack`、`agent.md.set.ack`、`agent.md.check.ack` |
| 杂项 | `error`（出错）、`debug.info`（诊断，可选） |

**Center → 插件（9 种）**

`welcome`（欢迎）、`send.message`（下发消息）、`abort`（中止）、`agent.md.set`、`agent.md.check`、`oc.session.get`、`oc.status.get`、`oc.session.list`、`oc.abort`

### 3. 核心消息的 payload 字段

**register（连接时第一个帧）**

| 字段 | 说明 |
|---|---|
| name | 恒为 `"EYE"`（版本门禁用） |
| agent | 插件名：`opencode` / `openclaw` / `chatgpt` / `workbuddy` |
| version | 各插件自己的版本号 |
| groupingMode | 分组模式，枚举值只有 `by_host`（按机器分组） |
| hostID / eyeID 等 | 机器标识、进程标识 |
| token | 从 `~/.openboss/center-token` 读的令牌 |
| abilities | 能力声明列表，各插件不同（6–11 项不等） |

**event.active（会话活跃，核心上报）**

| 字段 | 必填 | 说明 |
|---|---|---|
| sessionID | 必须 | 哪个会话 |
| parentID | 可选 | 父会话（子会话用） |
| ancestors | 可选 | 祖先链 |
| sessionName | 可选 | 会话标题 |
| directory | 可选 | 工作目录 |
| user | 可选 | 枚举 `true / 缺省`：`true` = 真实用户消息（会重置计时/提醒） |
| tool | 可选 | 枚举 `true / 缺省`：`true` = Agent 调用了工具 |
| toolName | 可选 | 工具名，配 tool=true 用 |
| model | 可选 | 模型名 |

**HTTP 钩子 body（chatgpt / workbuddy 统一）**

| 字段 | 说明 |
|---|---|
| hook_event_name | 钩子事件名，枚举：`UserPromptSubmit`（用户发消息）、`PreToolUse` / `PostToolUse` / `PostToolUseFailure`（调工具）、`SessionStart`（会话开始）、`Stop`（回复完）、`SubagentStop`（子代理完）、`StopFailure`（回复失败）、`SessionEnd`（会话结束） |
| session_id | 会话 ID |
| cwd | 工作目录 |
| model | 模型名 |
| transcript_path | 会话记录文件路径 |
| prompt / tool_name / tool_input / tool_response | 本次提示词 / 工具名 / 工具入参 / 工具结果 |
| source / reason | 来源与原因 |
| hostID / eyeID 等身份字段 | 可选，机器与进程标识 |

Center 收到钩子后的语义：`UserPromptSubmit`→当作用户消息；`PreToolUse` 等三个→当作工具调用；`SessionStart/Stop/SubagentStop`→登记会话存活；`StopFailure`→标记异常；`SessionEnd`→归档会话。

## 三、哪些统一、哪些有差异

| 维度 | 统一 | 有差异 |
|---|---|---|
| 传输端点 | 全部同一个端口 + `/eye` | chatgpt/workbuddy 多一条 HTTP 钩子；opencode 支持远程地址 |
| 帧信封 | 四字段固定，Go/TS 双份定义保持一致 | — |
| type 枚举 | 词汇完全一致，无私有类型 | — |
| register | name / agent / groupingMode / token 一致 | abilities 声明各不同（6–11 项），project/worktree/serverUrl 等可选字段有的填有的不填 |
| 会话事件 | event.active 等 schema 一致 | 字段填得有多有少（如 model、sessionName 有的每次带有的靠兜底）；chatgpt 完全不走 WS 事件，只发钩子 |