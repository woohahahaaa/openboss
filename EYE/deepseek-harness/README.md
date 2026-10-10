# EYE for DeepSeek Harness (dsh)

OpenBoss Center 的 DeepSeek Harness 接入包：把 dsh 会话（会话列表、用户输入、
Agent 输出、工具调用、空闲/中断）实时上报给 Center，并把 Center 的提醒注入会话；
同时注册统一的 `boss` 工具（stop / progress / quiet）。

对应 `agent` 名：`deepseek-harness`（目录名即注册名，Center 兼容性门只认插件名
`EYE` + 版本，不校验 agent）。

## 安装布局

Center 安装器只能复制文件、改配置文本，不能执行命令，因此这里不使用
`dsh plugin add`，而是：

```
~/.dsh/eye/dsh-openboss-eye/index.js       自包含插件 bundle（零 npm 依赖）
~/.dsh/eye/dsh-openboss-eye/tool-guide.md  Center 下发的 boss 工具说明
~/.dsh/AGENTS.md                           [openboss] 提示块
~/.dsh/cordis.patch.yml                    追加一段挂载行（见下）
```

`cordis.patch.yml`（home 层，运行时第 3 层，对所有 profile 生效）：

```yaml
# [openboss]:start
- insert:
    - id: openboss-eye
      name: '/绝对路径/.dsh/eye/dsh-openboss-eye/index.js'
# [openboss]:end
```

卸载会删除上述文件并移除两个标记块（`center/internal/installer` 的
reverseOps 已支持 `fetchAgentMd → blockRemove`）。

Harness home 固定按 `~/.dsh` 解析（Center 的路径展开只认识 `$HOME`）；
自定义 `$DSH_HOME` 的部署需要手动安装。插件进程内读取 `$DSH_HOME` 只影响
`set.agent_md` / `check.agent_md` 的目标路径。

## 事件映射

| dsh 事件 | EYE 事件 |
|---|---|
| `user/message`（`source.kind === "user"`） | `user_text_input`（可复活已停止会话） |
| `assistant/message`（含文本块） | `agent_text_output` |
| `tool/call` | `agent_tool_call`（boss 工具由 Center 豁免） |
| `agent/status → idle` | `session_idle` |
| `turn/end`（aborted / error） | `session_abort` |
| 单独一行的 `boss_stop` 用户输入 | `boss_stop`（工具不可用时的兜底） |
| `session/title` | 只更新标题缓存，作为 `sessionName` 附带 |

注入上下文（`user/message` 的非 user source：子目录 AGENTS.md、文件变更通知、
其他插件的注入等）不算用户活动，不上报。Center 提醒注入后的回声由
`reminder-correlation` 按 (sessionID, 文本) 吞掉，不会复活会话或重置计数。

## 开发

```sh
bun install
bun run build      # plugincheck → sync _source → bun 打包 → 生成 manifest.json
bun run typecheck
bun test
bun run scripts/mock-center.ts 19999   # 本地模拟 Center
```

`src/` 里与 `_source` 同步的文件（manager / protocol / sub-function 契约等）
禁止手改，改动进 `_source` 后重新 `sync`。
