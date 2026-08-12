# WOGO - 设计文档

> WOGO 是一个终端常驻程序（TUI 界面 + 后台 HTTP 服务），用于监控 Agent 软件（第一版只对接 OpenCode）中的会话活动状态，在会话超过指定时间无输出时通过 Bridge 插件发送提醒。

## 核心架构原则（先读这一段）

WOGO 严格分成两层，**绝不跨层通信**：

```
                ┌──────────────────────┐         ┌──────────────────────┐         ┌──────────────────────┐
                │     Central          │  WS     │     Bridge           │  插件   │   Agent 软件          │
                │   （产品逻辑）       │ ◄────► │  （协议翻译器）      │ ◄────► │  （OpenCode 等）     │
                └──────────────────────┘         └──────────────────────┘         └──────────────────────┘
                       ▲                                  │                                  ▲
                       │ 不直接调                         │ 不直接调                        │
                       │                                  │                                  │
                       └────────── 通过 Bridge 中转 ─────────────────────────────────────────┘
```

- **Central 只与 Bridge 通信**。它不知道也不关心下游 Agent 软件是什么、用什么语言、有没有官方插件 SDK。技术栈（Go / Python / Rust / 任何）完全可替换，中央跨平台能力 = 实现栈的跨平台能力。
- **Bridge 是对应 Agent 软件的官方插件**。它把 Agent 事件翻译成 WOGO 协议帧、把 Central 指令翻译成 Agent API 调用。**Bridge 的跨平台能力等于 Agent 插件 SDK 的跨平台能力**——只要 OpenCode 插件能在 macOS / Linux / Windows 跑，Bridge 就跟着跑，没有独立的"桥平台要求"。
- **通信链：`Central ⇄ Bridge ⇄ Agent 软件`**。Central 永远不调 Agent HTTP / SDK；Bridge 永远不读 ~/.wogo/、不维护 Session Activity Sheet、不渲染 TUI。
- **唯一例外：`install-bridge` 子命令**是 Central 自带的安装工具，用 `pgrep` / `kill` 重启 OpenCode，**仅 Unix 支持**。它是一次性 setup，不在常驻进程里，删掉它也不影响 Central runtime 跨平台。

新增 Agent 软件的对接工作 = 写一个新 Bridge 插件。Central 代码一行不动。

## 架构

```
                ┌──────────────────────────────────┐
                │      WOGO Central（TUI 后台进程）  │
                │                                  │
                │  - Session Activity Sheet        │
                │  - 用户自定义阈值表               │
                │  - 全局配置表                     │
                │  - HTTP 服务（localhost）         │
                │  - pollIntervalSec 轮询循环       │
                │  - 深度优先提醒队列               │
                │  - 实时 TUI 刷新                  │
                └──────────────────────────────────┘
                            ▲         │
                            │         │
              上报事件     │         │ 指令（提醒 / abort）
                            │         ▼
                ┌──────────────────────────────────┐
                │      Bridge 插件（OpenCode）      │
                │                                  │
                │  - 监听 OpenCode 事件             │
                │  - 注册 /wogo 斜杠命令            │
                │  - 转发到 Central / 执行 Central 指令│
                └──────────────────────────────────┘
                            ▲
                            │ OpenCode 事件
                            │
                ┌──────────────────────────────────┐
                │     OpenCode 会话（主 + 子）       │
                └──────────────────────────────────┘
```

第一版 Central 只接受一个语义名称为 `opencode` 的 Bridge 连接，不限制用户运行多少个 OpenCode 进程。如果 Central 检测到第二个 Bridge 注册，直接在 TUI 报错并暂停运行，由用户手动关掉多余的。

## 核心概念

- **Session Activity Sheet**：Central 维护的嵌套 JSON 结构，存储所有被监控会话。顶层是顶级会话，每行带 `children` 子会话数组（递归嵌套）。
- **阈值表（用户自定义）**：单独文件，存储用户通过 `/wogo N` 自定义的会话阈值，避免 pause 踢出后丢失。
- **全局配置表**：内存常量 + 配置文件，覆盖 `quietDefaultSec`、`reminderLimit`、`pollIntervalSec`。
- **会话树**：Sheet 本身就是树状结构，无需额外字段表达层级。

## Session Activity Sheet 结构

Sheet 是一个 JSON 对象数组，每个元素代表一个 session（含其子树）：

