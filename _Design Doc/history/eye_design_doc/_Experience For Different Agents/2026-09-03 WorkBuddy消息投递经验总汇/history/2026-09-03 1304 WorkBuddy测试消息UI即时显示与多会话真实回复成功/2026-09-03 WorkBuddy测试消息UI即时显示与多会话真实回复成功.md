# 2026-09-03 WorkBuddy 测试消息 UI 即时显示与多会话真实回复成功

> **已修复并验证成功**：Center 测试消息现在可在不重启 WorkBuddy 的 GUI 中即时显示；可对多个 session 操作；目标 agent 真实收到用户消息并产生真实 `completed` 回复。
>
> **重启后仍有效**：bridge 每次 WorkBuddy 启动都会生成新端口/token；0.1.13 读取当前 endpoint，bridge 常驻，endpoint 失效时明确报错而不再静默回退 ACP。

> **技术结论**：要让 OpenBoss 发出的用户消息无需重启 WorkBuddy 就即时进入 GUI，不能只调用外部 ACP `session/prompt`。必须经 WorkBuddy fork extension 的 `wb:conversations:sendPrompt`，由 daemon 执行 `seedOptimisticUserMessageToUi()`。

## 一、现象与验收

早期 ACP 定点投递已经能做到：

```text
OpenBoss -> ACP session/load -> session/prompt -> target transcript JSONL
```

它能准确写入目标 session，agent 也会回复；但 WorkBuddy 已打开的 GUI 会话不一定实时出现新的 user 气泡。重启或重新加载会话后，GUI 从 JSONL replay 历史时才会看见。

本次真正要解决的验收标准：

```text
OpenBoss 发送后，不重启 WorkBuddy，GUI 立即显示正常 user message，
后续 assistant 回复也是正常 completed turn，不进入“过程消息/过程回复”折叠。
```

## 二、根因（WorkBuddy 5.4.7 源码确认）

WorkBuddy 有两层完全不同的发送路径。

### 2.1 外部 ACP 路径

EYE 原来作为 MCP stdio 子进程，通过 HTTP 调用：

```text
/api/v1/acp/connect
initialize
session/load(sessionId, cwd)
session/prompt(sessionId, prompt)
```

优点：

- `session/load` + `session/prompt` 按 sessionId 精确投递；
- 能写入 `~/.workbuddy/projects/<project>/<session>.jsonl`；
- 适合 Center 获取/写入 transcript。

缺点：

- 这是一条独立 ACP connection；
- 不会走 WorkBuddy renderer 的本地“用户已发送”状态；
- GUI 当前打开的会话可能只显示 assistant 的过程事件，或完全不刷新；
- 重启/重新打开会话后，GUI 从 JSONL `replayHistory` 全量重放，才把这些内容显示为正常历史消息。

### 2.2 GUI 官方发送路径

WorkBuddy GUI 不直接把一条外部 ACP 请求当作自己的用户输入。源码中的 Conversation runtime 正常发送路径是：

```text
daemon internal RPC `prompt`
  -> ConversationBridge.sendPrompt()
  -> ConversationImpl.sendPrompt()
  -> seedOptimisticUserMessageToUi()
  -> LocalConnection session/load + session/prompt
  -> GUI 收到正常 user turn / assistant turn 事件
```

源码证据（从 `/Applications/WorkBuddy.app/.../app.asar` 解包）：

- `server.js:32181-32191`
  - 生成或使用 `clientRequestId`；
  - 当 `emitUserMessage` 为 true 时调用 `seedOptimisticUserMessageToUi(requestId, ...)`；
- `server.js:124681-124684`
  - 官方自动化发送明确传入：
    ```ts
    conversation.sendPrompt(prompt, {
      clientRequestId,
      emitUserMessage: true,
    })
    ```
- `server.js:126247`
  - daemon 内部 `prompt` RPC 最终调用 `sessionManager.prompt(sessionId, prompt, meta)`；
- GUI 历史加载走：
  ```text
  GET /api/v1/sessions/:sessionId/replay?cwd=<target cwd>
  ```
  `cwd` 必须是目标 session 的项目 cwd。

**关键点：`emitUserMessage` 不是 ACP JSON 参数。** 它只存在于 daemon 内部 Conversation API。给普通 `/api/v1/acp` 请求随便附加字段无效。

## 三、官方 Bridge 方案

