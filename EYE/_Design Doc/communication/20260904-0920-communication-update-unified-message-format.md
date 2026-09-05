# Communication Update — 统一消息格式(单向汇报)

> 本文件是 EYE → Center 上报协议的**新版规范**,替代旧的"多帧多 payload"设计。
> 配套旧档:`20260904-0920-eye-center-communication.md`(保留作参考)。
> 实施范围与迁移对照见文末。

## 一、设计原则

**不变的放外面(信封),变化的放里面(event),判别用 type,结果用 status。**
原来 25 种 type 各带一套顶层 payload 字段,现在统一收进一个信封 + `event{type, detail, status}`:

- 单向事件(事实)不带 status、不带 requestID;
- 有结果的事件(ack / error)必带 status;
- EYE 发起的、需要回执的任务(boss_stop)在 detail 里带 `requestID`,Center 回 `ack` 时在 detail 里带回同一个 `requestID`;
- 原 `event.session_info` 的标题更新不再单独成类型 —— 信封的 `sessionName` 字段天然覆盖;
- 原 `parentID` 语义并入 `detail.ancestors`(祖先链,父会话即第一个元素)。

## 二、新信封(所有 EYE → Center 消息)

```jsonc
{
  "time": 1720000000000,        // 必须，毫秒时间戳
  "host": "host-uuid",          // 必须，hostID（~/.openboss/host-id）
  "agentType": "opencode",      // 必须，opencode | chatgpt | openclaw | workbuddy
  "sessionID": "sess-abc",      // 可选，连接层消息留空
  "sessionName": "标题",        // 可选，获取不到留空
  "event": {
    "type": "user_text_input",  // 必须，枚举 19 种，见第三节
    "detail": { ... },          // 必须，结构化对象，按 type 变化
    "status": "success"         // 可选，ack/error 必带，纯事实不带
  }
}
```

字段约束:
- `time`/`host`/`agentType`/`event.type`/`event.detail` 五者必须非空,否则 Center 拒绝/丢弃;
- `sessionName` 是"展示标题",Center 用它刷新会话名(代替旧 `event.session_info`);
- `detail` 永远是对象;`heartbeat` 的 detail 为空对象 `{}`;
- `status` 枚举:`success` / `failure` / `timeout`。

## 三、type 总表(19 种)

### 连接层(3 种:sessionID 留空,不带 status)

| type | detail 字段 | 说明 |
|---|---|---|
| `register` | `name`(必,"EYE",门禁键)、`eyeInstanceID`(必)、`eyeID`(必)、`groupingMode`(必,by_host/by_process)、`eyeStartedAtMs`(必)、`version`(必,门禁)、`abilities`(必)、`token`、`directory`、`project`、`worktree`、`serverUrl` | 连接即发,连上后第一条;身份 + 版本门禁 + 鉴权 |
| `heartbeat` | 空对象 `{}` | 每 12 秒(workbuddy 不再自行加发一份,只留 manager 自带) |
| `unregister` | `reason`(可) | 退出时告别 |

### 会话与工具事件(13 种:必带 sessionID,不带 status)

| type | detail 字段 | 说明 |
|---|---|---|
| `user_text_input` | `model`(可)、`directory`(可)、`ancestors`(可) | 真实用户新消息 → 复活停止会话 + 重置提醒(旧 user:true 语义) |
| `user_command` | `command`(必)、`args`(可)、`directory`(可)、`ancestors`(可) | 用户斜杠/系统命令(旧 event.command) |
| `agent_text_output` | `model`(可)、`directory`(可) | Agent 输出文字(不含工具调用) |
| `agent_tool_call` | `toolName`(可)、`model`(可)、`directory`(可) | Agent 调用工具 → 重置提醒;toolName 为 boss/boss_stop/boss_progress 时豁免复活(旧 tool:true 语义) |
| `session_stop` | `directory`(可) | 旧 event.stop |
| `session_idle` | `directory`(可) | 旧 event.idle |
| `session_abort` | `directory`(可) | 旧 event.abort |
| `session_deleted` | `directory`(可) | 旧 event.deleted |
| `system_notice` | `directory`(可),notice 原文可放 detail 自由字段 | 旧 event.system_notice |
| `waiting_decision` | `decisionType`(可:authorize/question)、`skippable`(可)、`directory`(可) | 旧 event.waiting_decision |
| `boss_quiet` | `minutes`(必,1–1440)、`directory`(可) | 设静默阈值,无回执 |
| `boss_stop` | `requestID`(必,UUID)、`directory`(可)、`worktree`(可) | 停止会话 + 请求 Center abort Agent;Center 必须回 `ack`(taskType=boss_stop,带同一 requestID),EYE 端超时重试最多 4 次 |
| `boss_progress` | `progressPercent`(可)、`remainingSeconds`(可,两者都省=跳过追踪)、`directory`(可) | 上报进度,无回执 |

