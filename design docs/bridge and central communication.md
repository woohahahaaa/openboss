# Bridge 插件设计逻辑

## 一、Bridge 获取的信息

### 1. Agent / Bridge 常态信息

- Agent 软件名称与版本
- Bridge 实例 ID 与版本
- Bridge PID、Agent 宿主进程 PID、启动时间
- Directory / Worktree

### 2. Session 快照信息

- Session ID
- Session 语义化名称
- Parent ID / 子 Session 关系
- 使用的模型
- 查询结果：`found`、`not_found`、`error`
- 是否归档：`archived: true/false`

Bridge 只负责从不同 Agent 获取这些事实并转换成统一格式。`running`、`archived`、`deleted` 等监控状态由 Central 判定。

## 二、Bridge 捕获的公共事件

Agent 的原始 Hook 事件不能直接上传。Bridge 先将其翻译成与 Central 约定的公共事件：

1. 用户发送文字 → `user.text`
2. 用户输入命令 → `user.command`
3. Agent 输出文字 → `agent.text`
4. Agent 调用普通工具 → `agent.tool`
5. 用户或 Agent 请求暂停 → `pause.requested`
6. Session 被中断 → `session.aborted`
7. Session 一轮运行结束、等待输入 → `session.idle`
8. Session 被删除 → `session.deleted`
9. Session 归档状态变化 → `session.archive_changed`

每个公共事件至少携带：

```text
eventType
sessionID
timestamp
directory
parentID / ancestors（如果存在）
```

## 三、Central 与 Bridge 的三条通信链路

### 1. Hook 主动上报：立即发生

```text
Agent Hook 被触发
→ Bridge 获取原始事件
→ Bridge 翻译成公共事件
→ 立即发送给 Central
→ Central 更新记录并决定如何处理
```

它不等待轮询。用户消息、Agent 输出、工具调用、abort 等都是这条链路。

### 2. Central 定时轮询：默认每 30 秒

```text
Central 定时发出查询命令
→ Bridge 收到命令
→ Bridge 向 Agent 查询 Session
→ Bridge 返回统一的 Session 快照
→ Central 判断 found / not_found / archived 等状态
```

轮询用于确认 Session 是否仍然存在、是否归档、名称和模型是否变化等。Central 不直接访问 Agent。

### 3. Central 下发动作命令：立即发生

```text
Central 作出决定
→ 立即向 Bridge 下发命令
→ Bridge 调用 Agent 的接口
→ Bridge 返回执行结果
```

动作包括：

- `remind`：注入提醒消息
- `abort`：中断 Session
- `prompt`：发送消息
- 其他改变 Session 或 Agent 进程状态的命令

这些动作**不需要等待下一次轮询**。

## 四、安静阈值与提醒时机

当前逻辑是：

```text
每次轮询
→ Central 计算 Session 的安静时间
→ 发现达到阈值
→ 立即加入提醒队列并唤醒队列
→ Central 立即向 Bridge 发送 remind
```

所以它不是"达到阈值后，再等下一次轮询才提醒"。它会在本次轮询发现后立即提醒。

但因为安静时间目前是在轮询时检查，发现时间最多可能比真实阈值晚一个轮询周期。例如默认每 30 秒轮询，最多可能晚约 30 秒。

如果要求精确到达阈值就马上提醒，可以让 Central 根据 `LastValidAt + QuietSeconds` 建立独立计时器。这样轮询只负责校验 Session 状态，提醒计时不依赖轮询。

## 五、最终设计原则

1. Bridge 获取并翻译事实，不负责业务决策。
2. Central 定时命令 Bridge 查询 Session 快照。
3. Agent Hook 事件由 Bridge 实时翻译并主动上报。
4. 所有改变 Session 或 Agent 进程的动作都由 Central 下令。
5. Central 作出动作决定后立即下发，不等待下一轮轮询。

## 六、进程选择、Bridge 分组与 Activity Sheet

多个 Bridge 可以同时保持连接。连接状态和遥测信息仍然可以上报，用于展示连接、版本、PID、启动时间等事实，但这不等于该 Bridge 正在参与 Central 的监控通信。

Central 对每个 `agent + location` 分组只保留一个用户确认的选中进程：

- `local` 分组只有一个选中的 PID。
- LAN 分组按 Bridge 的来源 LAN IP 划分。当前实现只依据来源 IP 做分组，不表示 Bridge 之间已经具备完整的 LAN 传输能力。
- 同一分组内可以有多个已连接 Bridge，但只有选中 PID 对应的 Bridge 才参与 Central 的监控。
- 未选中的 Bridge 保持连接，却不会收到 Central 的 `poll`、`list`、`status`、`remind`、`abort` 或 `prompt`；它主动上报的监控活动也会被忽略。连接和遥测仍与活动监控明确区分。

