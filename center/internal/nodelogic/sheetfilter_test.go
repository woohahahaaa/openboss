package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// newQueryFilterSheet：三个会话——A(working)、B(stopped)、C(error)。
func newQueryFilterSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	t.Cleanup(func() { base.SetRuntime(nil) })
	sh.EnsureNodeForHost("opencode", "h1", "A", nil)
	sh.EnsureNodeForHost("opencode", "h1", "B", nil)
	sh.EnsureNodeForHost("opencode", "h1", "C", nil)
	base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "B", WriteField: "State", NewValue: "stopped", Mode: "writeThenRead"})
	base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C", WriteField: "State", NewValue: "error", Mode: "writeThenRead"})
	return sh
}

// TestSessionSheet筛选MultiValue 按状态多值筛：分号任一命中保留；输出固定形状。
func TestSessionSheet筛选MultiValue(t *testing.T) {
	newQueryFilterSheet(t)
	out := sessionSheetQueryAll("", "State", "working;error")
	if out["count"] != 2 {
		t.Fatalf("计数 = %v, want 2（A+C）", out["count"])
	}
	arr, _ := out["items"].([]any)
	ids := map[string]bool{}
	for _, it := range arr {
		m, _ := it.(map[string]any)
		ids[m["sessionID"].(string)] = true
	}
	if !ids["A"] || !ids["C"] || ids["B"] {
		t.Fatalf("命中集 = %v, want A+C", ids)
	}
	// 输出形状固定：每元素是记录快照 JSON（含 State 等字段）。
	first, _ := arr[0].(map[string]any)
	if first["State"] == "" || first["sessionID"] == "" {
		t.Fatalf("元素应为记录快照 JSON: %v", first)
	}
	// 固定输出键：数组 / 计数 / 筛选字段 / 筛选值 / mode=筛选。
	if out["mode"] != "filter" || out["filterField"] != "State" || out["filterValues"] != "working;error" {
		t.Fatalf("输出元数据 = %v", out)
	}
}

// TestSessionSheet筛选EmptyAll 值留空 = 全部记录。
func TestSessionSheet筛选EmptyAll(t *testing.T) {
	newQueryFilterSheet(t)
	out := sessionSheetQueryAll("", "State", "")
	if out["count"] != 3 {
		t.Fatalf("留空应筛出全部, 计数 = %v", out["count"])
	}
}

// TestSessionSheet筛选DefaultField 字段留空默认 State。
func TestSessionSheet筛选DefaultField(t *testing.T) {
	newQueryFilterSheet(t)
	out := sessionSheetQueryAll("", "", "working")
	if out["filterField"] != "State" || out["count"] != 1 {
		t.Fatalf("默认字段 = %v / 计数 = %v", out["filterField"], out["count"])
	}
}

// TestSessionSheet筛选RunnerDispatchAux 分发 + 常量外接值优先于配置值。
func TestSessionSheet筛选RunnerDispatchAux(t *testing.T) {
	newQueryFilterSheet(t)
	out, err := runNode(base.NodeContext{
		ID:   "test#筛选",
		Name: "Session Sheet",
		Values: map[string]string{
			"op":           "read",
			"outputMode":   "all",
			"filterField":  "State",
			"filterValues": "working",
		},
		Packet: map[string]any{},
		Aux: map[string]map[string]any{
			"test#筛选": {"filterValues": map[string]any{"value": "stopped;error"}},
		},
	})
	if err != nil {
		t.Fatalf("runNode: %v", err)
	}
	if out["count"] != 2 {
		t.Fatalf("常量外接 stopped;error 应命中 2 条, 计数 = %v", out["count"])
	}
	if out["filterValues"] != "stopped;error" {
		t.Fatalf("应以常量外接值为准: %v", out["filterValues"])
	}
}

// TestSessionSheet筛选NoRuntime 无表降级：空数组、不 panic。
func TestSessionSheet筛选NoRuntime(t *testing.T) {
	base.SetRuntime(nil)
	base.SetSheet(nil) // SetRuntime(nil) 不清 sheet 引用，显式解绑
	t.Cleanup(func() { base.SetSheet(nil) })
	out := sessionSheetQueryAll("", "State", "working")
	if out["count"] != 0 {
		t.Fatalf("无表计数 = %v, want 0", out["count"])
	}
	if arr, _ := out["items"].([]any); arr == nil || len(arr) != 0 {
		t.Fatalf("数组应为空: %v", out["items"])
	}
}
