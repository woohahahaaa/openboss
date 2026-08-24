# 典型错误：Session 标题依赖慢查询 / 请求响应被静默丢弃

> 项目：WOGO Central 会话监控
> 日期：2026-08-24
> 类型：分布式监控设计错误（请求-响应错配 + 事件/轮询职责错位）

## 现象

Central UI 的 session 列表里，session name 一直为空；轮询日志大量 `context deadline exceeded`（曾经累积 2.4W 条）；一个新 agent（agent 输出）表现为 error 但实际在活动。

## 根因（三层叠加）

1. **Central 响应匹配 bug（直接原因）**
   `resolve()` 要求 `pending.conn == c`，但 `requestTo()` 广播路径注册 pending 时 `conn` 是 nil（从未填）→ **所有响应都被静默丢弃** → Central 永远超时。
   - 这是多进程改造（`resolve` 加精确 conn 守卫）时漏改的：广播路径没有"目标 conn"可以填，却被要求精确相等。
   - 旧架构里 getSession **从未成功过**——旧时代标题显示靠 Reconcile（listSessions）绕过了这条链路。

2. **并发放大器（放大镜）**
   - Poll 默认 40 并发、bridge 不限流，opencode 侧对每个 session 的 get 处理（加上 opencode 自身在 session 创建后后台用 `agent=title`、经 LLM 生成标题的负载）→ 排队请求撞 10s 超时。

3. **事件/轮询职责错位（设计层）**
   - 标题本来是**会话事实**（opencode 在 session 创建后后台用 `agent=title` 生成），却放在轮询链路上拉取（每个 session 一次慢查询）；正确做法是随 `session.created/updated` 事件里自带的 `Session.info.title` 推送。

## 修复

- `wsserver.resolve()`：`pending.conn == nil` 时跳过 conn 精确匹配（`isSelectedConn` 仍是真守卫）。
- Central poll：并发 40→10、超时 10→20s。
- bridge getSession：去掉每次 messages 慢查询（标题不再靠它）。
- bridge `session.created/updated` → 转发 `event.session_info`（标题），Central `OnSessionInfo` → `UpdateSessionName`。
- 进表/轮询架构改为：事件驱动进表、轮询只做存活/状态验证。

## 验证

- Central 默认 10s 轮询下，getSession 返回标题成功（日志实证），name 正常显示。
- 事件链路实测：4 个 session 名称通过事件到达（含其它 workspace 的会话、新会话默认标题）。

## 经验教训

1. **request/response 广播：**同时发给多副本的请求，响应匹配不能要求 `pending.conn` 精确相等（nil = 广播）。要么为每个接收者填 conn 并只接受选中者，要么保持 conn 可空并用请求 ID + 选中检查。
2. **并发必须对慢上游限流**：默认 40 并发对"偶尔 LLM 在路径上"的上游就是自爆。给 poll 并发设上限 + 超时留余量。
3. **事实数据走事件，不要走轮询**：标题/模型/触发器等是"事实"，随事件推；轮询只做"还在不在/健康状态"。
4. **删除靠 list 全量掩盖断链**：清理全量同步后要立刻验证每一条剩下的订阅（getSession）是通的——之前它一直是断的，只是被 list 掩盖。