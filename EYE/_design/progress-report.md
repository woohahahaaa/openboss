# 进度汇报（boss_progress / 进度提醒）

状态：**设计中**（触发机制已实现一版，随时可调）
涉及侧：Central（扫描/提醒/存储）、插件 Eye（`boss_progress` 工具上报）、Web（倒计时渲染）。

## 1. 数据模型

会话节点（`sheet.Node`）上存放最近一次进度汇报：

| 字段 | 含义 |
|---|---|
| `ProgressReportedAt` | 最近一次**进度交互**的 unix 秒：真实汇报、noProgress 跳过汇报都会刷新它 |
| `ProgressPercent` | 最近上报的完成度（0-100）；noProgress 时清 0 |
| `RemainingSeconds` | 最近上报的预估剩余秒数；noProgress 时清 0 |
| `ProgressRemindedAt` | 最近一次进度提醒发送时刻；每次新交互（汇报/跳过/提醒）后重置为 0 |
| `ProgressSkipped` | true = 最近一次汇报为 noProgress（快速项目）：不渲染进度段，但提醒照常 |

三者随 sheet 持久化到 `~/.openboss/sheet.json`，重启不丢。

## 2. 汇报入口与主会话门

- 只有**主会话**（`Parent == nil` 的根节点）产生进度：`OnBossProgress` 收到非根会话的 `boss_progress` 帧时**直接丢弃**（不记录、不展示）。
- 子会话（subagent）不汇报、不展示进度。

## 2.5 noProgress（快速项目跳过跟踪）

- `boss_progress` 支持可选参数 `noProgress: true`：适用于不需要进度跟踪的快速/简单项目。
- 语义：**不算进度值**（清空 Percent/Remaining，标记 `ProgressSkipped`，界面上不渲染进度段），但**仍是一次进度交互**——`ProgressReportedAt` 重置为当前时刻，10 分钟倒计时照常重新起算。
- **提醒不会因 noProgress 跳过**：中央仍然每 10 分钟问一次"当前是否需要更新进度"；agent 若仍不需要，再次传 `noProgress: true` 即可（每次都刷新计时）。
- 中途改主意：传真实进度值（不带 noProgress）即恢复跟踪与展示。

## 3. 进度提醒（触发机制）

每 30 秒扫描一次根会话，全部满足才发送提醒（`send.message`，type=`reminder`，内容=渲染后的进度汇报提示语）：

1. 状态为 `running` **或** `subsession_running` —— 发送瞬间再查状态，不满足就不发；
2. 至少有过一次进度交互（`ProgressReportedAt != 0`）；
3. 两个时间节点都超过提醒间隔：`now - ProgressReportedAt >= 间隔` **且** `ProgressRemindedAt == 0 || now - ProgressRemindedAt >= 间隔`；
4. 等价语义：从**最近一次进度交互或提醒**起计时满 10 分钟即再次询问（noProgress 调用同样视为交互）。

- 提醒间隔 = 配置字段 **`progressReportRemindMin`**（默认 **10 分钟**，可在系统设置 → 全局变量配置修改）。
- 发送成功后记录 `ProgressRemindedAt = now`；**任何新交互（汇报/跳过）重置它**，节奏从该交互重新起算。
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
| 倒计时未到 0 且汇报未超时 | 正常色：`running [████░░░░░░░░] · 剩2时3分`（无百分比数字，进度条已表达比例） |
| `remaining <= 0` | 停止在 0，进度段**变灰** |
| `now - ProgressReportedAt >= 20 分钟`（无新交互） | 倒计时**冻结**在上报剩余 - 20 分钟处，整段**变灰** |
| `ProgressSkipped` | 不渲染进度段（快速项目） |

- 20 分钟超时阈值当前为硬编码常量（`PROGRESS_STALE_SEC = 1200`，Web 侧；服务端不感知）。如需配置化，把 `progressReportStaleMin` 加入 config.Fields 即可。

## 5. 提示语

- 进度汇报提示语（配置字段 `progressReportText`）沿用监工提示语的 `[openboss]` 风格，占位符 `%min` = 提醒间隔分钟数；发送时经 `ReminderText` 渲染。
- 系统设置 → 提示语 → 「进度汇报提示语」tab 可编辑；「恢复默认」独立恢复该字段。

## 6. 待定 / 后续

- 提醒后仍无汇报时是否升级（如连续 N 次后中止）——当前无上限。
- 20 分钟冻结阈值是否配置化。
- 汇报完成后（100%/0）是否自动清除进度展示。