// 出入口3（1s 定时扫表链）的终态宽限剔除端到端：
// 画布条件「判断终态宽限」的输入必须来自一条真实记录（重读会话记录），
// 终态清单与宽限秒数由画布常量节点给出；改名一个状态并把它加进常量清单
// 即生效，Go 侧不需要任何改动（反命名耦合回归）。
package topologystore

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// runSweepOnce 从画布上每个 1s Timer 起跑一次整链（生产里的 SweepTimers
// 简化版：画布自计时，poller 的 RunPollResult 只覆盖 30s 链）。
func runSweepOnce(t *testing.T, flow []byte) {
	t.Helper()
	eng, err := base.NewEngine(flow, nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	ran := false
	for _, tm := range eng.Timers() {
		if tm.PeriodSec != 1 {
			continue
		}
		if err := eng.RunTimer(tm.ID, map[string]any{}); err != nil {
			t.Fatalf("RunTimer(%s): %v", tm.ID, err)
		}
		ran = true
	}
	if !ran {
		t.Fatal("画布上没有 1 秒 Timer，扫表链无法驱动")
	}
}

func newGraceSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh, RemoveSession: sh.Remove})
	t.Cleanup(func() { base.SetRuntime(nil) })
	return sh
}

// TestBuiltinFlowTerminalGraceEvicts 终态宽限：过期（>300s）的 system_error /
// stopped 行被出厂画布移除；宽限内的行保留——宽限秒数来自画布常量，
// 断线或空值都会让「未过期也删除」的回归被这条断言抓住。
func TestBuiltinFlowTerminalGraceEvicts(t *testing.T) {
	sh := newGraceSheet(t)
	for _, id := range []string{"E", "S", "fresh", "freshStop"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	writeState := func(id, state string) {
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: state, Mode: "writeThenRead",
		})
	}
	// 停止行走画布写入面（Go 侧停止写手已删除）：与 stopped 写入值同字段。
	stopRow := func(id string, endAt int64) {
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State;EndAt",
			NewValue:   fmt.Sprintf("stopped;%d", endAt),
			Mode:       "writeThenRead",
		})
	}
	now := time.Now().Unix()
	writeState("E", "system_error")
	sh.SetLastActivityAt("E", now-400) // 宽限（300s）已过
	stopRow("S", now-400)              // stopped + 旧 EndAt
	writeState("fresh", "system_error")
	sh.SetLastActivityAt("fresh", now-10) // 宽限内
	stopRow("freshStop", now-10)          // stopped + 新 EndAt

	runSweepOnce(t, BuiltinDefaultFlow())

	if _, ok := sh.Find("E"); ok {
		t.Fatal("过期的 system_error 行没被终态宽限剔除")
	}
	if _, ok := sh.Find("S"); ok {
		t.Fatal("过期的 stopped 行没被终态宽限剔除")
	}
	if _, ok := sh.Find("fresh"); !ok {
		t.Fatal("宽限内的 system_error 行被误删（宽限秒数常量没接上？）")
	}
	if _, ok := sh.Find("freshStop"); !ok {
		t.Fatal("宽限内的 stopped 行被误删（宽限秒数常量没接上？）")
	}
}

// TestBuiltinFlowRenamedTerminalStateEvicts 反命名耦合：状态清单是画布数据。
// 出厂清单不含 removed → 行保留；把 removed 追加进画布常量 → 行被剔除，
// 期间没有任何 Go 代码改动。
func TestBuiltinFlowRenamedTerminalStateEvicts(t *testing.T) {
	sh := newGraceSheet(t)
	sh.EnsureNodeForHost("opencode", "h1", "R", nil)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "R",
		WriteField: "State", NewValue: "removed", Mode: "writeThenRead",
	})
	sh.SetLastActivityAt("R", time.Now().Unix()-400)

	// 出厂画布：removed 不在终态清单里 → 保留（画布是唯一决策方）。
	runSweepOnce(t, BuiltinDefaultFlow())
	if _, ok := sh.Find("R"); !ok {
		t.Fatal("removed 不在画布清单里却被剔除：说明 Go 里还有硬编码的终态名单")
	}

	// 改画布常量：把 removed 加进「终态状态清单」。
	renamed := withTerminalStateAdded(t, BuiltinDefaultFlow(), "removed")
	runSweepOnce(t, renamed)
	if _, ok := sh.Find("R"); ok {
		t.Fatal("removed 已加进画布常量清单，行仍未被剔除")
	}
}

// TestBuiltinFlowWritesLifecycleState pins the canvas side of the state
// contract: the state-writing constants write State + StateColor together, so
// the row carries the canvas's own labels and colours. The poll-error branch's
// third strike lands in the terminal `system_error` state.
func TestBuiltinFlowWritesLifecycleState(t *testing.T) {
	sh := newGraceSheet(t)
	sh.EnsureNodeForHost("opencode", "h1", "E", nil)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "E",
		WriteField: "State", NewValue: "working", Mode: "writeThenRead",
	})
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(_, _, _ string) (string, string, map[string]string) {
			return "error", "owner eye did not answer", nil
		},
	})
	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	for i := 0; i < 3; i++ {
		if err := eng.RunPollResult(map[string]any{}); err != nil {
			t.Fatalf("RunPollResult #%d: %v", i+1, err)
		}
	}
	n, ok := sh.Find("E")
	if !ok {
		t.Fatal("session missing after error cycles")
	}
	if n.State != "system_error" {
		t.Fatalf("State = %q, want %q", n.State, "system_error")
	}
	if n.StateColor != "#868686" {
		t.Fatalf("StateColor = %q, want %q (canvas writes the colour with the state)", n.StateColor, "#868686")
	}
}

// withTerminalStateAdded 复制出厂画布并把状态追加到「终态状态清单」常量。
func withTerminalStateAdded(t *testing.T, flow []byte, state string) []byte {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(flow, &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	nodes, _ := doc["nodes"].([]any)
	patched := false
	for _, raw := range nodes {
		n, _ := raw.(map[string]any)
		data, _ := n["data"].(map[string]any)
		if data == nil {
			continue
		}
		if data["nickname"] != "终态状态清单" {
			continue
		}
		values, _ := data["values"].(map[string]any)
		if values == nil {
			t.Fatal("终态状态清单节点缺少 values")
		}
		cur, _ := values["value"].(string)
		values["value"] = cur + ";" + state
		patched = true
	}
	if !patched {
		t.Fatal("出厂画布缺少「终态状态清单」常量节点")
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("flow marshal: %v", err)
	}
	return out
}
