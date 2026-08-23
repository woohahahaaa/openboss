# Session Activity Sheet 状态机与运行日志

每条 Session 活动日志仅渲染一行，固定五列：时间、动作发起者、具体动作、动作结果、Session 状态变化。后端 `detail` 仅供内部诊断使用，不渲染为表格列；旧格式 `kind/text` 已废弃。

## 运行日志动作表

| 动作发起者 | 具体动作 | 结果 |
| --- | --- | --- |
| Session | Session 系统信息 | -- |
| Session | 用户输入文字 | -- |
| Session | 用户输入命令 | -- |
| Session | Agent 输出文字 | -- |
| Session | Agent 调用工具 | -- |
| Session | Session 等待输入 | -- |
| Session | Session 被中断 | -- |
| Session | Session 被删除 | -- |
| Central | Central 查询 Session 状态 | 成功 / 失败 / 超时 / 找不到 |
| Central | 发现 Session 超时无动作 | -- |
| Central | 发现 sub session running | -- |
| Central | 发现 sub session finished | -- |
| Central | Central 向 Session 发送 reminding | 成功 / 失败 |
| Central | Central 向 Session 发送 reminding（达到最大次数） | 成功 / 失败 |
| Central | Central 向 Session 发送终止信号 | 成功 / 失败 |

## Session Activity Sheet 状态表

| 状态名称 | 代码 | 补充信息 |
| --- | --- | --- |
| 正在运行 | `running` | -- |
| 已暂停 | `paused` | -- |
| 子 Session 正在运行 | `subsession_running` | 不计时、不提醒；所有运行中的子 Session 结束后恢复为 `running` |
| 正在提醒 | `reminding` | 表格中显示为 `reminding N/M`，例如 `reminding 2/5`；N 为已发送提醒次数，M 为全局 `reminderLimit` |
| 系统异常 | `error` | 保留状态，当前无自动触发路径（无活动不再产生 error） |
| 提醒次数已用尽 | `sick` | 达到 `reminderLimit` 后进入并发送终止信号 |
| 已删除 | `deleted` | 轮询返回找不到时进入；持续轮询，重新找到后恢复 |
| 已归档 | `archived` | Bridge 上报会话已归档时进入；不计时、不提醒，仍轮询；后续轮询结果不再归档后恢复 `running` |

Session 发起的动作只有在 Central 已收到后才会记录，因此结果为 `--`。Central 发起的查询和发送操作必须记录实际结果。每条日志记录完成后都要快照 Central Activity Sheet 中该 Session 的当前状态。

`发现 Session 超时无动作` 只在两个时机记录：提醒队列派发该会话第一条提醒时（快照为 `running`，随后出现 `reminding` 状态），以及非运行会话宽限期结束被移除时（快照为 `deleted`，detail 为 `grace elapsed`）。该动作**不再**把会话标记为 `error`。

`发现 sub session finished` 只在父 Session 已因 `发现 sub session running` 进入 `subsession_running`，且随后所有运行中的子 Session 均已结束时记录；它会将父 Session 恢复为 `running`。

## 状态处理与动作影响

`✓` 表示该动作会触发此状态对应的处理或恢复；`—` 表示只写入运行日志，不改变状态。

| Session Activity Sheet 状态 | Central 在此状态下做什么 | 用户输入文字 | 用户输入命令 | 用户调用 WOGO 命令 | Session 系统信息 | Agent 调用工具（非 WOGO） | Agent 输出文字（非 WOGO 暂停） | Agent 调用暂停（工具） | Agent 调用暂停（文字） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `running` | 计时、轮询；超时无动作后进入 reminding（不产生 error） | ✓ 重置计时 | ✓ 重置计时 | ✓ 按命令处理 | — | ✓ 重置提醒计数 | — | ✓ 进入 `paused` | ✓ 进入 `paused` |
| `reminding N/M` | 继续计时、轮询；只要仍处于超时状态就继续发送下一次 reminding，达到最大次数后进入 `sick` | ✓ 恢复 `running`、重置计时和提醒计数 | ✓ 恢复 `running`、重置计时和提醒计数 | ✓ 按命令处理 | — | ✓ 重置提醒计数（不重置计时） | — | ✓ 进入 `paused` | ✓ 进入 `paused` |
| `paused` | 不计时、不提醒；仍轮询 Session 是否存在；超时宽限期后仍可能被移除 | ✓ 恢复 `running` | ✓ 恢复 `running` | ✓ 按命令处理 | — | — | — | — 保持 `paused` | — 保持 `paused` |
| `subsession_running` | 不计时、不提醒；检查是否仍有 running 子 Session；全部结束后恢复 `running` | — | — | ✓ 按命令处理 | — | — | — | — 保持此状态 | — 保持此状态 |
| `error` | 不计时、不提醒；持续轮询，Central 轮询成功后恢复 `running` | ✓ 恢复 `running` | ✓ 恢复 `running` | ✓ 按命令处理 | — | — | — | — 保持 `error` | — 保持 `error` |
| `sick` | 不计时、不再提醒；持续轮询，Central 轮询成功后恢复 `running`；超时宽限期后仍可能被移除 | ✓ 恢复 `running` | ✓ 恢复 `running` | ✓ 按命令处理 | — | — | — | — 保持 `sick` | — 保持 `sick` |
| `deleted` | 不计时、不提醒；持续轮询，Central 重新找到后恢复 `running`；不会因 Session 活动恢复，也不会被移除 | — | — | — | — | — | — | — | — |
| `archived` | 不计时、不提醒；持续轮询，Central 确认解除归档后恢复 `running` | — | — | ✓ 按命令处理 | — | — | — | — 保持 `archived` | — 保持 `archived` |

用户输入文字或命令只能使 `paused`、`error`、`sick` 恢复为 `running`。Central 轮询成功可使 `error`、`sick`、`deleted`、`archived` 恢复为 `running`。`subsession_running` 只能由 Central 的 `发现 sub session finished` 恢复为 `running`，且必须在所有运行中的子 Session 均已结束后才会发生。`deleted` 不会因 Session 活动而恢复。Session 系统信息和普通 Agent 文本只记录日志，不重置计时、提醒或暂停状态。
