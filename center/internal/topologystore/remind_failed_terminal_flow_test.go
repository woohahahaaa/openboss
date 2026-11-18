// remind_failed 终态（僵尸循环修复）回归。
//
// 现象：发送失败达上限后静默链写入 remind_failed；旧画布把 remind_failed 留在
// 查询请求常量与「判断故障状态」复活清单里，30 秒轮询链的 poll ok 分支就把它写
// 回 working → 静默链到点重提醒 → 发送再失败（owner eye 已不在，兜底 eye 只答
// 「会话数据还在」，不能送达）→ 计数 +1 → 再写回 working……失败计数无限累积。
//
// 本批把 remind_failed 移出两份清单：不再轮询、不再复活，恢复走 EYE 上报
// （复活链）。反向用例把画布退回旧形态，证明循环确实由这份清单造成。
package topologystore

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// runPollOnce 从画布上每个 30s Timer 起跑一次轮询链（runSweepOnce 的 30s 版）。
func runPollOnce(t *testing.T, flow []byte) {
	t.Helper()
	eng, err := base.NewEngine(flow, nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	ran := false
	for _, tm := range eng.Timers() {
		if tm.PeriodSec != 30 {
			continue
		}
		if err := eng.RunTimer(tm.ID, map[string]any{}); err != nil {
			t.Fatalf("RunTimer(%s): %v", tm.ID, err)
		}
		ran = true
	}
	if !ran {
		t.Fatal("画布上没有 30 秒 Timer，轮询链无法驱动")
	}
}

// zombieSheet 建一条「owner eye 已不在」的僵尸行：静默到点、失败计数已过上限
// （remind_failed 只在 >=3 时由静默链写入）、Freezing=0。
func zombieSheet(t *testing.T, sh *sheet.Sheet) {
	t.Helper()
	sh.EnsureNodeForHost("opencode", "h1", "Z", nil)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "Z",
		WriteField: "State;RemindFailedCount;QuietSeconds;Freezing",
		NewValue:   "remind_failed;3;300;0",
		Mode:       "writeThenRead",
	})
	sh.SetLastActivityAt("Z", time.Now().Unix()-400)
}

// waitCountStable 等异步的补发重试写完（计数两次读数不变即稳定，最多 3 秒）。
func waitCountStable(t *testing.T, sh *sheet.Sheet, id string) int {
	t.Helper()
	last, stable := -1, 0
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		n, ok := sh.Find(id)
		if !ok {
			t.Fatalf("%s 行不见了", id)
		}
		if n.RemindFailedCount == last {
			stable++
			if stable >= 4 {
				return last
			}
		} else {
			last = n.RemindFailedCount
			stable = 0
		}
		time.Sleep(20 * time.Millisecond)
	}
	return last
}

