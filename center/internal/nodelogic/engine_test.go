package nodelogic

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// pollFlow 是入口3（v26 语义）的最小画布：定时器(1s) → 会话活动表#12 →
// 条分流#6(状态分派) → 提醒链（Frozen → 安静 → 冷却 → 发送 → 成功/失败 → 上限）
// + 清退链（终态 → 宽限 → 删除）。读取节点带 4 字段（State;Frozen;LastActivityAgo;ProgressAnchorAt）。
const pollFlow = `{
  "layoutV": 26,
  "nodes": [
    {"id":"p-timer","type":"function","data":{"node":{"id":"x","name":"定时器"},"values":{"周期秒":"1"}}},
    {"id":"p-read","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{"写入字段":"","新值":""}}},
    {"id":"p-dispatch","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u8fd0\u884c\", \"field\": \"State\", \"op\": \"=\", \"value\": \"running\"}, {\"name\": \"\u5b50\u8fd0\u884c\", \"field\": \"State\", \"op\": \"=\", \"value\": \"subsession_running\"}, {\"name\": \"\u7ec8\u6001\", \"field\": \"State\", \"op\": \"=\", \"value\": \"stopped;sick;remind_failed;error;deleted;archived\"}]"}}},
    {"id":"p-frozen","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u672a\u51bb\u7ed3\", \"field\": \"Frozen\", \"op\": \"=\", \"value\": \"false\"}]"}}},
    {"id":"p-quiet","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u5b89\u9759\u8fbe\u6807\", \"field\": \"LastActivityAgo\", \"op\": \">=\", \"value\": \"300\"}]"}}},
    {"id":"p-cooldown","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u51b7\u5374\u5df2\u8fc7\", \"field\": \"\u8ddd\u4e0a\u6b21\u63d0\u9192\u79d2\", \"op\": \">=\", \"value\": \"300\"}]"}}},
    {"id":"p-remind","type":"function","data":{"node":{"id":"x","name":"发送提醒"},"values":{"提醒文案":"请汇报当前进度"}}},
    {"id":"p-remind-result","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u53d1\u9001\u6210\u529f\", \"field\": \"\u6210\u529f\", \"op\": \"=\", \"value\": \"true\"}, {\"name\": \"\u53d1\u9001\u5931\u8d25\", \"field\": \"\u6210\u529f\", \"op\": \"=\", \"value\": \"false\"}]"}}},
    {"id":"p-count","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{"写入字段":"ReminderedCount;LastRemindedAt","新值":"+1;now"}}},
    {"id":"p-limit","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u8fbe\u4e0a\u9650\", \"field\": \"ReminderedCount\", \"op\": \">=\", \"value\": \"10\"}]"}}},
    {"id":"p-sick","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{"写入字段":"State;SickAt","新值":"sick;now"}}},
    {"id":"p-evict-gate","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u5df2\u8fc7\u5bbd\u9650\", \"field\": \"\u7ec8\u6001\u5df2\u8fc7\u79d2\", \"op\": \">=\", \"value\": \"300\"}]"}}},
    {"id":"p-remove","type":"function","data":{"node":{"id":"x","name":"从会话活动表中删除记录"},"values":{}}}
  ],
  "edges": [
    {"id":"pe1","source":"p-timer","target":"p-read","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"pe2","source":"p-read","target":"p-dispatch","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"pe3","source":"p-dispatch","target":"p-frozen","sourceHandle":"out:运行","targetHandle":"in:数据"},
    {"id":"pe4","source":"p-frozen","target":"p-quiet","sourceHandle":"out:未冻结","targetHandle":"in:数据"},
    {"id":"pe5","source":"p-quiet","target":"p-cooldown","sourceHandle":"out:安静达标","targetHandle":"in:数据"},
    {"id":"pe6","source":"p-cooldown","target":"p-remind","sourceHandle":"out:冷却已过","targetHandle":"in:数据"},
    {"id":"pe7","source":"p-remind","target":"p-remind-result","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"pe8","source":"p-remind-result","target":"p-count","sourceHandle":"out:发送成功","targetHandle":"in:数据"},
    {"id":"pe9","source":"p-count","target":"p-limit","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"pe10","source":"p-limit","target":"p-sick","sourceHandle":"out:达上限","targetHandle":"in:数据"},
    {"id":"pe11","source":"p-dispatch","target":"p-evict-gate","sourceHandle":"out:终态","targetHandle":"in:数据"},
    {"id":"pe12","source":"p-evict-gate","target":"p-remove","sourceHandle":"out:已过宽限","targetHandle":"in:数据"}
  ]
}`

func newEngineSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	sh.SetNowFn(func() int64 { return 1_000_000 })
	base.SetNowFn(func() time.Time { return time.Unix(1_000_000, 0) })
	t.Cleanup(func() { base.SetNowFn(nil) })
	return sh
}

// buildTestEngine 用与默认图（layout.ts 入口1）同构的最小画布构建引擎：
// EYE活动 → 条件分流(eventType) → 会话活动表(读State) → 条件分流#1(State) →
// 会话活动表#1(写 running 全套) / 会话活动表#2(子运行只更新计时)。
// 与 buildDefaultGraph 的 DEFAULT_EDGES 一一对应（入口1 子图）。
const testFlow = `{
  "layoutV": 24,
  "nodes": [
    {"id":"n-eye","type":"function","data":{"node":{"id":"x","name":"EYE活动"},"values":{}}},
    {"id":"n-split","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u7528\u6237\u8f93\u5165\u6587\u5b57\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_text_input\"}, {\"name\": \"\u7528\u6237\u8c03\u7528\u975eBoss\u5de5\u5177\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_command\"}, {\"name\": \"Agent\u8c03\u7528\u975eBoss\u5de5\u5177\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"agent_tool_call\"}, {\"name\": \"Agent\u7684\u8f93\u51fa\u6587\u5b57\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"agent_text_output\"}, {\"name\": \"\u8c03\u7528boss\u5de5\u5177\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"boss_quiet;boss_stop;boss_progress\"}]"}}},
    {"id":"n-read","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{"写入字段":"","新值":""}}},
    {"id":"n-split1","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u6062\u590d\u8fd0\u884c\", \"field\": \"State\", \"op\": \"=\", \"value\": \"running;stopped;remind_failed;sick;error;deleted;archived\"}, {\"name\": \"\u5b50\u8fd0\u884c\", \"field\": \"State\", \"op\": \"=\", \"value\": \"subsession_running\"}]"}}},
    {"id":"n-write-run","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{
      "写入字段":"State;StoppedAt;SickAt;LastValidAt;LastActivityAgo;ReminderedCount;LastQueryStatus",
      "新值":"running;0;0;now;0;0;ok"}}},
    {"id":"n-write-sub","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{
      "写入字段":"LastValidAt;LastActivityAgo;ReminderedCount;LastQueryStatus",
      "新值":"now;0;0;ok"}}}
  ],
  "edges": [
    {"id":"e1","source":"n-eye","target":"n-split","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"e2","source":"n-split","target":"n-read","sourceHandle":"out:用户输入文字","targetHandle":"in:数据"},
    {"id":"e3","source":"n-split","target":"n-read","sourceHandle":"out:Agent调用非Boss工具","targetHandle":"in:数据"},
    {"id":"e4","source":"n-read","target":"n-split1","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"e5","source":"n-split1","target":"n-write-run","sourceHandle":"out:恢复运行","targetHandle":"in:数据"},
    {"id":"e6","source":"n-split1","target":"n-write-sub","sourceHandle":"out:子运行","targetHandle":"in:数据"}
  ]
 }`