```json
[
  {
    "sessionID": "S1",
    "sessionName": "搭建网站",
    "quietSeconds": 300,
    "lastActivityAgo": 45,
    "reminderedCount": 0,
    "queryFailureCount": 0,
    "lastQueryStatus": "ok",
    "children": [
      {
        "sessionID": "S1-1",
        "sessionName": "实现前端",
        "quietSeconds": 300,
        "lastActivityAgo": 12,
        "reminderedCount": 0,
        "queryFailureCount": 0,
        "lastQueryStatus": "ok",
        "children": [
          {
            "sessionID": "S1-1-1",
            "sessionName": "实现按钮组件",
            "quietSeconds": 300,
            "lastActivityAgo": 120,
            "reminderedCount": 3,
            "queryFailureCount": 1,
            "lastQueryStatus": "not_found",
            "children": []
          }
        ]
      },
      {
        "sessionID": "S1-2",
        "sessionName": "实现后端",
        "quietSeconds": 300,
        "lastActivityAgo": 5,
        "reminderedCount": 0,
        "queryFailureCount": 0,
        "lastQueryStatus": "ok",
        "children": []
      }
    ]
  }
]
```

字段含义：

| 字段 | 含义 | 来源 |
|------|------|------|
| `sessionID` | OpenCode 会话 ID | 钩子 / Bridge 上报 |
| `sessionName` | 动态会话名称，仅用于 TUI 展示 | 成功查询 session 时更新 |
| `quietSeconds` | 当前会话的静默阈值（秒） | 新建时查阈值表，未命中用全局默认 |
| `lastActivityAgo` | 距上次活动的秒数 | 钩子清零，轮询累加 |
| `reminderedCount` | 已发送提醒次数 | 每次发提醒 +1，达 `reminderLimit` 触发 abort |
| `queryFailureCount` | 连续查询异常次数 | 查询异常 +1，成功时清零 |
| `lastQueryStatus` | 最近一次轮询结果或错误 | 每次查询后覆盖 |
| `children` | 直接子会话数组（同结构，递归嵌套） | 钩子建卡时挂载 |

注：父 / 子字段逻辑完全一致，不区分主子。

## 用户自定义阈值表

单独文件存储用户用 `/wogo N` 设置的自定义阈值。

**文件位置**：`~/.wogo/quiet-overrides.json`

**结构**：
```json
{
  "overrides": [
    { "sessionID": "S1-1-1", "quietSeconds": 180, "updatedAt": 1731302400 },
    { "sessionID": "S1", "quietSeconds": 600, "updatedAt": 1731302500 }
  ]
}
```

**清理规则**：
- 200 条是触发清理的容量阈值；2 天不是硬性过期时间
- 每次写入时按 `updatedAt` 倒序排序
- 仅当记录数超过 200 条时触发清理
- 从最旧且已超过 2 天的记录开始删除，直到记录数少于 200 条，或已经没有超过 2 天的记录

**与 Sheet 的关系**（三步流程）：
1. 新 session 进 Sheet → 查阈值表
   - 命中 → 用命中值覆盖 `quietSeconds`
   - 未命中 → 用全局 `quietDefaultSec`
2. 用户输入 `/wogo N` → 同时写入：
   - 阈值表（持久化）
   - Sheet 中该 session 的 `quietSeconds`（立即生效）
3. Sheet 中 session 被 pause 踢出 → 阈值表中的旧值仍然保留，下次该 session 重建时自动恢复

## 全局配置表

**文件位置**：`~/.wogo/config.json`

**结构**：
```json
{
  "quietDefaultSec": 300,
  "reminderLimit": 10,
  "pollIntervalSec": 30,
  "queryFailureLimit": 3,
  "port": 18799
}
```

启动时加载到内存常量，运行时直接读内存。修改配置文件后需重启生效（或后续支持热加载）。

字段含义：
- `quietDefaultSec`：默认静默阈值（秒），默认 300（5 分钟）
- `reminderLimit`：每个 session 最多提醒次数，默认 10
- `pollIntervalSec`：轮询间隔（秒），默认 30
- `queryFailureLimit`：连续查询异常多少次后移除 session，默认 3
- `port`：Central 监听端口（WebSocket），默认 18799；Central 与 Bridge 读取同一配置

## 会话层级关系

