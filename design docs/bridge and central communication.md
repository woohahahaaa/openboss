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