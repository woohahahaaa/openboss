# Session Activity Sheet 状态机与运行日志

每条 Session 活动日志仅渲染五列：时间、发起方、动作、结果、状态。后端 `detail` 仅供内部使用，不渲染为 Activity Sheet 的列。

## 运行日志动作表

| 动作发起者 | 具体动作 | 结果 |
| --- | --- | --- |
| Session | Session 系统信息 | -- |
| Session | 用户输入文字 | -- |
| Session | 用户输入命令 | -- |
| Session | Agent 输出文字 | -- |
| Session | Agent 调用工具 | -- |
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
| 正在提醒 | `reminding` | `reminderCount/reminderLimit`，例如 `1/5` |
| 系统异常 | `error` | -- |
| 提醒次数已用尽 | `sick` | -- |
| 已删除 | `deleted` | -- |

Session 发起的动作只有在 Central 已收到后才会记录，因此结果为 `--`。Central 发起的查询和发送操作必须记录实际结果。每条日志记录完成后都要快照 Central Activity Sheet 中该 Session 的当前状态。

`发现 sub session finished` 只在父 Session 已因 `发现 sub session running` 进入 `subsession_running`，且随后所有运行中的子 Session 均已结束时记录；它会将父 Session 恢复为 `running`。

## 状态处理与动作影响

`✓` 表示该动作会触发此状态对应的处理或恢复；`—` 表示只写入运行日志，不改变状态。

| Session Activity Sheet 状态 | Central 在此状态下做什么 | 用户输入文字 | 用户输入命令 | 用户调用 WOGO 命令 | Session 系统信息 | Agent 调用工具（非 WOGO） | Agent 输出文字（非 WOGO 暂停） | Agent 调用暂停（工具） | Agent 调用暂停（文字） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `running` | 计时、轮询；超时无动作后发送 reminding | ✓ 重置计时 | ✓ 重置计时 | ✓ 按命令处理 | — | ✓ 重置提醒计数 | — | ✓ 进入 `paused` | ✓ 进入 `paused` |
| `reminding N/M` | 继续计时、轮询；再次超时则发送下一次 reminding；达到最大次数后进入 `sick` | ✓ 保持 `reminding`、重置计时和提醒计数 | ✓ 保持 `reminding`、重置计时和提醒计数 | ✓ 按命令处理 | — | ✓ 重置提醒计数 | — | ✓ 进入 `paused` | ✓ 进入 `paused` |
| `paused` | 不计时、不提醒；仍轮询 Session 是否存在 | ✓ 恢复 `running` | ✓ 恢复 `running` | ✓ 按命令处理 | — | — | — | — 保持 `paused` | — 保持 `paused` |
| `subsession_running` | 不计时、不提醒；检查是否仍有 running 子 Session；全部结束后恢复 `running` | — | — | ✓ 按命令处理 | — | — | — | — 保持此状态 | — 保持此状态 |
| `error` | 不计时、不提醒；持续轮询，Central 轮询成功后恢复 `running` | ✓ 恢复 `running` | ✓ 恢复 `running` | ✓ 按命令处理 | — | — | — | — 保持 `error` | — 保持 `error` |
| `sick` | 不计时、不再提醒；持续轮询，Central 轮询成功后恢复 `running` | ✓ 恢复 `running` | ✓ 恢复 `running` | ✓ 按命令处理 | — | — | — | — 保持 `sick` | — 保持 `sick` |
| `deleted` | 不计时、不提醒；持续轮询，Central 轮询成功后恢复 `running` | — | — | — | — | — | — | — | — |

用户输入文字或命令只能使 `paused`、`error`、`sick` 恢复为 `running`。Central 轮询成功可使 `error`、`sick`、`deleted` 恢复为 `running`。`subsession_running` 只能由 Central 的 `发现 sub session finished` 恢复为 `running`，且必须在所有运行中的子 Session 均已结束后才会发生。`deleted` 不会因 Session 活动而恢复。Session 系统信息和普通 Agent 文本只记录日志，不重置计时、提醒或暂停状态。
