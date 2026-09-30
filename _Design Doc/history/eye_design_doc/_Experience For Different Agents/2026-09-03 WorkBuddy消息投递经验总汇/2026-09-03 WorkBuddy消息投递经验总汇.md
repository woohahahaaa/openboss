# 2026-09-03 WorkBuddy 消息投递经验总汇

> **最终结论**：WorkBuddy 的 Center 测试消息要在已打开的 GUI 中即时显示，且被目标 agent 当作真实用户消息接收并真实回复，必须走 WorkBuddy 官方 Conversation Bridge。当前最终实现是 EYE `0.1.13` 的 bridge-first 方案。

## 一、最新结论

当前正确链路：

```text
Center
  -> OpenBoss EYE MCP
  -> resident fork extension: openboss-eye-bridge
  -> WorkBuddy wb:conversations:sendPrompt
  -> daemon Conversation.sendPrompt
  -> seedOptimisticUserMessageToUi()
  -> WorkBuddy GUI 实时 user 气泡
  -> agent 执行
  -> assistant 正常 completed 回复
```

已经验证的行为：

- Center 的真实测试 API `/api/session/test/send` 可以发送；
- GUI 无需重启即可显示测试 user message；
- 多个 session 可以分别投递；
- 目标 agent 真实收到消息并真实生成回复；
- user/assistant turn 会写入目标 WorkBuddy transcript；
- WorkBuddy 重启后 bridge 重新生成 port/token，EYE 会读取新的 endpoint；
- bridge 失效时不再静默回退 ACP，避免 Center 错误显示“已发送”。

## 二、为什么旧方式不够

### 2.1 Legacy `/api/v1/runs`

78646e4 使用的方式是：

```text
POST /api/v1/runs
```

body 中虽然包含 `source.conversation.id`，但 WorkBuddy 的 GatewayAcpBridge 在存在
`primarySession` 时会忽略这个 conversation id。结果是：

- 目标恰好是 primary session 时看起来成功；
- 目标不是 primary session 时会进错误 session 或新建游离 session；
- 只能证明请求被接受，不能证明目标 GUI session 收到消息。

因此不能作为多 session 精确投递方案。

### 2.2 外部 ACP

早期 EYE 改成：

```text
initialize
session/load(sessionId, cwd)
session/prompt(sessionId, prompt)
```

它解决了两个问题：

- `session/load` 是 `session/prompt` 能真正执行的必要前置；
- session transcript 的 `cwd` 必须传入，才能准确定位项目和 session。

外部 ACP 可以把消息准确写进 JSONL，也可以让 agent 执行和回复，但它是独立
ACP connection，不会执行 WorkBuddy GUI 自己的乐观 user-message 注入。因此 GUI
在运行中可能看不到新 user 气泡，或者把 assistant 内容归到“过程消息”；重启或
重新加载后才从 transcript replay 出来。

## 三、官方 GUI Bridge

### 3.1 WorkBuddy 官方机制

WorkBuddy GUI 正常发送最终会走 daemon 内部的 Conversation API。源码关键行为是：

```ts
conversation.sendPrompt(prompt, {
  clientRequestId,
  emitUserMessage: true,
});
```

之后 daemon 调用：

```text
seedOptimisticUserMessageToUi()
```

这一步会立即把 user message 放进 GUI 当前会话的 UI 状态；随后实际 prompt 才进入
会话 runtime 和 ACP worker。`emitUserMessage` 不是普通 ACP wire 参数，不能通过在
`session/prompt` JSON 中随便添加同名字段来模拟。

### 3.2 为什么要 fork extension

WorkBuddy 有两类外部子进程：

| 类型 | 启动方式 | 能力 |
| --- | --- | --- |
| MCP 子进程 | `.mcp.json` + stdio | 调外部 ACP，不能调用 daemon 内部 Conversation RPC |
| fork extension | `extension.json` + `process.send` IPC | 可通过 `wb.invoke()` 调 daemon bridge |

因此新增：

```text
~/.workbuddy/extensions-dev/openboss-eye-bridge/
├── extension.json
├── distribution.json
└── server/index.cjs
```

bridge 的本机 HTTP 入口只在 loopback 监听，并用随机 token 保护：

```text
POST http://127.0.0.1:<current-port>/prompt
Authorization: Bearer <current-token>
body: { sessionId, text }
```

bridge 内部通过 fork IPC 调用：

```text
wb:conversations:sendPrompt
```

