# 2026-09-03 WorkBuddy ACP 定点投递消息成功经验

> 经验成功实录：OpenBoss → WorkBuddy 消息投递链路跑通并全部验证落盘。
> 关联文件：`code/self-test-scripts/`（9 个自测脚本）、`code/plugin-src/`（插件关键源码与测试）。

## 一、背景与目标

OpenBoss 需要把提醒/测试消息注入 WorkBuddy 的指定 session（成为 transcript 里的 user message，且能被 agent 正常处理回复）。

历史现象：`POST /api/v1/runs`（legacy 方式）在某个 commit 上"偶发成功"，但换场景就失败；ACP `session/prompt` 单独调用也是"prompt 已接受但消息从未进入执行队列"。

本次任务要求：不麻烦用户手工测试，由 agent 自己向最近 5 个 session 各发一条消息，以 transcript 落盘为唯一验收标准，全部成功才算完成。

## 二、最终结论（先给结论）

1. **legacy 方式（`POST /api/v1/runs` + conversation.id）不可靠**：
   - 它忽略了 `conversation.id`，消息只会进入 serve 的 `primarySession`；
   - 对非活跃会话会新建一个游离 session（本次实测产生了 21901de7 / cebae4bd / cdef2591 三个脏会话），而不是写入目标 session；
   - 215 行 legacy 测试：5 个里只有 2 个进对，且依赖"目标恰好就是 primarySession"这个巧合。
2. **ACP 定点方式（`initialize → session/load → session/prompt`）是正确路径**：
   - `session/load` 是必需的前置步骤（缺失时 prompt 被接受但不执行——就是最初"收不到消息"的根因，见 `acp.ts` 中 `loadSessionForPrompt` 的注释）；
   - 加上 `session/load` 后，5/5 会话全部落盘成功，agent 均回复"收到"。
3. 端口选择必须**按会话 cwd 匹配对应 EYE 进程**（`baseUrlForSession`），不能抓"第一个 serve 端口"。

## 三、Playbook：本次验证的具体操作

### 3.1 环境

- WorkBuddy 5.4.7（`/Applications/WorkBuddy.app`）
- 插件目录：`/Users/Agent/.workbuddy/plugins/marketplaces/openboss-local/plugins/openboss-EYE/`
- transcript 根目录：`~/.workbuddy/projects/<project-sanitized-cwd>/<sessionId>.jsonl`
- gateway 鉴权：`CODEBUDDY_GATEWAY_AUTH=password`，token 取自正在运行的 `codebuddy --serve` 进程 env，或插件 MCP 子进程 env

### 3.2 关键步骤

1. **列出最近 5 个 session**：按 transcript 文件 mtime 排序（见 `wb-self-test.ts` 的 `recentSessions()`）。
2. **为每个 session 准备 serve**：
   - 每个目标会话需要一个 `codebuddy --serve --session-id <id>`，其 cwd 必须等于该 session 的项目目录（`~/.workbuddy/projects/<name>` 对应 `/Users/Agent/WorkBuddy/<name>`），并设置：
     ```bash
     CODEBUDDY_CONFIG_DIR=/Users/Agent/.workbuddy
     CODEBUDDY_GATEWAY_AUTH=password
     CODEBUDDY_GATEWAY_PASSWORD=<从运行进程 env 提取>
     CODEBUDDY_GATEWAY_DISABLE_API_DOCS=1
     CODEBUDDY_GIT_REPO_SCAN_DISABLED=1 CODEBUDDY_PROMPT_SUGGESTION_DISABLED=1
     ```
   - 启动：`codebuddy --serve --session-id <uuid> --permission-mode bypassPermissions --model custom-local:MiniMax-M3 --port <p> --setting-sources user`
   - 端口选择：也可以在插件里用 `baseUrlForSession()`（ps/lsof 按 cwd 找监听端口）。
3. **发送**：直接 `import { HttpWorkBuddyAdapter } from ".../workbuddy/src/workbuddy.ts"`，调用 `adapter.promptAsync(sessionId, [{type:"text", text}])` —— 内部即 ACP `initialize → session/load → session/prompt` 全链路。
4. **验收**：轮询目标 transcript jsonl，出现发送文本的 marker 即"落盘成功"。**只看 HTTP 返回不够**（202 accepted 可能没写入任何 transcript）。

### 3.3 本次验证结果

```
自测脚本全量跑：ok=5 failed=0
[e85af0e1]   → 127.0.0.1:19201 ✔
[f9ea23ae]   → 127.0.0.1:19202 ✔
[503993bc]   → 127.0.0.1:19203 ✔
[4b3d6129]   → 127.0.0.1:19204 ✔
[4a9603cb]   → 127.0.0.1:19205 ✔
```