Sheet 顶层数组的每个元素都是顶级 session（OpenCode 中 `parentID` 为空的会话）。子会话通过 `children` 嵌套。JSON 结构本身就表达了层级，无需额外 `parentID` 或 `depth` 字段。

**建卡规则**（由钩子事件触发）：

当 Bridge 上报 `active` 事件携带 `(sessionID, parentID)`：
1. 在 Sheet 中查找该 `sessionID`
   - 不存在 → 递归向上查找 `parentID` 链，沿途所有不存在的 session 都建卡并挂父子关系，直到 `parentID` 为空（顶级）
   - 已存在 → 刷新时间、清提醒次数
2. 建卡时初始化字段：
   - `quietSeconds` = 查阈值表，未命中用 `quietDefaultSec`
   - `lastActivityAgo` = 0（刚建即视为刚活动）
   - `reminderedCount` = 0
   - `queryFailureCount` = 0
   - `lastQueryStatus` = "ok"
   - `children` = []

**示例**：

用户给顶级 S1 发消息 → Bridge 上报 `(S1, null)` → Sheet 建卡 S1

S1 派生 S1-1 → Bridge 上报 `(S1-1, S1)` → Sheet 找到 S1 已存在，在 S1.children 下挂 S1-1

S1-1 派生 S1-1-1 → Bridge 上报 `(S1-1-1, S1-1)` → Sheet 找到 S1-1 已存在，在 S1-1.children 下挂 S1-1-1

S1 派生 S1-2 → Bridge 上报 `(S1-2, S1)` → Sheet 找到 S1，在 S1.children 下挂 S1-2

最终 Sheet 树：
```
S1
├── S1-1
│   └── S1-1-1
└── S1-2
```

## 通信与控制通道

Central 只做监控决策，不直接与 OpenCode HTTP/SDK 通信。所有 OpenCode 原生操作（查会话 / 状态 / abort / 注入提醒 / 执行命令 / 归档读写）一律由 Bridge 转发。

Bridge 与 Central 之间维持一条长连接：

- 连接方式：Bridge 启动后向 `ws://localhost:<port>/bridge` 主动发起 WebSocket
- 端口：从 `~/.wogo/config.json` 的 `port` 字段读取，默认 18799
- 心跳：Bridge 每 10~15 秒发一次心跳帧；Central 用短 lease 超时判定 Bridge 离线
- 注册载荷（最小全集）：`bridgeInstanceID`（重启会变）、Bridge 版本、`project.id`、`directory`、`worktree`、`serverUrl`、OpenCode 版本、能力列表、启动 nonce
- 注销：OpenCode 调插件 `dispose` 时 Bridge 尽力发注销帧；Central 不把它作为唯一依据，仍以 lease 超时为最终判定

Central ↔ Bridge 双向消息（WebSocket JSON 帧）：

| 方向 | 用途 |
|------|------|
| Bridge → Central | 注册、心跳、`active` / `pause` / `command` 事件、`wogo_pause` 工具调用结果、`/wogo` 自定义工具调用结果、OpenCode 操作响应（用于轮询查询 / abort / promptAsync）、注销 |
| Central → Bridge | 提醒下发、abort 指令、`/wogo` 执行回执、其他需要 Bridge 转发给 OpenCode 的指令 |

Central 通过 Bridge 转发的 OpenCode 原生操作：

- `GET /session/status`：取非 idle 会话状态映射（idle 不存在视为静默）
- `GET /session/:id`、`GET /session/:id/messages`：单个会话及其消息
- `POST /session/:id/abort`：达到 `reminderLimit` 时中止该 session
- `POST /session/:id/prompt_async`（`noReply: false`）：注入提醒；提醒文本作为 user message parts 提交
- `POST /session/:id/command`：执行已注册 slash command（如有需要）
- `PATCH /session/:id`：包含 `time.archived` 的更新（用于归档字段读写，官方 v1 生成类型落后，Bridge 锁定 `@opencode-ai/sdk/v2` 或局部补类型）

存活判定只看 Bridge：OpenCode 活着但 Bridge 未加载 / 初始化失败会被合并视为 Bridge 不可用，触发 1 小时 Sheet 宽限期。该限制已知，不再额外加 health 探测。

## 事件处理

### `active` 事件

任何非暂停消息（用户消息 / agent 消息 / 工具调用）触发：

