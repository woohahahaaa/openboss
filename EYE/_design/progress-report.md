# 进度汇报（boss_progress / 进度提醒）

状态：**设计中**（触发机制已实现一版，随时可调）
涉及侧：Central（扫描/提醒/存储）、插件 Eye（`boss_progress` 工具上报）、Web（倒计时渲染）。

## 1. 数据模型

会话节点（`sheet.Node`）上存放最近一次进度汇报：

| 字段 | 含义 |
|---|---|
| `ProgressReportedAt` | 最近一次 `boss_progress` 上报的 unix 秒 |
| `ProgressPercent` | 最近上报的完成度（0-100） |
| `RemainingSeconds` | 最近上报的预估剩余秒数 |
| `ProgressRemindedAt` | 最近一次进度提醒发送时刻；每次新汇报时重置为 0 |

三者随 sheet 持久化到 `~/.openboss/sheet.json`，重启不丢。

## 2. 汇报入口与主会话门

- 只有**主会话**（`Parent == nil` 的根节点）产生进度：`OnBossProgress` 收到非根会话的 `boss_progress` 帧时**直接丢弃**（不记录、不展示）。
- 子会话（subagent）不汇报、不展示进度。

## 3. 进度提醒（触发机制）

每 30 秒扫描一次根会话，全部满足才发送提醒（`send.message`，type=`reminder`，内容=渲染后的进度汇报提示语）：

1. 状态为 `running` **或** `subsession_running` —— 发送瞬间再查状态，不满足就不发；
2. 至少汇报过一次（`ProgressReportedAt != 0`）；
3. `now - ProgressReportedAt >= 提醒间隔`；
4. `ProgressRemindedAt == 0 || now - ProgressRemindedAt >= 提醒间隔`（10 分钟节奏）。

- 提醒间隔 = 配置字段 **`progressReportRemindMin`**（默认 **10 分钟**，可在系统设置 → 全局变量配置修改）。
- 发送成功后记录 `ProgressRemindedAt = now`；**新汇报会重置它**，节奏从新汇报重新起算。
- 提醒复用静默提醒的发送管线（`SendRemind`），suppressUntil = now + 间隔，插件侧去重与回声抑制行为一致。
- 全局监控开关关闭时不发送。
- 无上限次数（与静默提醒不同，进度提醒不会触发 abort）。

## 4. 展示与倒计时（Web 侧）

客户端每秒重渲染时计算（服务端不逐秒递减）：

```
remaining = 上报的 RemainingSeconds - (now - ProgressReportedAt)
```

| 条件 | 表现 |
|---|---|
| 倒计时未到 0 且汇报未超时 | 正常色：`running [████░░░░░░░░] 42% · 剩2时3分` |
| `remaining <= 0` | 停止在 0，进度段**变灰** |
| `now - ProgressReportedAt >= 20 分钟`（无新汇报） | 倒计时**冻结**在上报剩余 - 20 分钟处，整段**变灰** |

- 20 分钟超时阈值当前为硬编码常量（`PROGRESS_STALE_SEC = 1200`，Web 侧；服务端不感知）。如需配置化，把 `progressReportStaleMin` 加入 config.Fields 即可。

## 5. 提示语

- 进度汇报提示语（配置字段 `progressReportText`）沿用监工提示语的 `[openboss]` 风格，占位符 `%min` = 提醒间隔分钟数；发送时经 `ReminderText` 渲染。
- 系统设置 → 提示语 → 「进度汇报提示语」tab 可编辑；「恢复默认」独立恢复该字段。

## 6. 待定 / 后续

- 提醒后仍无汇报时是否升级（如连续 N 次后中止）——当前无上限。
- 20 分钟冻结阈值是否配置化。
- 汇报完成后（100%/0）是否自动清除进度展示。