WorkBuddy 支持 fork extension：

```text
~/.workbuddy/extensions-dev/<extension-id>/
  extension.json
  distribution.json
  server/index.cjs
```

它与 MCP 子进程不同：由 WorkBuddy 用 `child_process.fork(..., stdio: [..., "ipc"])` 启动，可用 `process.send()` 调用 `wb.invoke()`。

本次新增 bridge：

```text
openboss-eye-bridge
  └─ server/index.cjs
```

bridge 提供本机受 token 保护的 HTTP 入口：

```text
POST http://127.0.0.1:<ephemeral-port>/prompt
Authorization: Bearer <ephemeral-token>
body: { "sessionId": "...", "text": "..." }
```

bridge 内部调用 WorkBuddy 官方公开 extension channel：

```js
wb.invoke("wb:conversations:sendPrompt", sessionId, [
  { type: "text", text }
], {
  clientRequestId,
  emitUserMessage: true,
  _meta: {
    "codebuddy.ai": {
      requestId: clientRequestId,
      conversationId: sessionId,
      clientSendTime: Date.now()
    }
  }
})
```

这会触发 WorkBuddy 正常 GUI 用户气泡逻辑，而非只写 JSONL。

endpoint 写到：

```text
~/.workbuddy/openboss-eye-bridge.json
```

示例：

```json
{"port":60912,"token":"<ephemeral>","pid":27887}
```

token 和 port 每次 WorkBuddy 重启后重新生成；EYE 读取该文件调用 bridge。

## 四、EYE 0.1.12 改动

`EYE/workbuddy/src/workbuddy.ts`：

1. `promptAsync()` 优先请求本机 bridge；
2. bridge 返回 `{accepted:true}` 即使用 GUI 官方路径；
3. bridge 不存在/不可用时才回退到外部 ACP；
4. ACP 回退也修正为传递 transcript 中真实的 `cwd`：
   ```ts
   acpConnect({
     baseUrl: await baseUrlForSession(id),
     cwd: await transcriptCwd(projectsRoot, id),
   })
   ```

`EYE/workbuddy/extension/openboss-eye-bridge/`：

- `extension.json`：声明 fork extension；
- `distribution.json`：申请 `conversations.sendPrompt` 精确权限；
- `server/index.cjs`：本地 HTTP -> WorkBuddy extension IPC -> `wb:conversations:sendPrompt`。

`manifest-source.ts`：installer 新增：

```text
copyDir plugin/extension/openboss-eye-bridge
  -> ~/.workbuddy/extensions-dev/openboss-eye-bridge
```

`stage-payload.ts`：把 `extension/` 一起 stage 到安装 payload。

bridge 的 `distribution.json` 必须设置：

```json
"resident": true
```

普通 platform extension 会被 WorkBuddy Guardian 在空闲后驱逐，但 endpoint 文件
`~/.workbuddy/openboss-eye-bridge.json` 会残留旧端口/PID。若 EYE 静默回退 ACP，
Center 仍会收到“已发送”，GUI 却不即时显示。

0.1.13 修复：

1. bridge 设置 `resident:true`，避免 Guardian idle eviction；
2. bridge endpoint 存在但不可连时，EYE **直接报错**，不再静默回退 ACP；
3. payload staging 和 manifest install operation 都安装 bridge。

版本：**0.1.13**。

## 五、实测记录

### 5.1 首次官方 bridge 验证

会话：`OpenBoss 测试提示`（aa875a15）

发送：

```text
EYE 0.1.12 官方 GUI bridge 验证 2026/9/3 11:41:15
```

结果：

- bridge HTTP 返回 `202 accepted`；
- WorkBuddy 日志进入 `WorkbuddyUserPromptService`；
- 日志有 `Injected 1 hidden user context block(s)`；
- transcript 写入标准 `role:"user"` 消息；
- assistant 标准 `status:"completed"` 回复：`EYE 0.1.12 官方 GUI bridge 验证 ✅`；
- 用户确认无需自己重启 WorkBuddy 即看见，说明 GUI 实时链路生效。

### 5.2 三会话 `aaa`

用户指令：`不用恢复 aaa`

会话：

1. `OpenBoss 测试提示`
2. `提及星期四`
3. `日常问候`

用户确认 GUI 已经成功显示。

### 5.3 三会话 `bbb`

