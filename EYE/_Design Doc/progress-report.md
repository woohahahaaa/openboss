# 进度汇报（boss_progress / 进度提醒）

状态：**设计中**（触发机制已实现一版，随时可调）
涉及侧：Center（扫描/提醒/存储）、插件 Eye（`boss_progress` 工具上报）、Web（倒计时渲染）。

## 1. 数据模型

会话节点（`sheet.Node`）上存放进度相关字段：

| 字段 | 含义 |
|---|---|
| `ProgressAnchorAt` | **提醒计时锚点**：10 分钟倒计时的起点。session 进表时初始化；每次汇报（任意字段组合，含 skip） / **成功发送进度提醒**都刷新 |
| `ProgressReportedAt` | 最近一次**含数字**汇报的 unix 秒（skip 报告清零）；控制进度条 / 倒计时的显隐与起点 |
| `ProgressPercent` | 最近一次汇报里 Agent 给出的完成度 0..100；指针：未传为 nil |
| `RemainingSeconds` | 最近一次汇报里 Agent 给出的剩余秒数；指针：未传为 nil |
| `ProgressSkipped` | true = 最近一次汇报为 skip（两字段都未传）：进度条消失，但计时照常刷新 |
| `ProgressPaused` | true = 已发送进度提醒、等待 Agent 答复：进度生长/倒计时冻结、显示「倒计时查询中」半透明，直到 Agent 下次汇报 |

随 sheet 持久化到 `~/.openboss/sheet.json`，重启不丢。

## 2. 汇报入口与主会话门

- 只有**主会话**（`Parent == nil` 的根节点）产生进度：`OnBossProgress` 收到非根会话的 `boss_progress` 帧时**业务直接丢弃**——但入站活动日志仍会记录"收到了这次事件"。
- 子会话（subagent）不汇报、不展示进度。

## 2.5 字段组合语义（取代旧的 noProgress 单开关）

`boss_progress` 工具入参可以是 `progressPercent` / `remainingSeconds` 的任意组合；Center 根据两字段是否都缺失/单缺失来分支：

- **两个都给**：正常跟踪，进度条 + 倒计时都显示；`ProgressPercent >= 100` 自动 stop 并发中止。
- **只给 progressPercent**：进度条显示但**不含中层白带**（没有"按预估时长线性投影"那层），也没有倒计时。
- **只给 remainingSeconds**：**没有进度条**，只显示倒计时。
- **两个都不给**：等同于旧 `noProgress: true` 的 skip 语义——进度条与倒计时都隐藏，仅刷新 `ProgressAnchorAt` 让提醒计时重置；下一周期再来问。

中途切换：Agent 下一帧按实际掌握的数字补齐即可，Center 即时切换显示模型。

## 3. 进度提醒（触发机制）

每 30 秒扫描一次根会话，全部满足才发送提醒（`send.message`，type=`reminder`，内容=渲染后的进度汇报提示语）：

1. 状态为 `working` **或** `subsession_working` —— 发送瞬间再查；
2. `ProgressAnchorAt != 0` 且 `now - ProgressAnchorAt >= 间隔`。**锚点进表即初始化**，所以从未汇报的会话也会在被问之列；
3. **发送成功**（SendRemind 无错）的同一刻刷新锚点并置 `ProgressPaused=true` —— "决定发送那一刻"重新计时 10 分钟，且界面进入「倒计时查询中」。

- 只有两个事件刷新锚点：①Agent 调用 `boss_progress`（任意字段组合，含 skip）②进度提醒**成功发送**（无需回执确认）。
- 间隔 = 配置字段 **`progressReportRemindMin`**（默认 **10 分钟**，可改）。
- 最短等待时间取 `min(提醒间隔, RemainingSeconds)`，但只在 `ProgressPercent != nil && RemainingSeconds != nil` 时生效（只有完整报告才信赖 Agent 的预估）。
- 全局监控关闭时不发送；无上限次数（不会触发 abort）。

## 4. 展示与倒计时（Web 侧）

客户端每秒重渲染时计算（服务端不逐秒递减）。

**进度条结构（最多三层）**：

| 层 | 出现条件 | 语义 |
|---|---|---|
| 顶层 | `ProgressPercent != nil` | Agent 最近汇报的真实完成度（如 10%）。固定不变，直到下次汇报 |
| 中层 | `RemainingSeconds != nil` | 按预估时长线性投影：`报告进度 + (100−报告进度) × 已过时间 ÷ 预估剩余时长`；每秒生长，封顶 100% |
| 底层 | 永远 | 100% 背景 |

- 顶层 + 中层同时存在时两者共用点阵（顶层实色 + 中层半透明 + 底层淡色），三层叠合呈现。
- **只剩一个数字时只渲染对应的一层**：只有完成度 → 只有顶层、没有中层与倒计时；只有剩余秒数 → 没有进度条，只剩倒计时。
- 汇报瞬间：可渲染的两层通过 **0.5s 动效**弹到新值（变长变短都弹），倒计时立即更新（`预估剩余时间 MM:SS`，秒级跳动）。
- skip：收到瞬间进度条+倒计时**直接消失**。

**暂停态（进度提醒等待回复）**：

| 阶段 | 表现 |
|---|---|
| 系统触发进度提醒的那一瞬间 | 中层**停止生长**、整体 **50% 透明度**、倒计时改显示「**倒计时查询中**」（不显示数字） |
| 直到 Agent 下次汇报 | 显示新时间；半透明 0.5s 恢复全透；两层进度弹到新值并恢复生长 |

**倒计时归零**：停止在 0、变灰（over）。显示条件：`RemainingSeconds != nil` 且未 skipped。没有完成度时，倒计时正常显示。

## 5. 提示语

- 进度汇报提示语（配置字段 `progressReportText`）沿用监工提示语的 `[openboss]` 风格，**开头必须先声明"这是进度汇报提醒、请继续主要工作、顺带汇报"**，防止 Agent 收到后停下主任务。
- 占位符：`%progressReportRemindMin`（提醒间隔分钟，对应配置 `progressReportRemindMin`；旧名 `%min`）、`%progressPercent`（上次真实进度，对应 sheet 字段 `progressPercent`；从未汇报显示 `--`；旧名 `%last_pct`）、`%progressReportedAt`（上次汇报时刻 HH:MM，对应 sheet 字段 `progressReportedAt`；从未汇报显示 not reported yet；旧名 `%last_at`）、`%currentTime`（当前时刻 HH:MM；旧名 `%now`）。
- 系统设置 → 提示语 → 「进度汇报提示语」tab 可编辑；「恢复默认」独立恢复该字段。

## 6. 待定 / 后续

- 提醒后仍无汇报时是否升级（如连续 N 次后中止）——当前无上限。
- 暂停态的重复提醒节奏（锚点在每次发送后重置，目前是每 10 分钟问一次直到答复）。
- 20 分钟冻结阈值是否配置化。
- 汇报完成后（100%/0）是否自动清除进度展示。