### 结果与诊断(3 种)

| type | sessionID | status | detail 字段 |
|---|---|---|---|
| `ack` | 可 | **必带** | `taskType`(必)、`requestID`(必,与请求一致)、任务返回数据:`session`/`sessions`/`status`(oc.* 系列)等。其中 `oc.session.get`/`oc.session.list` 返回的 `session` 对象含 `project` 字段,`project` = 该 agent 的项目/工作区/空间 ID,无该概念的 agent 填 `-1`。taskType 枚举:`send.message` `abort` `boss_stop` `oc.session.get` `oc.session.list` `oc.status.get` `oc.abort` `agent.md.set` `agent.md.check` |
| `debug` | 可 | 不带 | `source`(必)、`event`(必)、`kind`(必)、`detail`(自由文本≤500字,脱敏)、`durationMs`(可)。诊断通道,不带业务状态 |
| `error` | 可 | **必带(failure)** | `reason`(必,机器可读:`capability.unsupported`=能力不支持 / `capability.error`=执行失败)、`message`(可,人类可读)、`context`(可,能力描述)、`requestID`(可,命令信封 id 回传,Center 据此归因到会话)。错误/不支持回帧在信封层还会带 `sessionID`(取命令 payload 的 sessionID,如有) |

**19 种完整枚举**:
`register, heartbeat, unregister, user_text_input, user_command, agent_text_output, agent_tool_call, session_stop, session_idle, session_abort, session_deleted, system_notice, waiting_decision, boss_quiet, boss_stop, boss_progress, ack, debug, error`

### project 与 NO_PROJECT(会话归属维)

`project` 是会话的归属键,代表该 agent 当前的项目/工作区/空间 ID(opencode 为 workspace 目录、openclaw 为 workspace、workbuddy 为空间/project)。语义:

- 哨兵值 `NO_PROJECT = "-1"`:agent 对该会话没有"项目/工作区"概念(如默认聊天、全局工具类会话)时,`register` 与 ack 返回的 session 一律填 `-1`;Center 解读为"该会话无项目归属,不得被外部 workspace 抢占";
- **所有 agent 的 sub-function(session 查询:`oc.session.get` / `oc.session.list` / `oc.status.get`)都应把结果 session 的 `project` 字段回传**;无项目的 agent 填 `-1`;
- **Center 用它精确路由 `oc.session.get`**,把 poll 打到会话归属的那个 EYE,避免同一 host 多 workspace 并发时先到先得的广播把 live 会话误判为 `not_found` 并最终被标 `deleted`(见经验文档 `_Experience/20260904-1448-多workspace并发导致的误删会话-排查复盘与经验.md`)。

## 四、Center → EYE 命令(本轮保持不变)

Center 下发给 EYE 的命令**不迁移**,维持现有 `{type, id, ts, payload}` 信封,type 枚举不变:
`welcome, send.message, abort, agent.md.set, agent.md.check, oc.session.get, oc.session.list, oc.status.get, oc.abort`。
EYE 回复这些命令时,统一走新信封的 `ack`(taskType = 命令 type,requestID = 命令信封的 id)。命令 → taskType 一一对应,配对靠 requestID。

## 五、HTTP 钩子通道(chatgpt / workbuddy)同步迁移

