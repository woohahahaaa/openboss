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
2. **语义转述**：每类事件经一张「事件类型 → 中文语义说明」转发表呈现（如 `send_abort` → 「Center 向 Session 发送终止请求」、`capability.unsupported` → 「插件不支持该操作（原因见详情）」）；
3. **输出**：按时间正序/倒序渲染成会话日志视图。

转发表以后端静态映射表为准（如 `inbound_activity.go` 现有映射），前端只做展示不做语义推断。

## 3. 时间精度

- 所有事件时间戳统一为 **Unix 毫秒**（`UnixMilli()`），展示格式 `HH:mm:ss.SSS`——同一秒内可能出现多笔操作，毫秒用于分辨先后顺序。
- **历史 bug（已修复）**：`AppendDecision` 曾漏写 `TS` 字段，导致全部 Center 决策事件 `ts=0`。前端把 epoch 0 渲染成本地时区 `08:00:00`（UTC+8），于是用户看到"晚上 9 点出现 08:00、连续四五条、颜色不同（watchdog 类样式）"。修复：补写时间戳 + 前端对 `ts<=0` 兜底显示 `—`。