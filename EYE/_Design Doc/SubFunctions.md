# Sub-functions 信息模型

本文件定义 EYE 插件与各 Agent 软件沟通的 sub-function 统一信息模型，共三类信息（session 基础信息、用户侧消息、Agent 侧消息）和两类动作（发送消息、停止会话）。

字段语义以本文件为准：
- sessionID 永远是唯一标识；sessionName 永远是展示标题。
- 对接 OpenClaw 等宿主时注意映射差异（OpenClaw 的 name 是唯一标识、label 是展示标题，与本表相反），不得直接搬用字段名。

## 通用约定

1. 所有 Agent 软件的 sub-function 类别和名字，都必须与本文件保持一致：不能比它多，也不能比它少。
2. 如有特殊情况（个别 Agent 软件独有的能力或绕过方式），在该 Agent 的 sub-function 文件夹内单独写一份说明文件 `special.md` 解释（文件名固定为 special.md），不得改动本文件。

## 第一类：session 基础信息

| 具体类型 | 代码名称 | 备注 |
|---|---|---|
| 会话 ID | sessionID | 唯一标识，全局唯一，路由和查询的键 |
| 会话名称 | sessionName | Agent 生成的，用来概括当前会话内容的语义化标题 |
| 父会话 | parentID | 子会话和 subagent 树的挂接点 |
| 工作目录 | directory | 路由兜底与多项目区分 |
| 当前模型 | model | 会话所用模型，提醒内容可引用 |
| 会话状态 | status | normal / archived / not_found；删除后无从得知，统一归 not_found；查询侧带回，不参与提醒判定 |

## 第二类：用户侧消息

| 具体类型 | 代码名称 | 备注 |
|---|---|---|
| 调用 OpenBoss 工具（类型 Boss stop） | user.boss_call | 用户调用 Boss stop 命令，停止该会话 |
| 调用 OpenBoss 工具（类型 quiet） | user.boss_call | 用户调用 quiet 命令，设置静默阈值 |
| 调用 tool / skill / 系统命令 | user.command_call | 用户调用非 OpenBoss 的 tool、skill 或系统命令（如切换 Agent）。不绑定斜杠形式：优先用官方 hook 明确识别，无 hook 则模糊兜底（如 opencode 以斜杠开头即算） |
| 发送普通文本 | user.text | 普通用户消息，含附件 |
| 用户手动中止 | user.abort | 可选项，部分软件无法识别发起者 |

## 第三类：Agent 侧消息

| 具体类型 | 代码名称 | 备注 |
|---|---|---|
| 系统提示 | agent.system_notice | 会话里的系统提示，如报错 |
| 等待用户决策 | agent.waiting_decision | 可选项：系统发起的交互，有 hook 才识别，读不到则跳过。字段：type（授权 / 提问）+ skippable（可跳过 / 不可跳过，由系统决定——不进行该操作会话能否继续）。上下文压缩不识别，压缩后的消息按 agent.text 处理 |
| 调用 boss_stop 工具 | agent.stop_tool | Agent 通过 boss_stop 工具调用停止会话 |
| 文字类 boss_stop | agent.stop_text | Agent 输出单独一行文本 boss_stop |
| 输出文字 | agent.text | Agent 输出，含思考内容 |
| 调用工具 | agent.tool_call | Agent 调用任意工具 |

## 动作

| 具体类型 | 代码名称 | 备注 |
|---|---|---|
| 发送消息 | send.message | 输入 type + content 两个字段；type 如 stop、reminder、test，可扩展；插件无状态，不记录、不生成内容，central 发什么注入什么 |
| 停止会话 | send.abort | 终止会话操作 |