用户指令：`继续不用恢复 bbb`

三个会话都写入标准 user turn，assistant 回应：

| 会话名 | assistant 回复 |
| --- | --- |
| OpenBoss 测试提示 | `好，不动 bbb。` |
| 提及星期四 | `好，继续待命。` |
| 日常问候 | `好 🌘` |

### 5.4 三会话 `CCC`

用户指令：`CCC`

三个会话均经官方 bridge 返回 `202 accepted`，随后标准 user turn 写入：

```text
<user_query>CCC</user_query>
```

当时 assistant 正在生成，JSONL 先呈现 `incomplete`，这是正常流式状态，终态会改为 `completed`。

### 5.5 Center 测试曾失效的根因与修复

Center diag 中若出现：

```text
acp session/prompt accepted
```

表示消息走了 ACP fallback，不保证 GUI 实时显示。

根因是 bridge 被 Guardian 驱逐、端点文件却未删除；旧 EYE 的 bridge 调用失败后
静默回退 ACP，Center 因而错误地把回退路径的 ack 当作 GUI 投递成功。

0.1.13 重启后，用 EYE 的真实 `HttpWorkBuddyAdapter.promptAsync()` 测试：

```text
Center最终桥接验证 2026/9/3 12:44:10
prompt resp session=aa875a15... native GUI bridge accepted
```

目标 transcript 也写入对应 user turn。此后 Center 测试应以
`native GUI bridge accepted` 作为唯一 GUI 即时投递成功标记。

### 5.6 Center 真实测试 API 验证

Center 前端“发送测试消息”调用的就是：

```text
POST /api/session/test/send
```

它仅等待 EYE ack，因此必须同时检查 EYE diag 的实际投递路径。

0.1.13 修复后实际调用：

```text
POST /api/session/test/send
sessionID=aa875a15-93e3-4024-a3f4-80e28bf76837
text=Center测试路径桥接验证 2026-09-03 12:48:14
```

结果：

```json
{"message":"已发送","ok":true}
```

并且 EYE diag 同时记录：

```text
prompt resp session=aa875a15... native GUI bridge accepted
```

目标 session transcript 也包含该文本。该项验证证明 Center 的实际测试按钮已沿用
官方 GUI bridge，不再走 silent ACP fallback。

## 六、运行与验收标准

### 6.1 正确成功定义

不接受以下“伪成功”：

- 仅 HTTP `202 accepted`；
- 仅出现 execution trace；
- 仅写入错误项目目录或游离 session；
- 只落盘、GUI 需要重启后才显示。

真正成功必须同时满足：

1. bridge 返回 `{ accepted: true }`；
2. daemon 日志出现 `WorkbuddyUserPromptService`；
3. 目标 transcript 出现标准 `role:"user"` turn；
4. assistant 返回标准 `status:"completed"` turn；
5. 用户在未重启 WorkBuddy 的 GUI 已打开会话里即时看到用户消息。

### 6.2 Bridge 未启动时的行为

EYE 不会失效。它回退到 ACP：

```text
session/load(sessionId, targetCwd)
session/prompt(sessionId, text)
```

这个回退能保证精确落盘，但不保证已打开 GUI 的即时气泡。若要求 GUI 即时显示，必须确认：

```text
~/.workbuddy/openboss-eye-bridge.json
```

存在、指向活动 PID，且 EYE 使用 bridge。

## 七、归档文件

```text
code/bridge/
  extension.json
  distribution.json
  index.cjs

code/integration/
  workbuddy.ts
  workbuddy.test.ts
  manifest-source.ts
  stage-payload.ts
  version.ts

code/tests/
  wb-three-bridge-aaa-bbb-ccc.ts
  wb-eye-bridge-final.ts
```

## 八、后续注意

1. `~/.workbuddy/extensions-dev/openboss-eye-bridge` 是 WorkBuddy extension 扫描目录，不能只把 bridge 留在 marketplace MCP plugin 目录；
2. bridge 文件变更后需要重启 WorkBuddy，extension 才重新 fork；
3. EYE 本身仍由 marketplace MCP plugin 加载；bridge 是辅助的官方 daemon 通路；
4. 不要恢复 legacy `/api/v1/runs`：它会忽略 `conversation.id` 并落到 primarySession；
5. 每次发多会话消息，先按会话标题列出目标，避免用户只看到陌生 UUID。
