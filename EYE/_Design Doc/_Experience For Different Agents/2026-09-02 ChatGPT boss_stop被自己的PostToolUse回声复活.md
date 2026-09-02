# 2026-09-02 ChatGPT：boss_stop 后会话被自己的 PostToolUse 回声复活

> **已验证生效**：用户亲自在真机复现并确认——修复后 ChatGPT 会话调用 `boss(stop)`，会话状态保持 stop 不再被回声复活，不再出现 60~90 秒后的循环提醒，最终按 stop 宽限期正常 evict。

**解决方法（一句话）**：Center 侧的 boss 工具识别 `isBossTool`（center/internal/app/app.go）做名字归一化——剥掉宿主加的 MCP 命名空间前缀（`mcp__openboss_eye` / `mcp__openboss_eye__`）后再匹配 `boss` / `boss_stop` / `boss_progress`。复活规则本身不变：**只有用户侧任何动作，或 Agent 调用非 boss 工具，才允许 Revive**；本次事故不是规则错了，是自己人没被认出来。

## 1. 现象

ChatGPT 会话（01a06170-d696-7891-8415-1d6d7d570261）里 GPT 按提醒契约调用 `boss {"action":"stop"}`，Center 收到 `tool.boss_stop`、置 stop、发 abort（chatgpt 无 abort 通道，返回 `capability.unsupported`）。但 stop 从未生效：约 60~90 秒后会话回到 running 并再次收到提醒，GPT 再次调 boss(stop)，循环 4 轮，直到第 4 轮后 stop 恰好存活过 5 分钟宽限期被 evict（`grace elapsed`）。用户视角就是"调了 boss stop 但监控停不掉"。

## 2. 根因

同一次 boss 调用的 **PostToolUse hook 把它刚设置的 stop 复活了**：

1. GPT 调 `boss(stop)`。两条独立通道几乎同时向 Center 上报：
   - MCP server（`openboss-EYE.js --mcp`，WebSocket）先发锚定 `event.active{tool:true, toolName:"boss"}`，再发 `tool.boss_stop` → Center `sh.Stop`；
   - Codex 宿主按 hooks.json 的 `PostToolUse (matcher "*")` spawn 一次性 `--hook` 进程，HTTP POST `/api/eye/hook` 上报"工具调用完成"。
2. 关键：Codex 把这次调用记为 `tool_name=mcp__openboss_eyeboss`（rollout 原始记录 `{"name":"boss","namespace":"mcp__openboss_eye"}`，拼接上报），**不是裸的 `boss`**。
3. Center 的 `isBossTool` 只认裸名 `boss`/`boss_stop`/`boss_progress` → `mcp__openboss_eyeboss` 被当成普通 Agent 工具调用 → `handleActive` 的 Tool 分支执行 `sh.Revive` → `StoppedAt` 清零、回到 running。
4. 时序上 PostToolUse 的 HTTP 上报比 `tool.boss_stop` 晚几毫秒到两百毫秒到达（见下），所以每次都是 stop 刚生效就被顶掉；60 秒静默后再次 enqueue 提醒 → 循环。

注意：GPT **没有调用任何其他工具**（rollout 全文四轮只有 boss 调用）。排查早期"Agent 继续调别的工具把它激活"的说法被 rollout 证伪——激活它的就是 boss 调用自身的收尾 hook。

## 3. 证据链

- **Center debug console**（`~/.openboss/debug.log.jsonl`）：每轮 `tool.boss_stop` → `send.abort` →（该会话再无其他帧）→ ~60-90s 后 `enqueue quiet 60s>=60s count=0` → 下一轮提醒。每次 enqueue 都显示 `count=0`，正是 boss 调用触发 ResetReminder 的痕迹。
- **Codex rollout**（`~/.codex/sessions/2026/09/02/rollout-…-01a06170….jsonl`）：`{"type":"function_call","name":"boss","namespace":"mcp__openboss_eye","arguments":"{\"action\":\"stop\"}"}`，四轮除此之外无任何工具调用。
- **Codex 原生日志**（`~/.codex/logs_2.sqlite`）：`tool call completed … tool_name=mcp__openboss_eyeboss`；每轮 boss 完成时刻都伴随一组 `hook/started` / `hook/completed`（PostToolUse）。
- **时间对齐**（tool.boss_stop 到达 Center 的时刻 vs Post hook started）：
  - 第 1 轮：1270.944 vs 1270.952（+8ms）
  - 第 2 轮：1355.011 vs 1355.171（+160ms）
  - 第 3 轮：1446.149 vs 1446.165（+16ms）
  - 第 4 轮：1535.697 vs 1535.715（+18ms）

  hook 的 HTTP POST 在 started 与 completed 之间发出，必然落在 stop 之后 → Revive。
