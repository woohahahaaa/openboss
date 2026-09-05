# Debug Console 与会话详情日志设计逻辑

> 单一底账原则：**Debug Console 是系统全部事件的唯一记录**；会话详情日志不再单独记一套，而是从这条底账里按会话筛选出来，再经语义转发表呈现。

## 1. Debug Console = 全量底账

所有事件都进 Debug Console（`internal/debuglog`，文件 `debug.log.jsonl`）：

- **插件通信类（protocol class）**：入站帧（event.active / boss 工具 / ack / 心跳 / 注册…）、出站命令（send.message / abort / oc.session.get）、命令结果（成功/失败/超时/未找到/跳过）、版本门禁、连接建立/关闭。
- **Center 决策类（watchdog class）**：轮询结果、提醒入队/发送/中止/失败/跳过、进度提醒、宽限期超时移除、协议错误。
- **Center 派生业务事件**（旧操作记录里存在、但从未进入 debug 底账的事件）必须补齐写入，且**必须带完整归属**：`sessionID` + `hostID` + `agent` + `eyeID`：
  - 轮询 session 状态结果（`query_status` / poll）
  - 提醒发送、中止（含 `capability.unsupported` 等插件侧回复原因）
  - 进度 100% 自动 stop、子会话开始/结束、宽限期超时、OnError 派生的系统信息
  - 配对生命周期动作（claimed / switched / unpaired / reconnected…）
- **无会话归属的事件**（heartbeat、register/unregister、con.open/closed、version_gate、gate.denial）只属于"连接"不属于任何 session，不入会话视图，仅展示在全局 Console。

判断标准（用户规则）：**只要和某一个具体 session 相关的动作，Center 写入时必须带上 sessionID**（含远端 clientID 与 host 信息）。

## 2. 会话详情日志 = 筛选 + 语义转述

会话详情的日志不再维护独立的 activitylog 存储，而是：

1. **筛选**：按 `sessionID`（结合 hostID / agent / eyeID）从 debug 底账中筛出该会话的所有事件；
2. **语义转述**：每类事件经一张「事件类型 → 中文语义说明」转发表呈现（如 `send_abort` → 「Center 向 Session 发送终止请求」、`capability.unsupported` → 「Eye 不支持该命令（unsupported）」、普通 `capability.error` → 「Center 命令执行失败」）；
3. **输出**：按时间正序/倒序渲染成会话日志视图。

**上报标准（用户规则，2026-09-03 确认）**：插件只上传三类信息——
1. **用户是否有动作**（`event.active {user:true}`）；
2. **Agent 内部是否有动作**（assistant 回复消息、工具调用、会话开始、系统提示伴随事件——plain `event.active` 与 `tool:true`）；
3. **session 状态**（Center 主动轮询 `oc.session.get`，插件回 `oc.session`，对应 `watchdog.poll` 记录）。

**其他一律不上传**：无业务语义的中间态一律丢弃。已经落实的：
- opencode 的**文本分片级** `message.part.updated` 纯文本路径不再转发为 `event.active`（此前每个分片都发一条「会话活跃」，是刷屏主源；stop / boss 命令 / 工具完成等有语义的照常转发）；
- workbuddy 的 `message.part.delta/updated`、`session.status`（非 waiting）等中间态本就丢弃；
- openclaw 原生 hook 粒度即消息级，无分片刷屏。

转发表以后端静态映射表为准（如 `inbound_activity.go` 现有映射），前端只做展示不做语义推断。

**实现状态（2026-09-03 已落地；2026-09-05 更新）**：
- `/api/session/test/log` 已改为从 debug 底账按 `sessionID` 筛选（`sessionlog.go` 的 `sessionLogEntries`），每行经 `sessionLogAction` 转发表翻译，返回形状 `id/ts/origin/action/detail/result/state`（2026-09-05 起 action 含 unsupported 判定、新增 `detail` 字段透传），前端已同步（SessionTestEntry.detail）。
- Center 派生业务事件已补写进底账（kind=watchdog，新类型）：
  - `session.subsession.running` / `session.subsession.finished`（poller 子会话迁移）
  - `session.timeout_no_activity`（reminder 提醒回合首派发）
  - `session.auto_stopped`（进度 100% 自动 stop）
  - `session.activity_reset`（**活动计时清零**：真实用户消息把静默计时器归零时，记录清零前的已静默时长——「无输出时间：2分13秒→0秒（用户输入文字）」，秒级精度）
  - `session.paired_eye`（配对生命周期：claimed/switched/unpaired/disconnect/grace/reconnect/stale/takeover/replayed/routed/route_failed/hook_claimed/hook_rejected）
- `DebugEvent` 新增可选 `hostID` 字段：帧/命令/结果捕获点从 eye 注册信息填充；watchdog 类事件暂不填充（记为后续）。
- 会话日志的 `state` 列改为实时读取活动表当前状态（v1 简化：不再保留每条的历史状态快照）；"清空"按钮不再逐会话清空（统一日志只有全局清空）。

## 3. 时间精度

- 所有事件时间戳统一为 **Unix 毫秒**（`UnixMilli()`），展示格式 `HH:mm:ss.SSS`——同一秒内可能出现多笔操作，毫秒用于分辨先后顺序。
- **历史 bug（已修复）**：`AppendDecision` 曾漏写 `TS` 字段，导致全部 Center 决策事件 `ts=0`。前端把 epoch 0 渲染成本地时区 `08:00:00`（UTC+8），于是用户看到"晚上 9 点出现 08:00、连续四五条、颜色不同（watchdog 类样式）"。修复：补写时间戳 + 前端对 `ts<=0` 兜底显示 `—`。
## 4. 顺序保证与遗留

- **顺序保证（已修复）**：`commit` 在同一个锁内完成 ID 分配、落盘与广播，保证磁盘顺序 = 流顺序 = ID 顺序。此前落盘/广播在锁外，并发提交会乱序（磁盘里曾出现 id 回退 -1），前端"id 回退即清空缓冲区"的守卫被误触发，表现为 console 内容突然消失。
- **遗留**：`activitylog` 存储仍被旧写入方调用（reminder/poller/app 的 `recordActivity`），读路径已统一走 debug 底账后可择机移除写入方；watchdog 类事件补齐 hostID；历史状态快照按会话保留到 debug 事件 detail 中（v2 候选）。
