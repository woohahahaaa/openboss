# EYE 调试窗口设计

> **当前状态：已实现。** 调试窗口位于 web 前端的 `/debug/console` 页（系统设置中提供入口），数据来自 Central 的 `/api/debug/events|enable|disable|stream` 端点，由 `central/internal/debuglog`（有界、脱敏、可选捕获）支撑。EYE 侧 debug.info 与 Central 调试事件已汇入统一观察流；关闭窗口只停捕获/保留/推送，不影响正常 EYE 通信。旧版（`_legacy/` 存档）报告同样进入该观察面。

## 1. 目的与范围

未来的 `调试窗口` 是 OpenBoss 前端外壳中的一个可选观察面，具体由未来的 OpenBoss 前端决定实现位置。它只用于调试整个 EYE 插件在 get/send 动作上的行为，以及相关的 Central 与 EYE 交互。

它应显示：

- Central 何时请求 `get-*` 或 `send-*` 操作。
- 某个会话选择了哪个配对的 openboss-EYE（paired）提供连接，以及选择原因。
- Central 是否发出了请求。
- EYE 是否报告了结果。
- 结果成功或失败，以及有界的错误摘要。
- 理解路由、轮询和提供连接归属所必需的关键 Central 与 EYE 通信。

它不负责枚举 Agent 的任意内部工作，不假装记录 Central 的每一行代码，也不展示没有被 Agent、EYE 或 Central 发出的内部动作。

## 2. 明确的非目标

本文不实现调试窗口、界面、图标、路由、端点、WebSocket、运行时通道或数据保留机制，也不修改 Central、EYE 代码或 `/api/eye/hook` 协议。

未来的前端 UI 只定义两个方向：

1. `Table`，即现有的合并版 Session Activity Sheet，只覆盖当前所有 Agent 的合并 Session Activity Sheet。
2. `调试窗口`，只覆盖本提案规定的 EYE 和 Central 诊断信息。

`Table` 不扩展为连接、版本、安装或能力表，也不从调试文本反向推导业务状态。

## 3. 建议的事件名称

不建立四类 Agent 事件体系。建议使用以下短而固定的机器可读名称，并分别对应 Architecture.md 中的固定文件名：

| 事件名 | 文件 |
| --- | --- |
| `get.session_info` | `get-session-info.ts` |
| `get.user_message` | `get-user-message.ts` |
| `get.agent_message` | `get-agent-message.ts` |
| `send.prompt` | `send-prompt.ts` |
| `send.reminder` | `send-reminder.ts` |
| `send.abort` | `send-abort.ts` |

这些名称是建议的诊断标识，不表示当前已经存在对应实现。

## 4. 两个未来诊断方向

未来只定义以下两个诊断方向：

```text
EYE → Central: `debug.info`，由 openboss-EYE、可选 translator、manager 或 sub-function 有意发送的一条小型诊断消息。
Central → 调试窗口: Central 自身的调试事件，加上相关的 EYE 报告或结果事件。
```

`debug.info` 不会自动记录所有内部过程。Agent 内部动作只有在产生结果、报告或明确的 `debug.info` 消息时，才进入可观察范围。

关闭调试窗口不会停止 Central 接收正常的 EYE 消息。打开或启用状态只控制额外调试捕获、有界保留和向调试窗口的投递。正常的 inbound EYE 报告，无论来自已选中还是未选中的连接，仍独立于调试窗口状态继续被接收；是否更新业务状态，仍按原有的选择、监控和路由规则处理。

启用调试捕获后，未选中或未监控连接的相关入站报告也可以为了诊断出现在调试窗口中，但不得因此改变 Central 对正常业务逻辑采用的连接。

## 5. 正常数据流

正常 get/send 处理不经过一条统一的 sub-function 消息管道。其边界如下：

```text
Central ↔ manager.ts
manager.ts → 对应的 sub-function/
sub-function/ → Agent 软件
```

可选的原始宿主事件转换如下：

```text
Agent 原始事件 → openboss-EYE.ts → 可选 translator.ts → manager.ts → Central
```

translator 只在原始宿主事件需要转换时参与。正常命令由 manager 直接调用对应的 `sub-function/`。`debug.info` 也不是必须经过 translator 的消息，只有来源本身需要转换时才使用它。

相关的 Central 与 EYE 报告或结果可以由 Central 转发给调试窗口：

```text
Central 自身调试事件
EYE 报告或结果
          ↓
Central 的额外调试捕获
          ↓
调试窗口
```

## 6. 调试窗口应显示的最小链路

对于一次 get/send 操作，调试窗口只需让使用者判断以下链路：

1. Central 请求了哪个事件。
2. Central 为该会话选择了哪个配对的 openboss-EYE 提供连接，以及依据是什么。
3. Central 是否把请求发出。
4. EYE 是否收到并报告结果。
5. 结果是成功还是失败，失败时显示经过限制和清理的错误摘要。

轮询、路由和提供连接归属的关键通信可以纳入同一链路。没有报告、结果或 `debug.info` 的 Agent 内部工作不应被推断为已记录。

## 7. 捕获和连接语义

未来实现应把调试捕获作为明确的运行时策略，而不是依赖窗口是否恰好打开：

- 启用捕获时，Central 记录范围内的 EYE 报告、相关结果和 `debug.info`。
- 捕获关闭时，停止新增的调试保留和调试窗口投递。
- 捕获关闭不影响正常 Central 与 EYE 的消息接收、路由、轮询、确认、超时或业务处理。
- 选中、未选中、监控和未监控连接的入站报告，按权限和隐私策略决定是否进入诊断观察面，而不是按 Table 的选择状态丢弃。
- 未选中连接的诊断报告只能提供观察信息，不得改变正常业务逻辑选用的连接。

调试数据必须有界，包括消息大小、缓冲容量、保留数量和保留时间。调试捕获不能无限阻塞 Central、manager 或 EYE，也不能拖延业务命令的确认、超时和取消。

## 8. 数据和隐私限制

调试数据应为有界、已清理的纯文本或可读结构化内容。未来实现必须遵守以下限制：

- 不记录 token、Cookie、认证头、凭据或其他秘密。
- 对 prompt、响应、路径和标识符进行截断或脱敏。
- 只保留允许字段，不完整序列化任意对象。
- 错误只显示有界摘要，不展示未经清理的敏感内容。
- 旧版（`_legacy/` 存档）报告使用相同的清理和隐私边界。
- 调试权限不能因为打开调试窗口而扩大普通用户权限。

## 9. 旧版存档（_legacy）

`_legacy/` 中的旧实现仅为迁移期存档，installer 跳过下划线前缀目录，不再参与扫描、安装或运行。历史留存的数据仍可被识别、接收和报告，调试观察可标明来源是配对的 openboss-EYE 还是旧版存档连接。协议字段统一为 eye 命名（如 `EyeID`、`eyeInstanceID`），回调路径为 `/api/eye/hook`；旧数据缺少新字段时，使用明确的兼容字段或缺省值，不伪造能力、级别或关联标识。

## 10. 未来实现限制

本文不规定调试窗口位于哪一个 OpenBoss 前端外壳，也不规定其页面、图标、端点、WebSocket 或其他传输方式。实现前必须先确认事件结构、路由和提供连接归属、权限、隐私边界、消息大小和有界保留策略。

任何未来实现都必须保持：正常 EYE 报告独立于调试窗口继续流转，Agent 内部工作只有在发出结果、报告或 `debug.info` 后才可见，旧版（`_legacy/` 存档）数据的兼容性不被破坏。