- **PreToolUse 的竞争同样存在**：Pre hook 的上报在前三轮分别只比 boss_stop 早 27ms / 5ms / 27ms / 31ms 落地。HTTP hook 与 MCP WebSocket 两条通道没有顺序保证——哪次 Pre 晚到，同样的复活会经 Pre 重演。这决定了修复必须同时覆盖 Pre 和 Post，而不是只处理 Post。
- **第 4 轮反证**：该轮 Post hook 同样晚于 stop 触发（+18ms），但没有出现第 5 次提醒，会话按 stop 宽限期正常 evict——说明该轮回声未造成复活。hook 上报是 best-effort、错误全吞（events.ts `makeHookForwarder` 的 `catch {}`），具体丢失原因不可考（无日志），但反过来证明：只要没有这条回声，stop 本来就是生效的。

## 4. 为什么在 Center 改、为什么这样改

- **`handleActive` 是两条上行的唯一汇聚点**：WebSocket `event.active`（opencode / openclaw / workbuddy）和 HTTP `/api/eye/hook`（chatgpt / CodeBuddy）都进它。改 `isBossTool` 一处，四个 Agent 全局生效。改 EYE 插件侧则要重装 + 重新信任 hooks（见《ChatGPT-Hook-失效排查失败复盘》），代价高得多。
- **复活规则维持设计原意**（`_Design Doc/session-activity-state-machine.md`：Agent 调用暂停（工具）→ 保持 paused，只有用户输入恢复）：只有用户侧任何动作、或 Agent 调用非 boss 工具，才允许 Revive。
- **归一化同时消除 Pre 的竞争**：若只把 PostToolUse 降级为非工具事件，Pre 晚到时同样的复活会重演；归一化后 Pre/Post 都认得出是自己人，无需动 hook 事件分级。
- **边界安全**：只剥我们自己 server（openboss-eye → openboss_eye）的前缀。`mcp__openboss_eyeshell` 这类同前缀不同工具剥完是 `shell`，照常复活，不会误伤；剥完不在 boss 家族的一律照旧。

## 5. 修复实现

`center/internal/app/app.go`：

```go
var bossToolPrefixes = []string{"mcp__openboss_eye__", "mcp__openboss_eye"}

func isBossTool(name string) bool {
	for _, p := range bossToolPrefixes {
		if strings.HasPrefix(name, p) {
			name = strings.TrimPrefix(name, p)
			break
		}
	}
	return name != "" && bossToolNames[name]
}
```

覆盖两种限定名形式：Codex 的直接拼接 `mcp__openboss_eyeboss`（= `mcp__openboss_eye` + `boss`），以及其他 MCP 宿主可能的分隔符形式 `mcp__openboss_eye__boss`。前缀按长到短尝试，避免 `__` 形式被短前缀截成 `__boss`。

测试：`TestHandleActiveBossToolDoesNotRevive` 的用例表加入 `mcp__openboss_eyeboss` / `mcp__openboss_eyeboss_stop` / `mcp__openboss_eyeboss_progress` / `mcp__openboss_eye__boss`；`TestHandleActiveToolCallRevivesAndResetsReminder` 加入同前缀非 boss 工具（`mcp__openboss_eyeshell`）确认仍会复活。

## 6. 验证

- `cd center && go test ./...` 全绿；
- 真机：ChatGPT 会话调 boss(stop) 后，活动表状态保持 stop 直至宽限期 evict，不再出现 60~90 秒后的再次提醒；debug console 中 PostToolUse 时刻不再伴随状态回 running。

## 7. 遗留与关联

- chatgpt 的 `send.abort` 仍为 unsupported（无控制面 API，诚实声明），与本事故无关：stop 的生效不依赖 abort。
- 提醒经 `codex queue` 注入为用户消息（UserPromptSubmit → `User:true` → Revive）是**有意设计**（提醒即用户回合），与本次"回声复活"是两回事，勿混。
- `EYE/chatgpt/README.md` 第 62-64 行"提醒投递为 macOS 通知、不产生 hook 回显"的描述已过时（现行实现是 codex queue 注入、失败才降级系统通知），待单独修订，本文不展开。
