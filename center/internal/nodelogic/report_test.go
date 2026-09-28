package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestNodeReportDecision_bossQuietPinsConsoleLine 锁定节点直报契约：boss 工具
// 的 boss_quiet 分支不发 wire 帧，console 的这一行只能来自 BossTool 节点内的
// base.ReportDecision 上报。
func TestNodeReportDecision_bossQuietPinsConsoleLine(t *testing.T) {
	dl := debuglog.New("")
	base.SetReporter(dl)
	defer base.SetReporter(nil)
	base.SetRuntime(&base.Runtime{
		Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
			return true, "调用 boss 工具：boss_quiet（session=s-1，静默阈值 300s）"
		},
	})
	defer base.SetRuntime(nil)

	out, err := runNode(base.NodeContext{
		ID:     "test#BossTool",
		Name:   "BossTool",
		Packet: map[string]any{"sessionID": "s-1", "eventType": "boss_quiet", "minutes": float64(5)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if out["success"] != true {
		t.Fatalf("out = %v", out)
	}
	events := dl.ListFiltered(debuglog.Filter{Class: debuglog.ClassWatchdog}, 10)
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1", len(events))
	}
	e := events[0]
	if e.Type != debuglog.TypeNodeBossQuiet || e.SessionID != "s-1" {
		t.Fatalf("event = %+v", e)
	}
	if e.Detail == "" {
		t.Fatal("detail is empty")
	}
}

// TestNodeReportDecision_otherBossCommandsNotReported 锁定去重边界：boss_stop /
// boss_progress 会发 wire 帧（captureResult 已记账），节点不得重复上报。
func TestNodeReportDecision_otherBossCommandsNotReported(t *testing.T) {
	dl := debuglog.New("")
	base.SetReporter(dl)
	defer base.SetReporter(nil)
	base.SetRuntime(&base.Runtime{
		Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
			return true, "ok"
		},
	})
	defer base.SetRuntime(nil)

	for _, cmd := range []string{"boss_stop", "boss_progress"} {
		if _, err := runNode(base.NodeContext{
			ID:     "test#BossTool",
			Name:   "BossTool",
			Packet: map[string]any{"sessionID": "s-1", "eventType": cmd},
		}); err != nil {
			t.Fatal(err)
		}
	}
	if events := dl.List(10); len(events) != 0 {
		t.Fatalf("events = %d, want 0 (wire-layer capture owns these)", len(events))
	}
}

// TestSessionSheetWriteReports pins that a write that actually lands reports a
// node_sheet_write decision; a read or a miss writes nothing and reports none.
func TestSessionSheetWriteReports(t *testing.T) {
	dl := debuglog.New("")
	base.SetReporter(dl)
	defer base.SetReporter(nil)

	sh := newTestSheet(t)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "s-1", nil)

	runSessionSheet := func(packet map[string]any, values map[string]string) {
		t.Helper()
		if _, err := runNode(base.NodeContext{
			ID: "test#Session Sheet", Name: "Session Sheet", Values: values, Packet: packet,
		}); err != nil {
			t.Fatal(err)
		}
	}
	// 命中并写入。
	runSessionSheet(map[string]any{"sessionID": "s-1"},
		map[string]string{"op": "write", "writeFields": "QuietSeconds", "newValues": "60"})
	// 只读：不报。
	runSessionSheet(map[string]any{"sessionID": "s-1"}, map[string]string{"op": "read"})
	// 未命中：不报。
	runSessionSheet(map[string]any{"sessionID": "nope"},
		map[string]string{"op": "write", "writeFields": "QuietSeconds", "newValues": "60"})

	events := dl.ListFiltered(debuglog.Filter{}, 10)
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1", len(events))
	}
	if events[0].Type != debuglog.TypeNodeSheetWrite || events[0].SessionID != "s-1" {
		t.Fatalf("event = %+v", events[0])
	}
}