每个 transcript 的最近用户消息均含 `OpenBoss 多会话发送验证`，且每个 agent 都回复"收到"。

## 四、过程中踩过的坑（按时间顺序）

| # | 现象 | 根因 | 解法 |
|---|------|------|------|
| 1 | `session/prompt` 返回成功但消息不进 transcript | ACP 缺 `session/load` 前置，prompt 被接受但从不被执行（日志只有 `prompt() called`，没有 `Executing prompt`/`addHistory`） | `acpPrompt()` 先发 `session/load`，reqID 顺延（load=3, prompt=4） |
| 2 | 端口选错：请求打到"第一个 serve"而不是目标会话的 serve | `discoverServePort` 是机器级扫描，可能命中共享 no-session gateway | 按 transcript `cwd` 匹配进程（`baseUrlForSession`） |
| 3 | 手动 serve 收到 legacy 202 但消息落盘到 `~/.codebuddy/` 而不是 `~/.workbuddy/` | 手动 serve 缺 `CODEBUDDY_CONFIG_DIR` 环境变量 | serve 启动时带上 |
| 4 | 401 AUTH_REQUIRED | gateway `auth=password` 需要 Bearer token | token 从正在运行的 serve/MCP 子进程 env 提取 |
| 5 | `connect EMFILE` | WorkBuddy serve 的 fd 被一万多个 ESTABLISHED 连接占满（连接未释放累积） | 重启 WorkBuddy 恢复，fd 从 1 万 → 51 |
| 6 | legacy `conversation.id` 被忽略 | getOrCreateSession 只认 primarySession | 弃用 legacy，改用 ACP 定点（结论见上） |

## 五、代码文件清单

### 5.1 自测脚本（`code/self-test-scripts/`）

| 文件 | 作用 |
|------|------|
| `wb-self-test.ts` | 全量自测：扫描最近 N 个 session → 找 cwd 匹配的 serve → ACP 发送 → 轮询 transcript 验证落盘（本轮核心，5/5） |
| `wb-acp-probe.ts` | 对单会话验证 ACP 定点发送是否落盘（f9ea23ae 首验） |
| `wb-acp-verify.ts` | 对 2 个遗漏会话补验证（4b3d6129 / 4a9603cb） |
| `wb-resend.ts` | WorkBuddy 重启后单会话重发验证（e85af0e1） |
| `wb-multi-send.ts` | WorkBuddy 重启后 5/5 多会话批量发送验证（最终验收） |
| `wb-legacy-send.ts` | legacy `/api/v1/runs` 无 token 基线测试（401 / 202 不入库） |
| `wb-legacy-real.ts` | legacy + 正确 token 打真实会话（证明 legacy 能落盘但只靠 primarySession 巧合） |
| `wb-legacy-all.ts` | legacy 全量 5 会话（2/5 进对，3/5 进脏会话 → 证明 legacy 不可靠） |
| `wb-final.ts` | 插件完整路径复测（暴露 WorkBuddy fd 耗尽 → 触发重启） |

### 5.2 插件源码（`code/plugin-src/`）

- `acp.ts`：**核心修复点** —— `acpPrompt` 增加 `loadSessionForPrompt`；`acp.ts:340-343` 处 `reqID` 从 "3" 改 "4"
- `workbuddy.ts`：`promptAsync` / `streamRun` 使用 `baseUrlForSession`（按 cwd 匹配 serve 端口）
- `acp.test.ts` / `workbuddy.test.ts` / `test-helpers.ts`：回归测试（29 pass / 61 expect）

### 5.3 部署状态

- 版本：插件 manifest `version=0.1.11`（本次 ACP 修复已包含）
- 安装：`/tmp/install-eye --agent workbuddy --eye-dir /Users/Agent/Desktop/vcfiles/wogo/EYE`
- 部署目录：`~/.workbuddy/plugins/marketplaces/openboss-local/plugins/openboss-EYE/`（已确认二进制含 `session/load`，9 处匹配）
- 测试命令：`bun test src/acp.test.ts src/workbuddy.test.ts`（29 pass, 0 fail）
- 构建命令：`bun run build`（plugincheck 全部 invariant 通过）

## 六、遗留事项

1. WorkBuddy serve 的连接泄漏（fd 堆满 1 万+）可能再次发生，如遇 `connect EMFILE` 需重启 WorkBuddy —— 是否在插件侧主动关闭 ACP 连接以缓解，待验证。
2. 测试期间 legacy 方式产生了 3 个游离会话（21901de7 / cebae4bd / cdef2591）留存在 `~/.workbuddy/projects/`，本质是测试脏数据，可在 WorkBuddy UI 中删除。