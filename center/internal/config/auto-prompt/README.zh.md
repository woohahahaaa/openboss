# auto-prompt 中文定稿（对照用）

本目录下的英文 Markdown 是 Center 的提示词（agentmd / toolguide / reminder /
progress 实际注入，merged.md 备用；都编译进二进制，见 `auto_prompt.go` 的
`go:embed`）；本文件是它们的中文定稿，仅供对照阅读，**不参与 go:embed，不影响
运行时**。

统一术语映射：监工 supervising · 静默 quiet · 提醒 reminder · 旁注 side note ·
上报进度 report progress · 主线任务 main task。

---

## agentmd.md（常驻介绍）

```markdown
[openboss] OpenBoss 监工本会话

`boss` 工具：
- `boss({action:"progress", progressPercent?, remainingSeconds?})` —— 工作中每几分钟调一次。
- `boss({action:"stop"})` —— 任务完成，或卡在等用户。
- `boss({action:"quiet", minutes})` —— 仅用户要求时。

收到标注「不是打断」的消息，只需三选一：完成 → `progress` 100/0 再 `stop`；在干 → 继续，可选 `progress`；卡住 → `stop` 并说明原因。绝不因为一条提醒就停。

本块由 OpenBoss 自动维护，位于 [openboss]:start / [openboss]:end 指纹之间——不要手动编辑。
```

---

## toolguide.md（常驻详述）

```markdown
单一 OpenBoss 监工工具。用 `action` 参数选择要做的事。

## 一、使用方法

- action "stop"：告诉 OpenBoss Center 本会话（以及它派生的所有子会话）已完成，或在等用户输入。Center 会把该会话从活动表移除；每会话的阈值覆盖值保留，下次重建沿用同一个值。不带其他参数。无法调用工具时，可在对话里单独发一行 `boss_stop`（独占一行、大小写不敏感、不带其他文字）作为兜底。
- action "progress"：向 OpenBoss Center 上报你自己对当前任务进度的估计。长任务进行中主动上报，大约每几分钟一次，或估计有实质变化时上报。可选数值参数：progressPercent（0..100，任务完成度）与 remainingSeconds（剩余多少时间）；知道哪个就发哪个——只知道一个时只发那一个。不需要进度跟踪的快速/简单项目，可不带任何字段只发 action。任务完全完成时上报 100% / 剩余 0；估计保持保守——绝不虚报进度。
- action "quiet"：设置本会话的 OpenBoss 静默阈值（分钟）。通过 `minutes` 传入 [1, 1440] 的整数。覆盖值由 Center 持久化，并在下一轮静默窗口轮询时生效。

一般一次只调一个 action；任务完成时连调两个——先 `progress`（100% / 剩余 0），再 `stop`。参数不属于所选 action 时会被拒绝并报错。

## 二、检查机制

卡住可能来自当前任务、委派出去的子任务、一次工具调用，或一个被中断的上游请求。下结论之前先查现场：你上一次工具调用、你委派的子任务、你在等回话的上游请求，是否已经有回话。复用已有的有效工作；确认无法恢复之后再重做。

## 三、监控提醒

静默提醒与进度提醒都只是旁注，不是打断——请坚持你的主线任务。提醒里只给信号：多久没有真实进展，或这是第几次提醒。收到提醒后重读本说明并照它处理：
- 完成 → `progress`（100% / 剩余 0），然后 `stop`。
- 在干 → 不要停；继续（可先发一条 `progress` 更新）。
- 卡住 → 先按检查机制查现场；无法继续就 `stop` 并说明原因。

只有主会话上报进度；子会话不报。
```

---

## reminder.md（静默提醒，极简）

```markdown
[openboss]

这不是打断——请坚持你的主线任务，这只是一条旁注。

如果你正在等用户回答、或等用户做决定，那就继续等——这条消息不是你绕过用户继续推进的理由。等用户同样算阻塞：调 `boss({action:"stop"})`，OpenBoss 会先不再盯这个会话，等用户回话。

已经有 %quietSeconds 秒没有真实进展了（第 %reminderedCount/%reminderLimit 次提醒）。

- 完成 → `boss({action:"progress", progressPercent:100, remainingSeconds:0})`，然后 `boss({action:"stop"})`。
- 在干 → 继续；可选 `boss({action:"progress", ...})`。
- 卡住 → `boss({action:"stop"})` 并说明原因。
- 无法调用工具？单独发一行只含 `boss_stop`。
```

说明：静默通道只要继续干活（有工具调用）就自然解除，所以在干时上报是可选的。

---

## progress.md（进度提醒，极简）

```markdown
[openboss]

这不是打断——请坚持你的主线任务，这只是一条旁注。

如果你正在等用户回答、或等用户做决定，那就继续等——这条消息不是你绕过用户继续推进的理由。等用户同样算阻塞：调 `boss({action:"stop"})`，OpenBoss 会先不再盯这个会话，等用户回话。

已经有 %progressReportedAgo 没有进度汇报了（现在 %currentTime）。

- 完成 → `boss({action:"progress", progressPercent:100, remainingSeconds:0})`，然后 `boss({action:"stop"})`。
- 在干 → 现在补一次 `boss({action:"progress", ...})`，然后继续。
- 卡住 → `boss({action:"stop"})` 并说明原因。
- 无法调用工具？单独发一行只含 `boss_stop`。
```

说明：`%progressReportedAgo` 由 Go 渲染为**实际未上报时长**（`now − progressReportedAt`，
如 `for 23 minutes`）；从未上报时渲染为 `yet`，整句读作 "No progress report yet (now 14:03)."。

说明：`%reminderedCount`（及旧名 `%cnt`）是**显示口径**，从 1 起——渲染时用
sheet 字段 `reminderedCount` 的「已发次数 + 1」，首条提醒读 `1/10`；sheet 存储
的已发次数语义不变。
说明：进度通道不补报就会在下一轮再次触发，所以在干时必须真的调一次 `progress`。

---

## merged.md（监工 + 进度合并版，备用文案，暂无提醒通道发送）

```markdown
[openboss]

这不是打断——请坚持你的主线任务，这只是一条旁注。

如果你正在等用户回答、或等用户做决定，那就继续等——这条消息不是你绕过用户继续推进的理由。等用户同样算阻塞：调 `boss({action:"stop"})`，OpenBoss 会先不再盯这个会话，等用户回话。

已经有 %quietSeconds 秒没有真实进展了（第 %reminderedCount/%reminderLimit 次提醒）；已经 %progressReportedAgo 没有进度汇报了（现在 %currentTime）。

- 完成 → `boss({action:"progress", progressPercent:100, remainingSeconds:0})`，然后 `boss({action:"stop"})`。
- 在干 → 现在补一次 `boss({action:"progress", ...})`，然后继续。
- 卡住 → `boss({action:"stop"})` 并说明原因。
- 无法调用工具？单独发一行只含 `boss_stop`。
```

说明：把两份信号并成一句，两套变量同时出现；要让某条提醒通道发这条文案，发送时必须
同时提供静默上下文（quietSeconds / reminderedCount / reminderLimit）与进度上下文
（progressReportedAgo / currentTime）。并集里已缺上报是确定的，所以按进度通道处理——在干时要补报。