// TestBuiltinFlowRemindFailedIsTerminal 数据面：remind_failed 是终态——不在
// 查询请求常量（不再轮询）、不在「判断故障状态」复活清单（poll ok 不再写回
// working）；发送失败链的终态写入值仍在（这条链照旧写 remind_failed）。
func TestBuiltinFlowRemindFailedIsTerminal(t *testing.T) {
	var doc struct {
		Nodes []struct {
			Data struct {
				Nickname string            `json:"nickname"`
				Values   map[string]string `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	var filter, faultRules, writeValue string
	for _, n := range doc.Nodes {
		switch n.Data.Nickname {
		case "查询请求常量":
			filter = n.Data.Values["value"]
		case "判断故障状态":
			faultRules = n.Data.Values["rules"]
		case "remind_failed 写入值":
			writeValue = n.Data.Values["value"]
		}
	}
	if filter == "" {
		t.Fatal("出厂画布缺少「查询请求常量」")
	}
	for _, state := range strings.Split(filter, ";") {
		if strings.TrimSpace(state) == "remind_failed" {
			t.Fatalf("查询请求常量 含 remind_failed：%q（终态不能再进轮询清单）", filter)
		}
	}
	if faultRules == "" {
		t.Fatal("出厂画布缺少「判断故障状态」")
	}
	if strings.Contains(faultRules, "remind_failed") {
		t.Fatalf("判断故障状态 含 remind_failed：%q（终态不该被 poll ok 写回 working）", faultRules)
	}
	// poll ok 只证明「查得到」：复活名单只留查询故障态 system_error，sick /
	// deleted / archived / parent_archived 不再被 poll ok 洗回 working。
	for _, state := range []string{"sick", "deleted", "archived", "parent_archived"} {
		if strings.Contains(faultRules, state) {
			t.Fatalf("判断故障状态 含 %s：%q（poll ok 不再洗投递故障态/终态）", state, faultRules)
		}
	}
	if !strings.Contains(writeValue, `"State":"remind_failed"`) {
		t.Fatalf("remind_failed 写入值 = %q，发送失败链仍应写这个终态", writeValue)
	}
}

// TestBuiltinFlowRemindFailedZombieStopsLoop 行为面①：无 EYE 可服务的僵尸行
// 不再被无限写回/重提醒——轮询不查它、静默链不再发提醒、失败计数不再累积。
func TestBuiltinFlowRemindFailedZombieStopsLoop(t *testing.T) {
	sh := sheet.New(5, nil)
	queries, sends := 0, 0
	base.SetRuntime(&base.Runtime{
		Sheet:         sh,
		RemoveSession: sh.Remove,
		QuerySession: func(_, _, _ string) (string, string, map[string]string) {
			queries++
			return "ok", "", nil
		},
		SendReminder: func(_, _ string) bool { sends++; return false },
	})
	defer base.SetRuntime(nil)
	zombieSheet(t, sh)

	for i := 0; i < 3; i++ {
		runPollOnce(t, BuiltinDefaultFlow())
		runSweepOnce(t, BuiltinDefaultFlow())
	}

	n, ok := sh.Find("Z")
	if !ok {
		t.Fatal("僵尸行被误删")
	}
	if n.State != "remind_failed" {
		t.Fatalf("State = %q, want remind_failed（终态）", n.State)
	}
	if n.RemindFailedCount != 3 {
		t.Fatalf("RemindFailedCount = %d, want 3（计数不再累积）", n.RemindFailedCount)
	}
	if queries != 0 {
		t.Fatalf("remind_failed 不该再被轮询：queries = %d", queries)
	}
	if sends != 0 {
		t.Fatalf("remind_failed 不该再触发提醒：sends = %d", sends)
	}
}

// TestBuiltinFlowPollOkDoesNotWashFaultState 行为面②：sick / deleted / archived
// / parent_archived 仍在查询清单里，但 poll ok 只证明「EYE 查得到该会话」——
// 不再把它们写回 working（恢复链：sick 靠发送成功、deleted/archived 靠 EYE
// 上报）。system_error 不在查询清单里，由 poll_error 用例覆盖其终态语义。
func TestBuiltinFlowPollOkDoesNotWashFaultState(t *testing.T) {
	t.Cleanup(func() { base.SetRuntime(nil) })
	for _, state := range []string{"sick", "deleted", "archived", "parent_archived"} {
		sh := sheet.New(5, nil)
		base.SetRuntime(&base.Runtime{
			Sheet:         sh,
			RemoveSession: sh.Remove,
			QuerySession:  func(_, _, _ string) (string, string, map[string]string) { return "ok", "", nil },
		})
		sh.EnsureNodeForHost("opencode", "h1", "S", nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S",
			WriteField: "State;QuietSeconds", NewValue: state + ";300", Mode: "writeThenRead",
		})

		runPollOnce(t, BuiltinDefaultFlow())

		n, ok := sh.Find("S")
		if !ok {
			t.Fatalf("%s 行不见了", state)
		}
		if n.State != state {
			t.Fatalf("%s 会话 EYE 答 ok 不应洗回 working（poll ok 只解除查询故障态），got %q", state, n.State)
		}
	}
}

// TestBuiltinFlowOldRemindFailedFormReproducesZombieLoop 反向验证：把画布退回
// 旧形态（remind_failed 在轮询清单 + 复活清单里），僵尸循环复现——poll ok 写回
// working、静默链重提醒再失败、计数继续涨；新形态同一序列则完全静止。
func TestBuiltinFlowOldRemindFailedFormReproducesZombieLoop(t *testing.T) {
	old := withNodeValue(t, BuiltinDefaultFlow(),
		"center/internal/nodelogic/constant.go#Constant", "value",
		"working;subsession_working;stopped;sick;remind_failed;deleted;archived;parent_archived")
	old = withNodeValue(t, old,
		"center/internal/nodelogic/condition.go#Condition#5", "rules",
		`[{"name":"faultState","match":"any","conds":[{"field":"State","op":"=","value":"system_error;sick;remind_failed;deleted;archived;parent_archived"}]}]`)
	// 补发重试的 5 秒延迟压到 0.05，循环在测试里几毫秒跑完。
	old = withNodeValue(t, old, "center/internal/nodelogic/delay.go#Delay#1", "delaySeconds", "0.05")

	sh := sheet.New(5, nil)
	sends := 0
	base.SetRuntime(&base.Runtime{
		Sheet:         sh,
		RemoveSession: sh.Remove,
		QuerySession:  func(_, _, _ string) (string, string, map[string]string) { return "ok", "", nil },
		SendReminder:  func(_, _ string) bool { sends++; return false },
	})
	defer base.SetRuntime(nil)
	zombieSheet(t, sh)

	// 第一轮：poll ok 把 remind_failed 写回 working → 静默链重提醒失败 →
	// 计数涨、写回 remind_failed。
	runPollOnce(t, old)
	if n, _ := sh.Find("Z"); n.State != "working" {
		t.Fatalf("旧形态：poll ok 应把 remind_failed 写回 working，got %q", n.State)
	}
	runSweepOnce(t, old)
	first := waitCountStable(t, sh, "Z")
	if n, _ := sh.Find("Z"); n.State != "remind_failed" {
		t.Fatalf("旧形态：发送失败后应写回 remind_failed，got %q", n.State)
	}
	if first <= 3 {
		t.Fatalf("旧形态：发送失败应让计数累积，got %d", first)
	}

	// 第二轮（模拟 Freezing 递减到 0 后下一轮轮询）：再次被写回 working，
	// 计数继续涨——僵尸循环复现。
	for i := 0; i < 6; i++ {
		sh.SweepFreezing()
	}
	runPollOnce(t, old)
	if n, _ := sh.Find("Z"); n.State != "working" {
		t.Fatalf("旧形态：下一轮 poll ok 应再次写回 working（循环复现），got %q", n.State)
	}
	runSweepOnce(t, old)
	second := waitCountStable(t, sh, "Z")
	if second <= first {
		t.Fatalf("旧形态：计数应继续累积（%d → %d）", first, second)
	}
	if sends == 0 {
		t.Fatal("旧形态下静默链应至少尝试过一次提醒")
	}

	// 新形态：同一序列完全静止——不查、不发、状态与计数冻结。
	sh2 := sheet.New(5, nil)
	queries2, sends2 := 0, 0
	base.SetRuntime(&base.Runtime{
		Sheet:         sh2,
		RemoveSession: sh2.Remove,
		QuerySession: func(_, _, _ string) (string, string, map[string]string) {
			queries2++
			return "ok", "", nil
		},
		SendReminder: func(_, _ string) bool { sends2++; return false },
	})
	zombieSheet(t, sh2)
	for i := 0; i < 2; i++ {
		runPollOnce(t, BuiltinDefaultFlow())
		runSweepOnce(t, BuiltinDefaultFlow())
	}
	n2, _ := sh2.Find("Z")
	if n2.State != "remind_failed" || n2.RemindFailedCount != 3 {
		t.Fatalf("新形态：状态/计数应冻结，got %q/%d", n2.State, n2.RemindFailedCount)
	}
	if queries2 != 0 || sends2 != 0 {
		t.Fatalf("新形态：不该查询或提醒，queries=%d sends=%d", queries2, sends2)
	}
}

// TestBuiltinFlowRemindFailedRecoversViaEyeReport 恢复路径：remind_failed 的
// 复活走 EYE 上报（用户消息进复活链，写回 working 并清 RemindFailedCount），
// 与 system_error 的恢复契约一致。
func TestBuiltinFlowRemindFailedRecoversViaEyeReport(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh, RemoveSession: sh.Remove})
	defer base.SetRuntime(nil)
	zombieSheet(t, sh)

	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{
		"sessionID": "Z", "eventType": "user_text_input", "agent": "opencode", "host": "h1",
	}); err != nil {
		t.Fatalf("Run(user_text_input): %v", err)
	}
	n, ok := sh.Find("Z")
	if !ok {
		t.Fatal("Z 行不见了")
	}
	if n.State != "working" {
		t.Fatalf("EYE 上报用户消息应把 remind_failed 复活成 working，got %q", n.State)
	}
	if n.RemindFailedCount != 0 {
		t.Fatalf("复活应清 RemindFailedCount，got %d", n.RemindFailedCount)
	}
}
