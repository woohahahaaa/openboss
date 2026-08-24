# 典型错误：监控系统主动拉全量列表，导致历史/归档会话被拉进表

> 项目：WOGO（Central 会话监控）
> 日期：2026-08-24
> 类型：架构设计错误（数据入口语义错误）

## 现象

Central UI 的 opencode 分类下出现几十个 session（34 个），其中大量是：
- 用户已归档（archived）的会话，却显示为 running；
- 已经很久没有活动的历史会话；
- 大量 `subsession_running`（父会话被历史"子会话"冻结）；
- 提醒计时超过阈值还在 reminding。

Central 重启后表被清空，但几十秒内"大量 session 又回来了"，看起来像重启没有清空。

## 根因

**进表的数据入口语义错了**：Central 通过"主动拉取全量列表"来发现会话，而不是"事件驱动进表 + 只轮询表内已有内容"。

### 错误链路（改造前）

```
Poller 每 30 秒 pollOnce 开头：
  RequestSessionListInGroup()
  → bridge 收到 oc.session.list 请求
  → 调 opencode SDK client.session.list({directory})
  → opencode 返回该目录【全量 session 列表】
     （含 archived、含历史、不分页、不过滤）
  → ReconcileSessions(agent, sessions)
      ├ 对列表里每个 session 无条件 ensureLocked 进表
      ├ 完全忽略 session.Archived 标志
      └ 把 archived/deleted/error 状态一律复活成 running
```

同时 `/api/select`（切换进程）也会触发一次同样的全量拉取。

### 为什么会产生"几十个"

1. opencode 的 session store 按项目目录累积；一台机器上同一个 opencode 进程托管多个 workspace 的 bridge，每个 bridge 响应 list 都返回自己目录的全量 session。
2. Reconcile 无差别全量进表，还复活成 running。
3. Central 重启后内存表清空，但 30 秒内第一轮 poll 又把全量拉回 —— 看起来"没清空"。

### 为什么 archived 显示成 running

- Reconcile 忽略 `Archived` 标志，还把 `StateArchived → StateRunning` 复活；
- 单 session 轮询（get）拿到 archived 标志时又会 MarkArchived 标回去 → archived 在 running/archived 之间反复横跳；
- 复活成 running 的 archived 会话参与提醒逻辑 → 大量 running + reminding；
- 它们被视为 running child → 父会话被冻结成 subsession_running。

### 为什么回归测试没拦住

旧测试（`TestReconcileSessions*`）就是按"全量 reconcile"的错误语义写的，把错误行为固化成预期，测试全绿但行为是错的。

## 正确架构（修复后）

```
进表：  只有 bridge 事件（event.active 等 hook 推送）→ UpsertActive 进表
轮询：  Central 只对表内已有 session 逐个查询（验证是否还在 + 更新标题/模型）
状态：  轮询结果 → ok / not_found→deleted / 超时→error / archived→archived
清理：  deleted/error/archived 在 grace 5 分钟后 evict
```

- 删除了 poller 里的 `RequestSessionListInGroup + ReconcileSessions` 块；
- 删除了 `/api/select` 里的全量拉取 + Reconcile（顺带把切换延迟从 8.8s 降到秒回）；
- 删除了 `sheet.ReconcileSessions` 整个函数及其测试。

实测：重启 Central 后表为空；只有事件驱动的活跃会话进入（2 个）；历史/归档的 34 个不再出现。

## 经验教训

1. **监控系统的数据入口语义**：观察者不应该"主动拉全量"来发现被观察对象，而应该：
   - 被观察对象通过事件/推送告知自己存在（hook）；
   - 观察者只对**已知道的对象**做状态轮询验证。
   全量拉取会把"历史/归档/其他实例"的对象误当成"当前活跃"。

2. **状态机必须有明确的归档语义**：收到"archived"标志的对象绝不能被通用逻辑复活成 running。

3. **别用全量列表做增量同步**（reconcile/全量对账）：
   - 全量对账会把 A 实例的会话标记为 B 实例的 deleted（多实例场景互相覆盖）；
   - 全量对账在重启后立刻把历史拉回，破坏"重启清空"语义；
   - 事件驱动 + 按需验证 才是可收敛的模型。

4. **测试要锁"正确语义"，不是锁"现有实现"**：当测试是在为错误行为背书时，测试全绿恰恰是危险的。重构后应删除/重写这类测试。

5. **"看起来像"的 bug 要先问数据入口**：用户报"重启没清空/列表有历史"，先回答"数据是从哪进来的"——是事件推的，还是轮询拉的，还是全量同步的？入口错了，后面的过滤/清理都是打补丁。
