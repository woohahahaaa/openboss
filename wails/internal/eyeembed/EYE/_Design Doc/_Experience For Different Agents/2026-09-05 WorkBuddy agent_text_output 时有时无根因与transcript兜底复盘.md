# 2026-09-05 WorkBuddy agent_text_output 时有时无：根因复盘与 transcript 兜底

> **最终结论**：`agent_text_output` 消失是两层问题叠加。第一层：commit `a67d715` 把
> assistant 消息的上报删了（已恢复）。第二层（更隐蔽）：WorkBuddy 的 ACP 事件订阅
> 模型本身不可靠——**流秒关 + 会话消息只存在于专属网关进程的内存里，进程一死消息
> 就不可达**。修复方案是 transcript 兜底：直接重扫磁盘对话记录，EYE `0.1.14`。

## 一、现象与排查

**现象 1（09-04 夜）**：手测全量功能时发现 debug console 里 `agent_text_output` 全部
agent 均为 0 条（26828 条事件里一条都没有）。

**现象 2（恢复上报后）**：workbuddy 恢复 assistant→active 的分类后，测试会话
`7e0c6ff5` 仍然收不到 `Agent 输出文字`；而另一个会话 `78adda37` 却能收到——
一会儿收得到、一会儿收不到。

## 二、第一层根因：上报被删（回归）

`git log -S` 定位到 commit `a67d715`（09-03 22:30 "v+"）同时删了三个 agent 的
assistant 活动上报，理由是"用户输入、工具调用、命令已携带 Center 需要的全部语义"：

| agent | 旧版（5e406f2） | `a67d715` 之后 |
|---|---|---|
| opencode | assistant → `active`（无 user 标志）→ agent_text_output | `return undefined` |
| workbuddy | `message.assistant` → `active` | `return undefined` |
| openclaw | 兜底分支"其余皆活动" → `active` | `return undefined` |

chatgpt 无需改：hook 路径 `SessionStart/Stop/SubagentStop → AgentTextOutput` 一直在报
（只是走 HTTP hook，不进 debug log，另见下文"遗留"）。

恢复时注意：opencode 有 (sessionID,messageID) 去重铁律，assistant 消息的
`message.updated` 自带 `info.id`，去重自动生效，快照刷新不会重复上报。

## 三、第二层根因：ACP 订阅模型的三个坑（本次的核心发现）

恢复后仍时有时无。用 EYE 自带诊断日志 `~/.openboss/workbuddy-eye-diag.log` +
手动 ACP 握手对照实验定位：

### 3.1 ACP 流是"秒关"短流

```text
subscribe ok  run=X (stream attached)   16:10:37.814
subscribe closed run=X events=1          16:10:37.868   ← 54ms 后就关
```

`session/load` 回放完尾窗后**服务端立即结束 SSE**。live 通知只有在"恰好有流连着"
的瞬间才能收到，而 3 秒重连一次、每次只开 ~100ms，占空比 ~3%——
生成期间的 `agent_message_chunk` 几乎必然错过。

### 3.2 消息历史只存在于专属网关进程的内存里

WorkBuddy **每个 session 一个专属 `codebuddy` 网关进程**（cwd=项目目录）。
EYE 的 `baseUrlForSession` 用 `ps + lsof` 按 cwd 找它；找不到就回退到启动网关。

对照实验（决定性证据）：