并传递 `clientRequestId`、`emitUserMessage:true` 和 `codebuddy.ai` 元数据。

## 四、重启、端口和失效处理

WorkBuddy 每次启动 fork extension 时都会重新生成：

- 随机监听端口；
- 随机 bridge token；
- 新的 bridge PID。

这些信息写入：

```text
~/.workbuddy/openboss-eye-bridge.json
```

EYE 每次发送都重新读取这个文件，不能缓存 port/token。

曾经的失败原因是：普通 platform extension 被 Guardian idle eviction 后，endpoint 文件
仍保留旧 port/PID；EYE 连不上后又静默回退 ACP，Center 仍显示成功，但 GUI 没有实时
user 气泡。

0.1.13 的处理：

1. `distribution.json` 设置 `resident:true`，避免 bridge 被空闲驱逐；
2. EYE bridge endpoint 存在但连接失败时直接报错；
3. 不再把 ACP fallback 的 ack 当作 GUI 即时投递成功；
4. 只有 endpoint 文件不存在时才允许 ACP 兼容回退；
5. 成功日志必须是：

```text
native GUI bridge accepted
```

`acp session/prompt accepted` 只能表示 ACP 接受，不能证明 GUI 即时显示。

## 五、Center 真实测试入口

Center 前端测试按钮调用：

```text
POST /api/session/test/send
```

Center 代码会等待 EYE 的 `send.message.ack`，但 ack 本身只说明 EYE 接收了 Center
命令。所以完整验收必须同时检查：

1. Center API 返回成功；
2. EYE diag 是 `native GUI bridge accepted`；
3. 目标 transcript 出现 `role:"user"` 消息；
4. agent 产生 `status:"completed"` assistant 回复；
5. 已打开 GUI 不重启即可看到 user 消息。

## 六、已完成的真实验证

### 6.1 多 session

使用的会话名：

1. `OpenBoss 测试提示`
2. `提及星期四`
3. `日常问候`

验证文案依次包括：

```text
不用恢复 aaa
继续不用恢复 bbb
CCC
```

三个 session 均实际写入 user turn，agent 均实际回复。

### 6.2 Center API

实际调用：

```text
POST /api/session/test/send
session: OpenBoss 测试提示
text: Center测试路径桥接验证 2026-09-03 12:48:14
```

结果：

```json
{"message":"已发送","ok":true}
```

EYE diag：

```text
prompt resp session=aa875a15... native GUI bridge accepted
```

该文本也出现在目标 transcript。

### 6.3 0.1.13 重启后

WorkBuddy 重启后重新加载 bridge，新的 endpoint 示例：

```json
{"port":56145,"token":"<ephemeral>","pid":67433}
```

EYE 0.1.13 使用最新 endpoint 发送：

```text
Center最终桥接验证 2026/9/3 12:44:10
```

返回成功并写入目标 transcript，diag 记录 `native GUI bridge accepted`。

## 七、最终版本文件

应用侧关键实现：

```text
EYE/workbuddy/src/workbuddy.ts
EYE/workbuddy/src/workbuddy.test.ts
EYE/workbuddy/src/manifest/manifest-source.ts
EYE/workbuddy/scripts/stage-payload.ts
EYE/workbuddy/src/version.ts              # 0.1.13
EYE/workbuddy/extension/openboss-eye-bridge/extension.json
EYE/workbuddy/extension/openboss-eye-bridge/distribution.json
EYE/workbuddy/extension/openboss-eye-bridge/server/index.cjs
```

验证结果：

```text
bun test src/acp.test.ts src/workbuddy.test.ts
32 pass, 0 fail

bun run build
plugincheck: all invariants hold

installer
0.1.13 installed
```

## 八、备份目录

本总汇目录中的 `backup/` 保存三个阶段的完整文档副本，目录名保留了原文件夹
创建时分：

```text
backup/
├── 2026-09-03 0816 WorkBuddy ACP定点投递消息成功经验/
├── 2026-09-03 1206 WorkBuddy GUI即时消息官方Bridge成功经验/
└── 2026-09-03 1304 WorkBuddy测试消息UI即时显示与多会话真实回复成功/
```

其中 `1304` 目录额外保留了 0.1.13 live source 快照，便于之后对照实际实现。

## 九、一句话记忆

```text
ACP 负责精确落盘；WorkBuddy 官方 fork extension bridge 负责 GUI 即时显示；
EYE 每次读取当前 endpoint，bridge 常驻，失效不静默回退。
```