`POST /api/eye/hook?agent=<name>` 的请求体改为**同一个新信封**(agentType 从 URL 参数校验,不信任 body);
`hook_event_name` 映射到新 type:
- `UserPromptSubmit` → `user_text_input`
- `PreToolUse` / `PostToolUse` / `PostToolUseFailure` → `agent_tool_call`(detail.toolName)
- `SessionStart` / `Stop` / `SubagentStop` → `agent_text_output`(hook 无更细粒度)
- `StopFailure` → `error`
- `SessionEnd` → `session_deleted`
- 其余 detail 字段(transcript_path、prompt、tool_input 等)一律塞进 detail 保留原文,不单独建模。
旧版 body 字段(`hook_event_name` 等)废弃。

> **hook 路径 host 兜底**:hook 脚本(chatgpt/workbuddy)从 agent 原生输入取 `hostID`,但 Codex/CodeBuddy 不提供该字段 → `host` 恒为空 → `env.Valid()` 400 拒绝。Center 的 hook handler 在校验前对 `host==""` 做 server-side 兜底:读 `~/.openboss/host-id` 填入,与 WS eye 的 `readOrCreateHostID()` 对齐。**hook 脚本如果未来能自己注入 host,center 侧兜底不会覆盖非空值。**

## 六、旧 → 新 迁移对照表

| 旧 type | 新 type | 变化要点 |
|---|---|---|
| register / heartbeat / unregister | 同名 | payload 整体挪进 detail;agent→信封 agentType;host→信封 host |
| event.active(user) | user_text_input | user 布尔 → type 判别 |
| event.active(tool) | agent_tool_call | tool 布尔 → type 判别 + detail.toolName |
| event.active(纯活跃) | agent_text_output | — |
| event.stop / idle / abort / deleted | session_stop / session_idle / session_abort / session_deleted | payload 一致,搬 detail |
| event.command | user_command | — |
| event.session_info | （删除） | title → 信封 sessionName |
| event.system_notice | system_notice | — |
| event.waiting_decision | waiting_decision | — |
| tool.boss | boss_quiet | — |
| tool.boss_stop | boss_stop | 新增 detail.requestID |
| tool.boss_progress | boss_progress | — |
| oc.session / oc.status / oc.aborted + 各类 *.ack | ack | 统一,taskType 区分 |
| debug.info | debug | 字段不变,搬 detail |
| error | error | — |

## 七、实施范围

1. **center**:`internal/protocol/protocol.go`(新信封 + detail 类型定义,保留旧 Center→EYE 信封)、`internal/wsserver/server.go`(入站解析路由)、`internal/wsserver/debug.go`(debuglog 类型映射)、`internal/app/app.go`(handleActive 等语义映射 + hook handler 新 body)、`internal/app/inbound_activity.go`、`internal/app/sessionlog.go`(会话日志文案)、`internal/debuglog/debuglog.go`、`web/src/components/pages/DebugConsolePage.tsx`(类型筛选与中文标签),全部相关 Go 测试。
2. **EYE/_source**(作为四插件的单源):
   - `protocol.ts`:新信封类型 + 19 种 type 常量;
   - `manager.ts`:register/heartbeat/unregister 构建改新信封;
   - `tools/boss-unified.ts`(boss_quiet/boss_progress 新帧 + boss_stop 带 requestID)、`tools/boss-stop.ts`(requestID 透传 + 新 ack 解析)。
3. **opencode**:`events.ts` 分类输出新 type、`openboss-EYE.ts` 构建 identity 适配(authToken 仍在 detail)。
4. **workbuddy**:`events.ts` 输出新 type、`openboss-EYE.ts` 移除自建心跳、hook 转换(`events.ts`/`openboss-EYE.ts` 钩子构造新信封)。
5. **chatgpt**:`openboss-EYE.ts`(`--hook` 转发构造新信封,`--mcp` 注册新信封)、hook session 语义映射走新 type。
6. **openclaw**:`openboss-EYE.ts` 注册新信封,`events.ts` 输出新 type。

> 迁移期间 Center 解析新信封;对旧格式帧直接拒绝(写 debuglog)以暴露遗漏,不留双格式兼容层。全部 Go 测试与四个插件的 bun test 必须通过。