# Session Activity Sheet 处理逻辑

每次拿到一个 session 的信息（含 sessionID、host、project、名字等），先识别动作类型（switch），再去表里查当前状态，按"状态 × 动作"判断要改哪些字段、是否回发插件。

---

## Case 1：用户输入文字

```
用户输入文字
└─ 查表 → 当前状态？
   ├─ running
   │   ├─ LastValidAt ← now
   │   ├─ LastActivityAgo ← 0
   │   └─ ReminderedCount ← 0
   ├─ stopped / remind_failed / sick / error / deleted
   │   ├─ State ← running
   │   ├─ StoppedAt ← 0
   │   ├─ SickAt ← 0
   │   ├─ LastValidAt ← now
   │   ├─ LastActivityAgo ← 0
   │   ├─ ReminderedCount ← 0
   │   └─ LastQueryStatus ← "ok"
   ├─ archived
   │   ├─ ReminderedCount ← 0
   │   └─ 其余不改（只靠轮询恢复）
   └─ subsession_running
       ├─ LastValidAt ← now
       ├─ LastActivityAgo ← 0
       └─ ReminderedCount ← 0
```

回发插件：无

---

## Case 2：调用 boss 工具（用户 /boss 命令 或 Agent 调用 boss 工具，合并）

```
调用 boss 工具
├─ boss 设置安静阈值（/boss N 或 boss_quiet）
│  └─ 查表 → 当前状态？
│     └─ 任意状态
│        ├─ QuietSeconds ← N×60
│        ├─ ReminderedCount ← 0
│        └─ 不回发
├─ boss 停止（/boss stop 或 boss_stop）
│  └─ 查表 → 当前状态？
│     └─ 任意状态
│        ├─ State ← stopped
│        ├─ StoppedAt ← now
│        ├─ ReminderedCount ← 0
│        └─ 回发：abort 帧给插件
└─ boss 进度上报（boss_progress）
   └─ 查表 → 当前状态？
      ├─ 非 root session → 不处理
      └─ root session
         ├─ ProgressPercent ← 上报值
         ├─ RemainingSeconds ← 上报值
         ├─ ProgressReportedAt ← now
         ├─ ProgressAnchorAt ← now
         ├─ ReminderedCount ← 0
         └─ 若 percent ≥ 100
            ├─ State ← stopped
            ├─ StoppedAt ← now
            └─ 回发：abort 帧给插件
```

---

## Case 3：Agent 调用其他工具（非 boss 工具）

```
Agent 调用其他工具
└─ 查表 → 当前状态？
   ├─ running
   │   └─ ReminderedCount ← 0
   ├─ stopped / remind_failed / sick / error / deleted
   │   ├─ State ← running
   │   ├─ StoppedAt ← 0
   │   ├─ SickAt ← 0
   │   ├─ ReminderedCount ← 0
   │   └─ LastQueryStatus ← "ok"
   ├─ archived
   │   ├─ ReminderedCount ← 0
   │   └─ 其余不改
   └─ subsession_running
       └─ ReminderedCount ← 0
```

回发插件：无

---

## Case 4：Agent 输出文字

```
Agent 输出文字
└─ 查表 → 当前状态？
   └─ 任意状态
      ├─ 只写活动日志
      └─ 不改任何字段，不回发
```

---

## Case 5：session 主动停止 / 中止 / 删除 / 空闲

```
session 主动停止（stop / abort）
└─ 查表 → 当前状态？
   ├─ running
   │   ├─ State ← stopped
   │   ├─ StoppedAt ← now
   │   └─ 回发：abort 帧给插件
   ├─ stopped
   │   ├─ StoppedAt 保持
   │   └─ 回发：abort 帧给插件
   ├─ sick
   │   ├─ SickAt 保持
   │   ├─ StoppedAt ← 0
   │   └─ 回发：abort 帧给插件
   └─ 其他终态
      ├─ State ← stopped
      ├─ StoppedAt ← now
      └─ 回发：abort 帧给插件

插件报 deleted
└─ 查表 → 当前状态？
   └─ 任意状态
      ├─ State ← deleted
      └─ 不回发

session 空闲（idle）
└─ 查表 → 当前状态？
   └─ 任意状态
      ├─ 只触发提醒资格重评估
      └─ 不改任何字段，不回发
```

---

## Case 6：Center 轮询检测到超时无动静

```
Center 轮询
└─ 查表 → 每个 session 的当前状态？
   ├─ 查询成功（session 存在）
   │   ├─ error / sick / deleted / archived
   │   │   ├─ State ← running
   │   │   ├─ StoppedAt ← 0
   │   │   └─ SickAt ← 0
   │   ├─ running
   │   │   ├─ LastQueryStatus ← "ok"
   │   │   ├─ NotFoundStreak ← 0
   │   │   ├─ NotFoundStreakAt ← 0
   │   │   └─ 有变化时刷新 SessionName / Model / Project
   │   └─ stopped / remind_failed
   │      └─ LastQueryStatus ← "ok"（不复活）
   ├─ 查询超时
   │   └─ running
   │      ├─ State ← error
   │      └─ LastQueryStatus ← "error"
   ├─ not_found（连续）
   │   ├─ NotFoundStreak ← +1
   │   ├─ LastQueryStatus ← "not_found"
   │   ├─ 若 NotFoundStreakAt == 0 → NotFoundStreakAt ← now
   │   └─ streak ≥ 3 且 跨 ≥ 3 秒
   │      └─ State ← deleted
   └─ archived = true
      ├─ State ← archived
      └─ LastQueryStatus ← "archived"
   （以上都不回发插件）
```

轮询完后遍历每个 session 评估提醒资格：

```
评估提醒资格
└─ 查表 → 当前状态？
   ├─ running + LastActivityAgo ≥ QuietSeconds
   │         + 无 live 子节点 + Frozen = false
   │         + ReminderedCount < ReminderLimit
   │         + 距 LastRemindedAt 已过 QuietSeconds
   │   └─ 入队 → 发提醒
   │      ├─ ReminderedCount ← +1
   │      ├─ LastRemindedAt ← now
   │      └─ 若 ReminderedCount = ReminderLimit
   │         ├─ State ← sick
   │         └─ SickAt ← now
   ├─ stopped / remind_failed / error / deleted / archived → 不入队
   ├─ subsession_running → 不入队
   └─ 终态 + LastValidAt 距今 ≥ StopGraceMin×60
      └─ 从表中删除该节点
```

---

## 字段说明

| 字段 | 含义 |
|---|---|
| State | 生命周期状态：running / stopped / sick / remind_failed / error / deleted / subsession_running / archived |
| LastValidAt | 最后一次确认活动的 unix 时间戳 |
| LastActivityAgo | 距上次活动的秒数 |
| StoppedAt | 进入 stopped 的时间戳 |
| SickAt | 进入 sick 的时间戳 |
| ReminderedCount | 已发送提醒次数 |
| LastRemindedAt | 上次成功发送提醒的时间戳 |
| LastQueryStatus | 最近轮询结果：ok / error / not_found / archived |
| NotFoundStreak | 连续 not_found 次数 |
| NotFoundStreakAt | not_found 计数起始时间戳 |
| QuietSeconds | 安静阈值（超过则提醒） |
| Frozen | 父节点有运行中子会话时冻结 |
| ProgressPercent | 进度百分比 |
| RemainingSeconds | 预估剩余时间 |
| ProgressReportedAt | 上次真实进度上报时间 |
| ProgressAnchorAt | 进度提醒时钟锚点 |
| ProgressSkipped | Agent 跳过进度上报 |