// TestSessionSheetDeleteReports pins the delete branch's node_sheet_delete row.
func TestSessionSheetDeleteReports(t *testing.T) {
	dl := debuglog.New("")
	base.SetReporter(dl)
	defer base.SetReporter(nil)

	sh := newTestSheet(t)
	removed := ""
	base.SetRuntime(&base.Runtime{Sheet: sh, RemoveSession: func(id string) { removed = id }})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "s-1", nil)

	if _, err := runNode(base.NodeContext{
		ID:     "test#Session Sheet",
		Name:   "Session Sheet",
		Values: map[string]string{"op": "delete"},
		Packet: map[string]any{"sessionID": "s-1"},
	}); err != nil {
		t.Fatal(err)
	}
	if removed != "s-1" {
		t.Fatalf("removed = %q", removed)
	}
	events := dl.ListFiltered(debuglog.Filter{}, 10)
	if len(events) != 1 || events[0].Type != debuglog.TypeNodeSheetDelete {
		t.Fatalf("events = %+v", events)
	}
}

// TestReportEyeEvent_pinsConsoleRow 锁定入口1 迁移：EyeEvent 节点上报事件事实，
// kind=frame + 语义 type，detail 与 WS captureInbound 同文案。
func TestReportEyeEvent_pinsConsoleRow(t *testing.T) {
	dl := debuglog.New("")
	base.SetDebugLog(baseDebugLogFunc(func(e base.DebugEvent) {
		dl.Append(debuglog.DebugEvent{
			TS: e.TS, Direction: e.Direction, Kind: e.Kind, Type: e.Type,
			SessionID: e.SessionID, Agent: e.Agent, HostID: e.HostID,
			Event: e.Event, Detail: e.Detail,
		})
	}))
	defer base.SetDebugLog(nil)

	if _, err := runNode(base.NodeContext{
		ID:   "test#EyeEvent",
		Name: "EyeEvent",
		Packet: map[string]any{
			"sessionID": "s-1", "eventType": "agent_tool_call",
			"agent": "opencode", "host": "h1", "toolName": "bash",
		},
	}); err != nil {
		t.Fatal(err)
	}
	events := dl.List(10)
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1", len(events))
	}
	e := events[0]
	if e.Kind != debuglog.KindFrame || e.Type != debuglog.TypeAgentToolCall ||
		e.SessionID != "s-1" || e.Agent != "opencode" || e.HostID != "h1" {
		t.Fatalf("event = %+v", e)
	}
	if e.Detail != "调用工具 bash" {
		t.Fatalf("detail = %q", e.Detail)
	}
	if e.Direction != debuglog.DirIn {
		t.Fatalf("direction = %q", e.Direction)
	}
}

// TestReportEyeEvent_skipsUnknownEvents：画布内部合成事件（无语义映射）不进 console。
func TestReportEyeEvent_skipsUnknownEvents(t *testing.T) {
	dl := debuglog.New("")
	base.SetDebugLog(baseDebugLogFunc(func(e base.DebugEvent) {
		dl.Append(debuglog.DebugEvent{Type: e.Type})
	}))
	defer base.SetDebugLog(nil)

	if _, err := runNode(base.NodeContext{
		ID:     "test#EyeEvent",
		Name:   "EyeEvent",
		Packet: map[string]any{"sessionID": "s-1", "eventType": "synthetic_internal"},
	}); err != nil {
		t.Fatal(err)
	}
	if events := dl.List(10); len(events) != 0 {
		t.Fatalf("events = %d, want 0", len(events))
	}
}

// baseDebugLogFunc 把函数适配成 base 的 debuglogGlobal（测试用）。
type baseDebugLogFunc func(e base.DebugEvent)

func (f baseDebugLogFunc) Append(e base.DebugEvent) { f(e) }

// newTestSheet 建一张空活动表（与 entry1_test 同模式）。
func newTestSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	return sheet.New(5, nil)
}