| 目标 | session/load 结果 |
|---|---|
| **正确网关**（进程活着） | ✅ 回放完整消息历史（user/tool/**agent_message_chunk** 全有） |
| **fallback 网关**（进程已死） | ❌ 只吐 config/commands 元数据，**0 条消息**，流立即关 |

所以：进程活着 → 回放有货 → 收得到；进程退出 → 回放为空 → 收不到。
用户打字或 Center 发提醒都会唤醒进程，这就是"一会儿收得到一会儿收不到"的原因。

### 3.3 时序竞争

实测失败会话 `7e0c6ff5` 的时间线：

```text
00:10:25-42  用户打字（专属网关活着，回放带出 user 消息 ✓）
00:10:43-56  agent 生成回复（没有流连着，live chunk 无人接收）
00:10:56     回复完成写入 transcript，专属网关随即退出
00:10:57+    轮询重连 → 回退到 fallback 网关 → 回放 0 条消息 → 永远拿不到
00:16:09     Center 发提醒唤醒网关 → 回放有货 → 把 00:10 的旧回复补报了
```

## 四、修复：transcript 兜底（EYE 0.1.14）

磁盘 transcript 是持久事实源（user/assistant/tool 全在里面，我 dump 验证过）。
ACP 流关闭后，`subscribeRun` 进入 3 秒一次的 transcript 重扫循环：

```text
ACP 流（秒关，尽力而为）
  └→ 流结束后进入 tail 循环：每 3s 重扫 <session>.jsonl
       → transcriptLineToRunEvent 转成与 ACP 相同的 legacy 事件
       → 喂同一条 consumeStreamLine 管道（watermark + 去重键 + handleStreamLine）
```

**防重复的关键设计**——两条路产出相同去重键：

- `message_id = providerData.messageId ?? id`。已验证：ACP 的
  `user_message_chunk.messageId == transcript 行的 providerData.messageId/id`
  （如 `a4cba424-...` 两边同值）→ 同一条消息键相同 → `seenRunEvents` 吞掉第二条
- 工具事件 `toolCallId = callId`（transcript `function_call_result.callId`）
- transcript 行自带真实 `timestamp` → eye 重启后旧消息被 watermark 过滤，不重报历史

附带收益：原来每 3 秒一次的 ACP 重连风暴（每次 connect+initialize 握手）消失；
订阅从"秒关流"变成常驻定时器，并发上限 4→16。

### 转换规则（native → legacy）

| transcript 原生行 | 转换结果 | 跳过条件 |
|---|---|---|
| `type:"message"` + `role:user` | `message.user`（text 取 content 各 part 拼接） | — |
| `type:"message"` + `role:assistant` | `message.assistant` | `status != "completed"` 跳过（流式中） |
| `type:"function_call_result"` | `tool.completed`（tool=name, toolCallId=callId） | status 非终态跳过 |
| `reasoning` / `file-history-snapshot` / `ai-title` / `function_call` | 不转换（与 ACP 丢弃一致） | — |
| 旧版 legacy 形状行（message.user 等） | 原样透传 | 兼容旧 transcript |

## 五、遗留与注意事项

1. **chatgpt 的 hook 事件不进 debug console**：hook 走 HTTP `/api/eye/hook`，
   center 侧不写 debug log（语义上照常入 sheet/activity log）。如需在 debug
   console 可见，要在 hook handler 里补 capture——未做，属独立改进。
2. **openclaw 的 agent_text_output 依赖 hook origin**：兜底分支恢复为
   `active`（outbound reply、tool turns、session_start 均报），openclaw 未连接，
   待连接后验证。
3. **跨 eye 进程重复仍在**：workbuddy eye 按 turn 生死，去重集不跨进程，
   同一消息可能被新旧两个 eye 各报一次（`08:04:44/45` 双 user_text_input 即此）。
   属既有行为，本次未动（铁律：去重不许动）。
4. **ACP toolCallId 与 transcript callId 的同值性未实测**（验证时网关恰好全死）。
   若不同值，极端情况下 tool.completed 可能双报一次（外观问题，可接受）。

## 六、方法论沉淀

1. **"事件类型 0 条"要先分层**：先查"分类代码是否存在/被删"（git log -S），
   再查"事件是否到达"（诊断日志）。本次先误判为纯代码回归，恢复后才发现
   数据链路本身断了。
2. **诊断日志是第一证据源**：`workbuddy-eye-diag.log` 的
   `subscribe ok/closed events=N` 模式直接暴露了"秒关 + events=0"。
3. **对照实验定位服务端行为**：手动 ACP 握手 + session/load，
   "正确网关有货 / fallback 网关为空"一锤定音。
4. **持久事实源优先**：内存态（网关进程）不可依赖时，落盘的 transcript 才是
   兜底的正确来源；兜底与主路必须共享身份字段与去重管道，否则必双重上报。
5. **长驻进程的插件改完必须重启宿主**才加载新代码（workbuddy eye 按 turn
   生成，重启 WorkBuddy 或新开会话才吃到新版本；版本号 bump z 便于辨认）。