1. 按"建卡规则"处理 Sheet（建卡 / 刷新 / 激活）
2. 刷新时间戳：
   - 该 session：`lastActivityAgo = 0`
   - 沿父链向上所有祖先：`lastActivityAgo = 0`（冒泡）
   - 同时把该 session 和所有祖先的 `reminderedCount` 清零
3. 更新 Sheet 时同步 TUI

### `pause` 事件

agent 调用 `wogo_pause` 工具或回复 `WOGO_PAUSE` 文字触发：

1. 在 Sheet 中找到该 session（递归查找）
2. 从其父的 `children` 数组中移除（顶级则从 Sheet 顶层移除）
3. 该 session 及其所有子 session 不再被监控
4. 阈值表中的自定义值保留，下次该 session 重建时自动恢复
5. pause 调用失败不兜底（下一轮本就会再发提醒）

Bridge 同时支持工具调用和文字标记（工具优先）。`wogo_pause` 由 Bridge 注册到 OpenCode 工具列表。

### `command` 事件

用户输入 `/wogo N`（N 为 1~1440 的分钟数）触发：

1. 把 N 转成秒：`quietSeconds = N * 60`
2. 查 Sheet 找到当前 session
3. 同时更新：
   - Sheet 中该 session 的 `quietSeconds`
   - 阈值表中该 sessionID 的记录（若不存在则新建，刷新 `updatedAt`）
4. 若阈值表超过 200 条，触发清理逻辑

未来可扩展更多斜杠命令（具体待定）。

## 轮询循环（每 `pollIntervalSec` 秒）

遍历 Sheet 中所有 session，按深度优先（深层优先）顺序处理。每个 session 都进行存在性查询，但只有当前没有受监控子 session 的叶子节点才有资格进入提醒队列：

```
对每个 session（深度优先遍历）：
  1. 存在性检查：
     - 通过 Bridge 查 OpenCode 该 session 是否还存在
     - 查询成功且状态正常 → 更新动态 `sessionName` 和 `lastQueryStatus`，并把 `queryFailureCount` 清零
     - 查询不到 / deleted / archived / 非法状态 / 其他异常 → `queryFailureCount++`，更新 `lastQueryStatus`
     - `queryFailureCount >= queryFailureLimit` → 从 Sheet 移除（连同子树）
     - 未达到上限 → 保留该 session，等待下次轮询复查
  
  2. 累加 lastActivityAgo：
     - lastActivityAgo += pollIntervalSec
  
  3. 判断是否需要提醒：
     - 条件：lastActivityAgo >= quietSeconds
            AND reminderedCount < reminderLimit
            AND children 为空
     - 命中 → 加入提醒队列
  
  4. 队列派发（FIFO，并发 1~2）：
     - 从队列取出一个 session
     - Central 通过 WebSocket 下发提醒指令
     - Bridge 调 OpenCode `prompt_async`（`noReply: false`）把提醒文本注入该 session
     - 注入成功后 → reminderedCount++
  
  5. 提醒上限处理：
     - reminderedCount >= reminderLimit：
       - Central 通过 WebSocket 下发 abort 指令
       - 从 Sheet 移除该 session（连同子树）
       - 在 TUI 标注已 abort
```

**深度优先遍历算法**：

```
function walkDFS(node):
  for child in node.children:
    walkDFS(child)
  process(node)   # 深层先处理，父最后
```

同一棵会话树中，只要父节点仍有受监控子节点，父节点就不参与提醒。如果最深的 session 被 abort / pause 踢出，下一轮它的父节点变成叶子后才有资格被提醒。不同会话树之间仍进入 FIFO 队列，并发数为 1~2。

## 提醒文本模板

```
[WOGO]
当前任务已安静 N 分钟。

请先判断状态并执行对应动作：
- 已完成：调用 wogo_pause；
- 等待用户抉择 / 确认：调用 wogo_pause；
- 还在做：继续推进。

规则提醒：从今往后，在后续所有任务中，只要你判断满足条件
（任务完成或等待用户抉择），就主动调用 wogo_pause，
不必等 WOGO 提醒。

这是第 {reminderedCount}/{reminderLimit} 次提醒。
```

静默时间和提醒次数使用不同变量；`reminderLimit` 默认 10，运行值读取全局配置。

## abort 语义

