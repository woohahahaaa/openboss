# EYE 与 Session 的配对模式（eye-session pairing modes）

> 配套阅读：`EYE/_Design Doc/architecture.md`（§1/§8）、`shared/protocol.md`（Session serving bridge and hook attribution）、`center/internal/eyeconnect/`（分类与路由代码，以代码为权威）。

## 1. 结论先行：不配对是默认、常见、正常的形态

Center 的大多数工作**不需要** session↔EYE 精确配对也能完成：

- 记录 session 活动、维护监控表；
- 决定谁该被提醒（按 session 的 agent 归属即可）；
- 向会话发命令（提醒/测试消息/boss_stop）。
  在没有精确配对时，只要 session 归属到某个 agent，Center 就能把该 agent 的命令交给它任意一个在线 EYE（优先当前选中），这就是"按 agent 兜底路由"。

所以：

- 默认状态是**不配对**；
- 只有某个 Agent 宿主的接入方式本身需要区分"这一个 session 到底由哪个 EYE 负责"时，才需要开配对开关；
- 是否支持配对由宿主接入方式决定，不是 Center 单方面能选的；支持配对的软件才显示开关。

## 2. 什么情况下需要配对（为什么会有绝不配对）

### 需要配对的原因：一对多串线

有些 Agent 软件（如 OpenCode）的接入形态是：

- 插件是**常驻进程**；
- 很可能**每个项目/工作区自带一个插件进程**；
- 该软件还可能被**多次启动**，导致同时存在**多个插件进程**。

于是 `Center ↔ AI` 之间是"一个 Center 对多个 EYE / 多个 session"的关系。收消息或发命令时，如果不区分"这个 session 归属于哪个 EYE"，就可能**串线**：提醒发错会话、boss_stop 停错会话、测试消息注入错误会话。

### 配对模式的大致逻辑（ID 配对）

我们现在用 **ID 配对**解决串线：

- 一个 Session 要能被配对，必须**同时知道 Session ID 和该插件的某个稳定 ID/身份**；
- Center 约定：**第一个观察到该 session 的 EYE 就是它的配对 EYE**，并持续保持（60s keep-alive 刷新）；配对 EYE 断开后由同组内在线 EYE 接管；
- 发命令只发给配对 EYE，避免多工作区重复注入。

OpenCode 能做到：它的插件有稳定的自身进程 ID 和启动时间，活动帧从同一条 WebSocket 上报，Center 天然知道"这个 session 来自哪个 EYE"。

## 3. 已知情况备注

### 3.1 哪些 Agent 支持配对（观察式）

- **OpenCode / OpenClaw**：支持。插件常驻、有稳定身份，活动走 WebSocket 观察帧，Center 可以建立并维护 session↔EYE 配对。对应 `eyeconnect.TypePaired`。
- **WorkBuddy**：支持**观察式**配对。WorkBuddy 每个会话的 MCP/EYE 进程会订阅该会话的实时事件流，并通过同一条 WebSocket 以 `event.active` 等帧上报（`EYE/workbuddy/src/openboss-EYE.ts` `subscribeRun`、`EYE/workbuddy/src/events.ts`）。Center 对 event 帧调 `observe()` 建立配对，不区分 agent。WorkBuddy 的 `eyePID/eyeStartedAtMs = -1`（`EYE/workbuddy/src/identity.ts`）只表示**不能按进程身份配对**，并不妨碍观察式配对。

### 3.2 哪些 Agent 不支持配对

- **ChatGPT（Codex 宿主）**：不支持。session 活动来自短生命周期 HTTP Hook 进程，Hook 只拿得到 Session ID，拿不到可验证的"我属于哪个 MCP/EYE"身份；持有 EYE 身份的是另一个常驻 MCP 进程。宿主本身没有提供这条对应关系，Center 无法建立配对。对应 `eyeconnect.TypeHookAttributed`，只能"按 agent 兜底路由"。

> 一句话区分：**能"观察到"session 的宿主（OpenCode / OpenClaw / WorkBuddy）可以配对；只能"上报/归因"session 的宿主（ChatGPT）无法配对。** 是否显示详细 EYE 信息、是否显示"配对的 EYE"字段，都以**该 Agent 的配对开关是否开启且支持**为准（默认不开启）。

## 4. 配对开关：可选项

配对设置里是按 Agent 的**可选开关**，默认关闭：

1. **读取支持状态**：从每个 Agent 的连接方式判定是否支持配对（`eyeconnect.TypeForAgent`）。
   - 支持（观察式）：OpenCode、OpenClaw、WorkBuddy；对应 `TypePaired`。
   - 不支持：ChatGPT；对应 `TypeHookAttributed`，只能"按 agent 兜底路由"。
2. **展示开关**：在系统设置里增加"配对模式"面板，列出扫描到的全部 Agent；不支持的显示"不支持"，支持的显示一个默认关闭的开关。打开后才开始配对。
3. **记录配置**：开关状态持久化到 `~/.openboss/config.json`（`pairingEnabled`，按 agent 记录），重启后保留。
4. **行为差别**（开关关闭时）：
   - Center 的 `observe()` 仍记录观察（供兜底路由），但**不建立/不宣称 session↔EYE 配对**；
   - `resolveSendTarget` 与 `BindSessionSource` 均跳过配对，统一走"按 session 归属 agent 找任一在线 EYE"的兜底路由，命令（提醒/测试消息/boss_stop）照常工作；
   - 界面：activity 面板**不显示 EYE 数量**；会话详情**不显示**"当前配对的 EYE 是谁 / EYE 配对的是谁"两个字段。
5. **行为差别**（开关打开时）：
   - 恢复观察式配对逻辑：首个观察到 session 的 EYE 成为配对 EYE，命令只发给它，避免多工作区重复注入；
   - 界面显示 EYE 数量与配对详情。
6. 关闭配对的代价：多工作区/多 EYE 场景下命令可能投给任一在线 EYE（sessionID 在帧内，一般仍能送达正确会话），但放弃精确"这一个 session → 这一个 EYE"的归属约束。

> 开启配对后，Center 需要的数据至少包括：插件稳定 ID/身份、注册进程与启动信息、以及活动帧能携带该 session 的身份关联（观察式上报或可验证的 HookSource 声明）。不支持配对的宿主即使开启也无法提供这些，保持"不支持"。