进程切换必须由用户确认 `agent`、`location` 和 `PID`。切换 local 分组的 PID 时，多个进程不会各自拥有一份 Activity Sheet，而是共用一份按 Session ID 索引的 Session Activity Sheet：

1. 新选中进程完成一次 Session 对账后，同 ID 的 Session 合并并替换为新进程的事实。
2. 新进程独有的 Session 出现在同一份 Sheet 中。
3. 旧进程独有的 Session 只有在新选中进程完成对账后，才标记为 `deleted`。

这样可以避免多个 Bridge 连接到共享的 OpenCode Session 数据库时重复生成相同 Session，也能避免切换到只返回已归档 Session 的进程后，旧列表继续被错误保留为当前活动列表。

## 七、Bridge 如何将自己发的内容和用户发的内容进行有效区分

### 背景

Central 通过 `remind` 命令提醒某个 Session 时，Bridge 必须把提醒文字以一条**用户角色**的消息注入会话（Agent 的 SDK 只允许以用户消息触发模型应答，这是硬限制）。这条注入消息因而也会触发"用户发送消息"类事件，如果被原样上报，Central 会把它当成真实用户消息 → 重置提醒计数、重置计时，导致提醒次数永远攒不上去。

因此 Bridge 必须能区分：**某条用户消息，是它自己刚注入的提醒回声，还是用户真的打的字。** 该能力是每个 Bridge 的标配职责，实现规则统一如下。

### 规则总览

每个 Session 维护**一个**核验任务（单槽）：

- **任务唯一**：任意时刻每个 Session 最多只有一个核验任务，不会堆积成多个。
- **内容更新**：新来的核验任务（每次新的 `remind`）用新文字**覆盖**旧任务；旧的未完成核对的内容被丢弃。
- **状态保持**：核验任务**只被"精确匹配"清除**。其他任何情况——包括用户发来不匹配的消息、中间有事件丢失、Session 空闲——都不清除它。等下一次 `remind` 到来时它会正常被新内容覆盖。

### 核对规则（针对"下一条用户消息"）

当一条用户消息产生时，Bridge 只核对其**整段文本**是否与核验任务中的提醒文字**完全相等**：

- **精确相等** → 这是 Bridge 自己注入的提醒回声 → 该消息的"用户消息"事件**不上报**（不当作 user.text，不触发任何 Central 侧动作），任务清除。
- **不相等** → 这是真实用户消息 → 正常上报 user.text，任务**保留**（继续等待可能是回声的那条）。

不需要逐条核验：没有核验任务时，所有用户消息直接放行，不做任何比较。

### 事件顺序的处理（关键）

Agent 的一条用户消息会产生两类事件，顺序**不保证**：

1. 消息事件（相当于 `message.updated`，携带消息 ID 与角色 user，**不保证携带正文**）
2. 内容事件（相当于 `message.part.updated`，文本片段，携带消息 ID 与正文）

核对必须基于**正文**，所以：

- **内容事件先到**：直接用正文与任务文字比较。命中 → 记录"该消息 ID 是回声"；之后同 ID 的消息事件到达时据此吞掉。未命中 → 记录"该消息 ID 是真实用户消息"；之后同 ID 的消息事件正常上报。
- **消息事件先到**：该消息的上报**挂起**，等待其内容事件。内容事件到达后（真实用户消息的内容必然出现）按上一条逻辑分类并**放行/吞掉**。挂起有安全上限（默认 2 秒）：到期内容仍未出现（极罕见的空消息等），按真实用户消息放行。

### 为什么这样可靠

- 不依赖 Agent 是否给注入消息打"合成"标记——只依赖两个任何 Agent 都保证的事实：注入的正文必然出现在会话里、每条消息有唯一 ID。
- 不依赖"发提醒后 N 秒内"这种时间猜测——挂起等待的是**事件本身**，不是计时赌运气；命中与否由正文精确相等决定。
- 挂起只发生在"有核验任务的 Session 出现新用户消息"这一刻，且由内容事件即时解决，不耗费持续资源。

### 已知边界（文档化，不视为缺陷）

- 若提醒模板**不含计数类占位符**（如 `%cnt`），连续两次提醒的文字可能完全相同：第一次回声命中并清除任务后，第二次回声因任务已无而可能被当作真实用户消息。默认提醒模板含 `%cnt` 不受影响；自定义模板如需绝对可靠，应保留计数占位符。
- 回声若迟到到"任务已被新任务覆盖"之后，且文字与新任务不同，会被当作真实用户消息（旧的延迟回声）——极端场景，影响仅为一次多重置。