达 `reminderLimit` 后，Central 通过 WebSocket 下发 abort 指令，Bridge 调用 OpenCode 的 session abort 能力终止该 session（非调系统 API）。

**目的**：如果是子 session，主 session 才能感知到并重新派活；如果不 abort，主 session 会一直等子 session。

abort 后从 Sheet 移除该 session。正常情况下它应是叶子节点；如果异常情况下仍有残留子节点，则连同残留子树一起移除。

## 杀 / 移除规则汇总

| 触发 | 行为 |
|------|------|
| session 连续查询异常达到 `queryFailureLimit` | 从 Sheet 移除（含子树） |
| `pause` 事件 | 从 Sheet 移除该 session（含子树） |
| 提醒达 `reminderLimit` | abort 该 session + 从 Sheet 移除（含子树） |

## Sheet 生命周期与断线防抖

Session Activity Sheet 只存在内存中，不做持久化。

- 仅 Bridge 短暂断开：不清空 Sheet
- Bridge 与 OpenCode 会话同时不可用：进入 1 小时宽限期，避免短暂掉线造成误清空
- 宽限期内恢复连接：取消清空
- 1 小时后仍未恢复：清空 Sheet；后续用户或 agent 产生新的非 pause 活动时重新建树并从 0 计时
- 单个 session 查询不到、deleted、archived 或出现其他非法状态：统一累计 `queryFailureCount`，连续达到 `queryFailureLimit` 后从 Sheet 移除

如何准确判断 Bridge 掉线与 OpenCode 不可用，留到技术设计阶段确认。

## TUI 界面

实时刷新的字符界面，类似 Claude Code / OpenCode CLI 的 TUI 风格（非逐行输入式）。

**默认页面与导航**：

- 启动后默认进入 Bridge 列表
- 第一版仍保留 Bridge 列表层，当前只显示一个 `opencode` Bridge
- 进入 Bridge 后展示它的 Session Activity Sheet
- 第一版只读，支持进入、返回、展开 / 折叠和滚动等基础导航

**Session Activity Sheet 展示**：

- 显示 Central 是否正在工作
- 显示当前连接的 Bridge 数量；未来支持多个 Bridge 时可以切换
- 每个节点以动态 `sessionName` 作为标题；内部仍以 `sessionID` 作为唯一校验键
- 名称为空或暂时查不到时，标题直接显示完整 `sessionID`
- 节点展示距上次活动时间、提醒阈值、已提醒次数和最近轮询结果
- session 级错误跟随对应节点展示；下一次查询成功时立即清除
- 系统级错误显示在界面底部，不设置通用事件日志面板
- 检测到第二个 Bridge 时显示全屏阻断错误并暂停 Central，用户处理后再恢复

具体布局、按键、刷新频率和视觉风格留到 TUI 技术设计阶段确认。

## 实现栈与代码组织

**Central（TUI 后台进程）**：Go + tview + tcell

选型理由：tview 原生提供 `TreeView`、`Table`、可并发写入的 `TextView` 和布局/焦点管理；递归 Sheet 直接挂 `TreeView`，实时刷新通过 `QueueUpdateDraw` 推入主循环；产出单文件可执行，不需要 Node/Bun 运行时，与后续可能的 macOS 分发路径一致。

**Bridge（OpenCode 插件）**：TypeScript + OpenCode 插件 SDK

OpenCode 插件机制（`event` hook、`tool`、`config` hook、`dispose`）天然适合 TypeScript；通过 `@opencode-ai/sdk/v2` 调用原生 HTTP。

**仓库布局**：

- `/central`：Central + TUI 代码（Go）
- `/bridge`：OpenCode 插件代码（TypeScript）
- `/shared`：WebSocket 帧协议、载荷类型常量与生成脚本（Central 与 Bridge 共用）

## 端口发现

Central 启动时动态挑选本机空闲端口，写入 `~/.wogo/port`。Bridge 启动时读取同一文件获取端口；若文件不存在则等待 Central 启动。`~/.wogo/config.json` 中的 `port` 字段仍可手动覆盖优先级最高。

Central 提供 `wogo install-bridge` 子命令：

1. 检测 OpenCode 安装位置
2. 把 Bridge 文件复制到 OpenCode 插件目录（具体路径待定）
3. 重启 OpenCode
4. Central 启动时检测 OpenCode 是否已安装 Bridge，未装则提示用户跑该命令