// 用户输入文字：stopped 会话应被引擎恢复为 running（等价 handleActive 的
// Revive + ResetReminder 语义）。
func TestEngineUserInputRevivesStoppedSession(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	sh.Stop("S1", 1_000_000)
	if n, _ := sh.Find("S1"); n.State != sheet.StateStopped {
		t.Fatalf("预置失败: state=%s", n.State)
	}

	e, err := NewEngine([]byte(testFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.Run(map[string]any{"sessionID": "S1", "eventType": "user_text_input"}); err != nil {
		t.Fatal(err)
	}

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("记录被删除")
	}
	if n.State != sheet.StateRunning {
		t.Fatalf("State=%s 期望 running", n.State)
	}
	if n.StoppedAt != 0 || n.SickAt != 0 {
		t.Fatalf("StoppedAt=%d SickAt=%d 期望都为 0", n.StoppedAt, n.SickAt)
	}
	if n.ReminderedCount != 0 {
		t.Fatalf("ReminderedCount=%d 期望 0", n.ReminderedCount)
	}
	if n.LastQueryStatus != "ok" {
		t.Fatalf("LastQueryStatus=%q 期望 ok", n.LastQueryStatus)
	}
}

// subsession_running 会话：用户输入只更新计时字段（等价 handleActive 的
// 子运行分支——State 保持 subsession_running）。
func TestEngineUserInputKeepsSubsession(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)

	// 直接构造 subsession 节点
	if n, _ := sh.Find("S1"); n == nil {
		sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	}
	if n, ok := sh.Find("S1"); ok {
		n.State = sheet.StateSubsessionRunning
	}
	// 预置计数方便断言
	if n, ok := sh.Find("S1"); ok {
		n.ReminderedCount = 2
	}

	e, err := NewEngine([]byte(testFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.Run(map[string]any{"sessionID": "S1", "eventType": "user_text_input"}); err != nil {
		t.Fatal(err)
	}

	n, _ := sh.Find("S1")
	if n.State != sheet.StateSubsessionRunning {
		t.Fatalf("State=%s 期望保持 subsession_running", n.State)
	}
	if n.ReminderedCount != 0 {
		t.Fatalf("ReminderedCount=%d 期望清零", n.ReminderedCount)
	}
}

// 不存在的记录：读表得空 State → 条件分流不命中 → 不写表（引擎安全空转）。
func TestEngineUnknownSessionNoop(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)

	e, err := NewEngine([]byte(testFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.Run(map[string]any{"sessionID": "ghost", "eventType": "user_text_input"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := sh.Find("ghost"); ok {
		t.Fatal("读路径不应创建记录")
	}
}

// boss stop 门控：stopped 会话收到 agent 输出文字 → 不复活（画布语义：
// agent_text_output 走 条件分流#12 查 State，stopped → 不操作）。
// 引擎侧通过"恢复运行链对 agent_text_output 不命中"验证——与本轮门控等价。
func TestEngineAgentTextDoesNotReviveStopped(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	sh.Stop("S1", 1_000_000)

	e, err := NewEngine([]byte(testFlow))
	if err != nil {
		t.Fatal(err)
	}
	// 注意：最小画布中 agent_text_output 未接到 会话活动表（默认图里它是
	// 独立 #18 链），此测试断言该事件不触达恢复链（记录保持 stopped）。
	if err := e.Run(map[string]any{"sessionID": "S1", "eventType": "agent_text_output"}); err != nil {
		t.Fatal(err)
	}
	if n, _ := sh.Find("S1"); n.State != sheet.StateStopped {
		t.Fatalf("agent_text_output 不应复活 stopped 会话: state=%s", n.State)
	}
}

// agent_tool_call（非 boss）：stopped 会话被复活为 running（工具调用恢复语义）。
func TestEngineToolCallRevivesStopped(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	sh.Stop("S1", 1_000_000)

	e, err := NewEngine([]byte(testFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.Run(map[string]any{"sessionID": "S1", "eventType": "agent_tool_call", "toolName": "bash"}); err != nil {
		t.Fatal(err)
	}
	if n, _ := sh.Find("S1"); n.State != sheet.StateRunning {
		t.Fatalf("agent_tool_call 应复活 stopped 会话: state=%s", n.State)
	}
}

// 入口3（v26 语义）：安静 + 冷却已过 → 发送提醒 → 计数+1 → 未达上限保持 running。
// 用 runtime 注入的 SendReminder 桩断言真实发送与写表联动。
func TestEnginePollReminderChain(t *testing.T) {
	sh := newEngineSheet(t)
	sent := []string{}
	SetRuntime(&Runtime{Sheet: sh, SendReminder: func(sessionID, text string) bool {
		sent = append(sent, sessionID)
		return true
	}})
	defer SetRuntime(nil)

	// 安静会话：LastValidAt 在 400 秒前（Find 派生 LastActivityAgo=400）。
	sh.EnsureFor("opencode", "S1", nil, 1_000_000-400)
	if n, ok := sh.Find("S1"); ok {
		n.State = sheet.StateRunning
		n.QuietSeconds = 300
	}

	e, err := NewEngine([]byte(pollFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.RunPoll(map[string]any{"sessionID": "S1"}); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 {
		t.Fatalf("应发送 1 次提醒，实际 %d", len(sent))
	}
	n, _ := sh.Find("S1")
	if n.ReminderedCount != 1 {
		t.Fatalf("ReminderedCount=%d 期望 1", n.ReminderedCount)
	}
	if n.State != sheet.StateRunning {
		t.Fatalf("State=%s 期望 running（未达上限）", n.State)
	}
}

// 入口3：提醒冷却未过（刚提醒过）→ 不发送。
func TestEnginePollCooldownBlocksReminder(t *testing.T) {
	sh := newEngineSheet(t)
	sent := []string{}
	SetRuntime(&Runtime{Sheet: sh, SendReminder: func(sessionID, text string) bool {
		sent = append(sent, sessionID)
		return true
	}})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000-400)
	if n, ok := sh.Find("S1"); ok {
		n.State = sheet.StateRunning
		n.QuietSeconds = 300
		n.LastRemindedAt = 1_000_000 // 刚提醒过（now=1_000_000 → 距上次 0 秒）
	}

	e, err := NewEngine([]byte(pollFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.RunPoll(map[string]any{"sessionID": "S1"}); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 0 {
		t.Fatalf("冷却未过不应发送，实际 %d 次", len(sent))
	}
}

// 入口3：终态已过宽限 → 删除记录；未过宽限 → 保留。
func TestEnginePollEviction(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh, RemoveSession: func(id string) { sh.Remove(id) }})
	defer SetRuntime(nil)

	// 已过宽限（StoppedAt = 1_000_000 - 400 = 999_600 → 终态已过 400 秒 ≥ 300）。
	sh.EnsureFor("opencode", "S1", nil, 999_600)
	sh.Stop("S1", 999_600)
	// 未过宽限：StoppedAt = now（0 秒前）。
	sh.EnsureFor("opencode", "S2", nil, 1_000_000)
	sh.Stop("S2", 1_000_000)

	e, err := NewEngine([]byte(pollFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.RunPoll(map[string]any{"sessionID": "S1"}); err != nil {
		t.Fatal(err)
	}
	if err := e.RunPoll(map[string]any{"sessionID": "S2"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := sh.Find("S1"); ok {
		t.Fatal("S1 已过宽限应被清退")
	}
	if _, ok := sh.Find("S2"); !ok {
		t.Fatal("S2 未过宽限应保留")
	}
}

// pollResultFlow 是入口2 的最小画布：定时器(30s) → 会话活动表#3(读 LastQueryStatus)
// → 条件分流#2 四路 → 未找到链（计数+1 → >=3 删记录）。归档链写 archived。
const pollResultFlow = `{
  "layoutV": 26,
  "nodes": [
    {"id":"q-timer","type":"function","data":{"node":{"id":"x","name":"定时器"},"values":{"周期秒":"30"}}},
    {"id":"q-read","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{"写入字段":"","新值":""}}},
    {"id":"q-status","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u6b63\u5e38\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"ok\"}, {\"name\": \"\u9519\u8bef\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"error\"}, {\"name\": \"\u672a\u627e\u5230\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"not_found\"}, {\"name\": \"\u5df2\u5f52\u6863\", \"field\": \"LastQueryStatus\", \"op\": \"=\", \"value\": \"archived\"}]"}}},
    {"id":"q-streak","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{
      "写入字段":"NotFoundStreak;LastQueryStatus","新值":"+1;not_found"}}},
    {"id":"q-threshold","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u8fbe\u9608\u503c\", \"field\": \"NotFoundStreak\", \"op\": \">=\", \"value\": \"3\"}]"}}},
    {"id":"q-delete","type":"function","data":{"node":{"id":"x","name":"从会话活动表中删除记录"},"values":{}}},
    {"id":"q-archived","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{
      "写入字段":"State;LastQueryStatus","新值":"archived;archived"}}}
  ],
  "edges": [
    {"id":"qe1","source":"q-timer","target":"q-read","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"qe2","source":"q-read","target":"q-status","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"qe3","source":"q-status","target":"q-streak","sourceHandle":"out:未找到","targetHandle":"in:数据"},
    {"id":"qe4","source":"q-streak","target":"q-threshold","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"qe5","source":"q-threshold","target":"q-delete","sourceHandle":"out:达阈值","targetHandle":"in:数据"},
    {"id":"qe6","source":"q-status","target":"q-archived","sourceHandle":"out:已归档","targetHandle":"in:数据"}
  ]
}`

// 入口2：not_found 连续 3 次后删除记录；前两次保留。
func TestEnginePollResultNotFoundStreak(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh, RemoveSession: func(id string) { sh.Remove(id) }})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	e, err := NewEngine([]byte(pollResultFlow))
	if err != nil {
		t.Fatal(err)
	}
	// 两次 not_found：保留，计数 1→2。
	for i := 0; i < 2; i++ {
		if n, ok := sh.Find("S1"); ok {
			n.LastQueryStatus = "not_found"
		}
		if err := e.RunPollResult(map[string]any{"sessionID": "S1"}); err != nil {
			t.Fatal(err)
		}
		if _, ok := sh.Find("S1"); !ok {
			t.Fatalf("第 %d 次未达阈值不应删除", i+1)
		}
	}
	if n, _ := sh.Find("S1"); n.NotFoundStreak != 2 {
		t.Fatalf("NotFoundStreak=%d 期望 2", n.NotFoundStreak)
	}
	// 第三次：达阈值删除。
	if n, ok := sh.Find("S1"); ok {
		n.LastQueryStatus = "not_found"
	}
	if err := e.RunPollResult(map[string]any{"sessionID": "S1"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := sh.Find("S1"); ok {
		t.Fatal("连续 3 次 not_found 应删除记录")
	}
}

// bossFlow 是入口1 的 boss 分路最小画布：EYE活动 → 条件分流 → 调用boss工具。
const bossFlow = `{
  "layoutV": 26,
  "nodes": [
    {"id":"b-eye","type":"function","data":{"node":{"id":"x","name":"EYE活动"},"values":{}}},
    {"id":"b-split","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"\u7528\u6237\u8f93\u5165\u6587\u5b57\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_text_input\"}, {\"name\": \"\u8c03\u7528boss\u5de5\u5177\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"boss_quiet;boss_stop;boss_progress\"}]"}}},
    {"id":"b-boss","type":"function","data":{"node":{"id":"x","name":"调用boss工具"},"values":{}}}
  ],
  "edges": [
    {"id":"be1","source":"b-eye","target":"b-split","sourceHandle":"out","targetHandle":"in:数据"},
    {"id":"be2","source":"b-split","target":"b-boss","sourceHandle":"out:调用boss工具","targetHandle":"in:数据"}
  ]
}`

// boss_stop 事件：通过画布的 调用boss工具 节点真实分派（含参数透传）。
func TestEngineBossStopThroughCanvas(t *testing.T) {
	sh := newEngineSheet(t)
	var gotEvent, gotSession string
	var gotDetail map[string]any
	SetRuntime(&Runtime{Sheet: sh, Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
		gotEvent, gotSession, gotDetail = eventType, sessionID, detail
		return true, "ok"
	}})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	e, err := NewEngine([]byte(bossFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.Run(map[string]any{"sessionID": "S1", "eventType": "boss_stop"}); err != nil {
		t.Fatal(err)
	}
	if gotEvent != "boss_stop" || gotSession != "S1" {
		t.Fatalf("boss 桩收到 event=%s session=%s", gotEvent, gotSession)
	}
	if gotDetail == nil {
		t.Fatal("调用boss工具 应透传 detail")
	}
}

// boss_quiet 带 minutes：detail 透传到 Boss 桩。
func TestEngineBossQuietPassesMinutes(t *testing.T) {
	sh := newEngineSheet(t)
	var gotDetail map[string]any
	SetRuntime(&Runtime{Sheet: sh, Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
		gotDetail = detail
		return true, "ok"
	}})
	defer SetRuntime(nil)

	e, err := NewEngine([]byte(bossFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.Run(map[string]any{"sessionID": "S1", "eventType": "boss_quiet", "minutes": float64(10)}); err != nil {
		t.Fatal(err)
	}
	m, ok := gotDetail["minutes"].(float64)
	if !ok || m != 10 {
		t.Fatalf("minutes=%v 期望 10", gotDetail["minutes"])
	}
}
	// 入口2：archived → 写 State=archived。
func TestEnginePollResultArchived(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	if n, ok := sh.Find("S1"); ok {
		n.LastQueryStatus = "archived"
	}
	e, err := NewEngine([]byte(pollResultFlow))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.RunPollResult(map[string]any{"sessionID": "S1"}); err != nil {
		t.Fatal(err)
	}
	if n, _ := sh.Find("S1"); n.State != sheet.StateArchived {
		t.Fatalf("State=%s 期望 archived", n.State)
	}
}



// 复合定位容错：数据包缺 host 时仍按 session+agent 命中断言；agent 不匹配
// 不命中（不污染其他 agent）。数据包键名按 EYE 活动帧（sessionID/agent/host）
// 来，但配置同时兼容 agentID/hostID 旧拼写（locateFrom 别名兜底）。
func TestEngineSessionSheetLocateByTripleID(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)

	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	n1, _ := sh.Find("S1")
	if n1 == nil {
		t.Fatal("S1 should exist")
	}
	n1.HostID = "host-a"
	// 另一 agent 的 S2，防 agent 通配时写串。
	sh.EnsureFor("openclaw", "S2", nil, 1_000_000)

	run := func(config string, packet map[string]any) error {
		flow := `{
  "layoutV": 26,
  "nodes": [
    {"id":"e","type":"function","data":{"node":{"id":"e","name":"EYE活动"},"values":{}}},
    {"id":"s0","type":"function","data":{"node":{"id":"s0","name":"会话活动表"},"values":{
      "匹配字段":"` + config + `","写入字段":"State","新值":"running"}}}
  ],
  "edges": [{"id":"e1","source":"e","target":"s0","sourceHandle":"out","targetHandle":"in:数据"}]
}`
		e, err := NewEngine([]byte(flow))
		if err != nil {
			return err
		}
		return e.Run(packet)
	}
	stateOf := func(id string) string {
		if n, ok := sh.Find(id); ok {
			return n.State
		}
		return ""
	}

	// 1) 配置 agent/host + 数据包规范键（agent/host）→ 命中并写 running。
	if err := run("sessionID;agent;host", map[string]any{"sessionID": "S1", "agent": "opencode", "host": "host-a"}); err != nil {
		t.Fatal(err)
	}
	if stateOf("S1") != sheet.StateRunning {
		t.Fatalf("规范键命中后 S1.State=%v want running", stateOf("S1"))
	}
	// 2) 同一 session 但 agent 不匹配 → 不命中，State 不变。
	sh.Stop("S1", 1_000_100)
	if err := run("sessionID;agent;host", map[string]any{"sessionID": "S1", "agent": "openclaw", "host": "host-a"}); err != nil {
		t.Fatal(err)
	}
	if stateOf("S1") != sheet.StateStopped {
		t.Fatalf("agent 不匹配不得写坏: S1.State=%v want stopped", stateOf("S1"))
	}
	// 3) host 不匹配 → 不命中。
	sh.Stop("S2", 1_000_200)
	if err := run("sessionID;agent;host", map[string]any{"sessionID": "S2", "agent": "openclaw", "host": "host-z"}); err != nil {
		t.Fatal(err)
	}
	if stateOf("S2") != sheet.StateStopped {
		t.Fatalf("host 不匹配不得写坏: S2.State=%v want stopped", stateOf("S2"))
	}
	// 4) 旧拼写兼容：配置 agentID/hostID，数据包键仍是 agent/host → 仍命中。
	sh.Stop("S1", 1_000_300)
	if err := run("sessionID;agentID;hostID", map[string]any{"sessionID": "S1", "agent": "opencode", "host": "host-a"}); err != nil {
		t.Fatal(err)
	}
	if stateOf("S1") != sheet.StateRunning {
		t.Fatalf("旧拼写命中后 S1.State=%v want running", stateOf("S1"))
	}
}

// StateColor 是表里独立字段：画布写节点可显式写入。
func TestEngineSessionSheetWritesStateColor(t *testing.T) {
	sh := newEngineSheet(t)
	SetRuntime(&Runtime{Sheet: sh})
	defer SetRuntime(nil)
	sh.EnsureFor("opencode", "S1", nil, 1_000_000)
	if n, _ := sh.Find("S1"); n != nil {
		n.HostID = "host-a"
	}
	run := func(写入字段, 新值, sessionID string) *Engine {
		flow := `{
  "layoutV": 26,
  "nodes": [
    {"id":"e","type":"function","data":{"node":{"id":"e","name":"EYE活动"},"values":{}}},
    {"id":"s0","type":"function","data":{"node":{"id":"s0","name":"会话活动表"},"values":{
      "匹配字段":"sessionID;agent;host","写入字段":"` + 写入字段 + `","新值":"` + 新值 + `"}}}
  ],
  "edges": [{"id":"e1","source":"e","target":"s0","sourceHandle":"out","targetHandle":"in:数据"}]
}`
		e, err := NewEngine([]byte(flow))
		if err != nil {
			t.Fatal(err)
		}
		packet := map[string]any{"sessionID": sessionID, "agent": "opencode", "host": "host-a"}
		if err := e.Run(packet); err != nil {
			t.Fatal(err)
		}
		return e
	}

	// 显式写颜色 → 落到表字段。
	run("State;StateColor", "sick;red", "S1")
	if n := mustNode(t, sh, "S1"); n.State != sheet.StateSick || n.StateColor != "red" {
		t.Fatalf("显式写颜色后 State=%v StateColor=%q want sick/red", n.State, n.StateColor)
	}
	// 新会话只写 State 不写颜色 → 颜色字段不动（新建默认 green，节点只写
	// 它配置了的列；state 由 sheet 兜底同步仍为 green，这里只验证写链不
	// 顺手改颜色）。
	sh.EnsureFor("opencode", "S2", nil, 1_000_000)
	if n, _ := sh.Find("S2"); n != nil {
		n.HostID = "host-a"
	}
	run("State", "sick", "S2")
	if n := mustNode(t, sh, "S2"); n.StateColor != "green" {
		t.Fatalf("只写 State 时颜色字段应保持创建默认 green，got %q", n.StateColor)
	}
}

func mustNode(t *testing.T, sh *sheet.Sheet, id string) *sheet.Node {
	t.Helper()
	n, ok := sh.Find(id)
	if !ok || n == nil {
		t.Fatalf("node %s missing", id)
	}
	return n
}
