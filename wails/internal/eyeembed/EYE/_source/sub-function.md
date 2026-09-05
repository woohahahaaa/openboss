# sub function 职责分配

本文档记录「会话详情 → sub function 动态监控」表格中各事件类型与插件 sub function 的对应关系。规则：事件按归属侧分三类——`user` 开头进 `get-user-message`，`agent` 开头进 `get-agent-message`，`session` 开头进 `get-session-message`；Center 主动发起的命令走 `send-*`；回执/配对等由共享层负责，不属于某个 get/send 文件。

| 监控表事件类型 | 对应 sub function | 说明 |
|---|---|---|
| 用户输入文字 | get-user-message | user_text_input 帧 |
| 用户调用boss工具 | get-user-message | user_command（/boss，按 detail 识别） |
| 用户调用其他工具 | get-user-message | user_command（非 boss） |
| Agent输出文字 | get-agent-message | agent_text_output 帧 |
| Agent调用boss工具 | get-agent-message | boss / boss_stop / boss_progress（插件自身 MCP 工具） |
| Agent调用其他工具 | get-agent-message | agent_tool_call 帧 |
| session主动停止 | get-session-message | event.idle 帧 |
| session被动停止 | get-session-message | event.abort 帧 |
| session标记boss stop | get-session-message | session.stop 帧 |
| Center发送提醒 | send-message | Center → Eye 注入消息命令 |
| Center收到提醒执行回执 | send-message | send.message 成功回执（共享 manager 回执） |
| Center发送终止 | send-abort | Center → Eye 终止命令 |
| Center收到终止执行回执 | send-abort | send.abort 成功回执（共享 manager 回执） |
| 超时无动作检测 | — | Center 侧 watchdog（timeout_no_activity），无插件 sub function |
| EYE配对动态 | — | 配对层（paired_eye_*），非 get/send |

\* `get-session-message` 已于 2026-09-05 实现：会话生命周期事件（stop / idle / abort / deleted）在插件进程内由事件钩子（send 包装 `recordSessionEnvelope`）写入共享归档 `session-lifecycle.ts`，`get.session_message` 从归档读取返回；chatgpt 因 session 事件走独立 hook-forwarder 进程，无进程内截取，返回 `unsupported`。