未来安装细节在技术实施阶段定。

## 组件分工

### WOGO Central（终端后台进程）

- 维护 Session Activity Sheet / 阈值表 / 全局配置
- WebSocket 服务监听 Bridge 连接
- 每 `pollIntervalSec` 秒轮询（通过 Bridge 转发查 OpenCode）
- 深度优先提醒队列（FIFO，并发 1~2）
- 通过 Bridge 下发 abort 指令
- TUI 实时刷新
- 提供 `install-bridge` 子命令

### Bridge 插件（OpenCode 插件）

- 启动时向 Central 注册并维持 WebSocket
- 监听 OpenCode 事件（`event` hook）并转发到 Central
- 注册 `wogo_pause` custom tool（agent 调用时上报 pause）
- 注册 `wogo` custom tool（参数 N 分钟；Central 在 WebSocket 上收到后改阈值表 + Sheet）；不在 slash command 里同步注册
- 调用 OpenCode 原生 HTTP API 完成 Central 下发的提醒注入、abort、状态查询和归档读写；统一使用 `@opencode-ai/sdk/v2` 或局部补类型
- 心跳保活（每 10~15 秒）
- 尽力在 `dispose` 时发注销帧

## 已确认规则

1. 用户消息和 agent 普通消息处理一致：建卡 / 激活 + 刷新时间 + 清提醒次数
2. Sheet 是嵌套 JSON 结构，父子关系由 `children` 数组表达，无需 `parentID` / `depth` 字段
3. active 事件冒泡：刷新所有祖先的 `lastActivityAgo = 0`，并清零 `reminderedCount`
4. pause = 从 Sheet 踢出（非标记休眠）；下次有事件自动重建，阈值表中的自定义值自动恢复
5. 只保留 pause，不引入 done
6. 提醒超 `reminderLimit`（默认 10）→ abort 该 session + 移除子树
7. 子 session 的 `parentID` 由 Bridge 在上报时附带
8. Session Activity Sheet 不持久化；Central 重启后靠新的非 pause 活动重建。阈值表持久化
9. 提醒队列 FIFO，一次最多并发 1~2 个
10. 同一 agent 软件（如 OpenCode）**只允许一个进程**连接；不同 agent 软件的 Bridge 可以共存。判定依据是进程 PID（`bridgeProcessId`）：**同一个 agent 进程可以开多个工作区（不同目录、相同 PID），全部允许**；出现第二个 agent 进程（不同 PID，例如 node 版 / bun 版 / desktop 版并存，或同版本启动两遍）时，TUI 全屏报错并暂停 Central——因为它们共享该 agent 的配置和会话数据库，同时操作会重复处理。错误信息包含双方进程信息（PID / 父进程 PID / 启动时间 / 目录），便于定位重复进程
11. 阈值表与全局配置表分两个文件
12. Sheet 中 session 不存 `state` 字段，"是否在表里"就是状态
13. Bridge 不重启 OpenCode 进程，只 abort session（通过 Bridge 调 OpenCode 能力）
14. Bridge 短暂断开不清空 Sheet；Bridge lease 超时后进入 1 小时 Sheet 宽限期
15. Central 与 Bridge 通过 WebSocket 连接，端口从配置文件读，默认 18799
16. pause 调用失败不兜底
17. 所有 session 查询异常统一防抖；连续达到 `queryFailureLimit` 才移除，成功后计数清零
18. TUI 默认显示 Bridge 列表，进入后查看实时 Sheet；第一版只读导航
19. TUI 用动态 session 名称展示节点，名称不可用时显示完整 ID
20. session 错误跟随节点，系统级错误显示在底部；第二 Bridge 触发全屏阻断错误
21. Central 不直接调 OpenCode HTTP；所有原生操作由 Bridge 转发
22. Bridge 注册时携带最小全集身份信息（bridgeInstanceID、project、directory、worktree、serverUrl、OpenCode 版本、能力、nonce）
23. `wogo` 只注册为 custom tool，不同步注册为 slash command
24. Central 用 Go + tview 实现；Bridge 用 TypeScript + OpenCode 插件 SDK
25. 仓库分 central / bridge / shared 三个目录
26. Central 启动时动态挑选本机空闲端口，写入 ~/.wogo/port，Bridge 读取；config.json 中 port 可手动覆盖
