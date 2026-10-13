package nodelogic

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// newCreateSheet 建一张空活动表并接上 runtime，测试结束自动解绑。
func newCreateSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	t.Cleanup(func() {
		base.SetRuntime(nil)
		base.SetSheet(nil)
	})
	return sh
}

// seedActive replaced the deleted activity writer in fixtures: it wires the
// node chain through the live state-neutral observer and stamps the activity
// clock (the observer itself never moves it).
func seedActive(sh *sheet.Sheet, id string, ancestors []string, now int64) {
	sh.EnsureNodeForHost("", "", id, ancestors)
	sh.SetLastActivityAt(id, now)
	for _, a := range ancestors {
		if a == "" || a == id {
			break
		}
		sh.SetLastActivityAt(a, now)
	}
}

// TestSessionSheetCreateIfMissing：勾选「无记录则新建」后，定位不到记录时按
// 三身份 + parentSessionID 建行，CreateValues 的字段（含 now 宏）落进新行。
func TestSessionSheetCreateIfMissing(t *testing.T) {
	sh := newCreateSheet(t)
	res := SessionSheet(map[string]any{
		"sessionID": "C1", "agent": "opencode", "host": "h1", "parentSessionID": "P1",
	}, "sessionID;agent;host", "write", "", "",
		true, `{"QuietSeconds":"300","LastValidAt":"now"}`, "")

	if created, _ := res["created"].(bool); !created {
		t.Fatalf("created = false, want true; res=%v", res)
	}
	n, ok := sh.Find("C1")
	if !ok {
		t.Fatal("record not created")
	}
	if n.Agent != "opencode" || n.HostID != "h1" {
		t.Fatalf("identity = %q/%q, want opencode/h1", n.Agent, n.HostID)
	}
	if n.QuietSeconds != 300 || n.LastValidAt == 0 {
		t.Fatalf("create fields = quiet=%d last=%d, want 300/now", n.QuietSeconds, n.LastValidAt)
	}
	if n.Parent == nil || n.Parent.SessionID != "P1" {
		t.Fatalf("parent = %+v, want P1", n.Parent)
	}
	if _, ok := sh.Find("P1"); !ok {
		t.Fatal("direct parent placeholder not materialized")
	}
}

// TestSessionSheetCreateOnlyWhenMissing：写字段留空 + 勾新建 = 只建不改——
// 命中已有记录时一个字段都不动；新建时写入字段照常生效。
func TestSessionSheetCreateOnlyWhenMissing(t *testing.T) {
	sh := newCreateSheet(t)
	seedActive(sh, "S1", nil, 1000)
	// 停止行按画布 停止写入值 的字段直接盖：Go 侧停止写手已删除。
	if n, ok := sh.Find("S1"); ok {
		n.State = "stopped"
		n.StateClass = sheet.StateClassTerminal
		n.EndAt = 2000
	}

	res := SessionSheet(map[string]any{"sessionID": "S1", "agent": "opencode", "host": "h1"},
		"sessionID", "write", "", "", true, `{"State":"working"}`, "")
	if created, _ := res["created"].(bool); created {
		t.Fatalf("existing record must not be recreated: %v", res)
	}
	n, _ := sh.Find("S1")
	if n.State != "stopped" || n.EndAt != 2000 {
		t.Fatalf("existing record touched: state=%q endAt=%d", n.State, n.EndAt)
	}

	// 新建时写入字段照常生效（boss_stop 型：不存在就建成 stopped）。
	if _, ok := sh.Find("S2"); ok {
		t.Fatal("precondition: S2 must not exist")
	}
	SessionSheet(map[string]any{"sessionID": "S2", "agent": "opencode", "host": "h1"},
		"sessionID;agent;host", "write", "State;EndAt", "stopped;now", true, "", "")
	n2, ok := sh.Find("S2")
	if !ok {
		t.Fatal("S2 not created")
	}
	if n2.State != "stopped" || n2.EndAt == 0 {
		t.Fatalf("created write not applied: state=%q endAt=%d", n2.State, n2.EndAt)
	}
}

// TestSessionSheetCreateCarriesIdentityWhenMatchIsSessionIDOnly：matchFields
// 只配 sessionID 时（例如 boss 前置的只建不改节点），建行仍从事件包取
// agent/host 一起写入——否则建出来的行进不了 agent 分组、列表里看不到。
func TestSessionSheetCreateCarriesIdentityWhenMatchIsSessionIDOnly(t *testing.T) {
	sh := newCreateSheet(t)
	SessionSheet(map[string]any{"sessionID": "B1", "agent": "opencode", "host": "h1"},
		"sessionID", "write", "", "", true, "", "")
	n, ok := sh.Find("B1")
	if !ok {
		t.Fatal("B1 not created")
	}
	if n.Agent != "opencode" || n.HostID != "h1" {
		t.Fatalf("identity = %q/%q, want opencode/h1", n.Agent, n.HostID)
	}
}

// TestSessionSheetReadPassesUpstreamPacket：读节点输出透传上游包（事件字段
// 穿过多级读节点），记录里的非空字段覆盖同名键。
func TestSessionSheetReadPassesUpstreamPacket(t *testing.T) {
	sh := newCreateSheet(t)
	seedActive(sh, "S1", nil, 1000)
	// 行先落在画布的正常在跑写下（Go 创建行不再写任何状态）。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S1",
		WriteField: "State", NewValue: "working", Mode: "writeThenRead",
	})

	out := SessionSheet(map[string]any{
		"sessionID": "S1", "agent": "opencode", "host": "h1",
		"eventType": "agent_text_output", "parentSessionID": "P1",
	}, "sessionID", "read", "", "", false, "", "")
	if out["eventType"] != "agent_text_output" || out["parentSessionID"] != "P1" {
		t.Fatalf("upstream fields lost: %v", out)
	}
	if out["State"] != "working" {
		t.Fatalf("record field missing: State=%v", out["State"])
	}
}

// TestSessionSheetReadOverridesStaleUpstreamFields 记录字段覆盖上游同名键：
// 读后写循环里，旧包里的 NotFoundStreak 不能盖住刚读到的值。
func TestSessionSheetReadOverridesStaleUpstreamFields(t *testing.T) {
	sh := newCreateSheet(t)
	seedActive(sh, "S1", nil, 1000)
	for i := 0; i < 5; i++ {
		sh.IncReminderedCount("S1")
	}
	out := SessionSheet(map[string]any{"sessionID": "S1", "ReminderedCount": float64(0)},
		"sessionID", "read", "", "", false, "", "")
	if out["ReminderedCount"] != 5 {
		t.Fatalf("stale upstream value won: ReminderedCount=%v", out["ReminderedCount"])
	}
}

// TestSessionSheetCreateFromConstantChain：常量节点在入口前求值，经
// in:createValues 外接输入口把新建字段送进 Session Sheet 写节点。
func TestSessionSheetCreateFromJSONNodeChain(t *testing.T) {
	sh := newCreateSheet(t)
	doc, err := json.Marshal(map[string]any{
		"layoutV": 1,
		"nodes": []any{
			map[string]any{"id": "eye", "type": "function", "data": map[string]any{"node": map[string]any{"id": "eye", "name": "Eye Event"}, "values": map[string]any{}}},
			map[string]any{"id": "js", "type": "function", "data": map[string]any{"node": map[string]any{"id": "js", "name": "Constant"}, "values": map[string]any{"valueType": "json", "value": `{"QuietSeconds":"120"}`}}},
			map[string]any{"id": "w", "type": "function", "data": map[string]any{"node": map[string]any{"id": "w", "name": "Session Sheet"}, "values": map[string]any{
				"op": "write", "matchFields": "sessionID;agent;host", "writeFields": "", "newValues": "", "createIfMissing": "true",
			}}},
		},
		"edges": []any{
			map[string]any{"id": "e1", "source": "eye", "target": "w", "sourceHandle": "out", "targetHandle": "in:data"},
			map[string]any{"id": "e2", "source": "js", "target": "w", "sourceHandle": "out", "targetHandle": "in:createValues"},
		},
	})
	if err != nil {
		t.Fatalf("marshal flow: %v", err)
	}
	eng, err := base.NewEngine(doc, NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "N1", "agent": "opencode", "host": "h1", "parentSessionID": "P1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	n, ok := sh.Find("N1")
	if !ok {
		t.Fatal("N1 not created by the chain")
	}
	if n.QuietSeconds != 120 {
		t.Fatalf("QuietSeconds = %d, want 120 (from JSON node)", n.QuietSeconds)
	}
	if n.Parent == nil || n.Parent.SessionID != "P1" {
		t.Fatalf("parent = %+v, want P1", n.Parent)
	}
}

// TestSessionSheetWriteFromJSONPort：写入值口（JSON 对象）——命中与新建共用
// 同一份；新建时与「新建补充」口合并，重复字段以写入值优先；宏 now/+1/{字段}
// 照旧；JSON 解析失败 = 不写、不回退旧配置。
func TestSessionSheetWriteFromJSONPort(t *testing.T) {
	sh := newCreateSheet(t)
	seedActive(sh, "W1", nil, 1000)

	// 命中：按 JSON 写入（含 now 宏）。
	SessionSheet(map[string]any{"sessionID": "W1"}, "sessionID", "write", "", "",
		false, "", `{"State":"error","EndAt":"now"}`)
	n, _ := sh.Find("W1")
	if n.State != "error" || n.EndAt == 0 {
		t.Fatalf("json write missed: state=%q endAt=%d", n.State, n.EndAt)
	}

	// {字段} 引用照旧从上游包取值。
	SessionSheet(map[string]any{"sessionID": "W1", "item": map[string]any{"title": "任务B"}},
		"sessionID", "write", "", "", false, "", `{"SessionName":"{item.title}"}`)
	if n.SessionName != "任务B" {
		t.Fatalf("ref macro broken: %q", n.SessionName)
	}

	// 新建：身份 + 新建补充 + 写入值；State 冲突时写入值（working）优先。
	SessionSheet(map[string]any{"sessionID": "W2", "agent": "opencode", "host": "h1"},
		"sessionID;agent;host", "write", "", "", true,
		`{"State":"initial","QuietSeconds":"300"}`, `{"State":"working"}`)
	n2, ok := sh.Find("W2")
	if !ok {
		t.Fatal("W2 not created")
	}
	if n2.State != "working" {
		t.Fatalf("write values must win: State=%q", n2.State)
	}
	if n2.QuietSeconds != 300 {
		t.Fatalf("create supplement lost: QuietSeconds=%d", n2.QuietSeconds)
	}
	if n2.Agent != "opencode" || n2.HostID != "h1" {
		t.Fatalf("identity lost: %q/%q", n2.Agent, n2.HostID)
	}

	// +1 宏照旧。
	SessionSheet(map[string]any{"sessionID": "W1"}, "sessionID", "write", "", "", false, "", `{"RemindFailedCount":"+1"}`)
	if n.RemindFailedCount != 1 {
		t.Fatalf("+1 macro broken: %d", n.RemindFailedCount)
	}

	// 写入值 JSON 坏：不写、不回退旧配置。
	SessionSheet(map[string]any{"sessionID": "W1"}, "sessionID", "write", "State", "sick", false, "", `not-json`)
	if n.State != "error" {
		t.Fatalf("broken json must not write: State=%q", n.State)
	}
}

// 写入值 JSON 里的 null = 清空字段（不是「不写」）：指针字段清成 nil
// （清 0 会被 remainingSeconds<=0 这类规则误判成已完成），值字段清成零值；
// 空串照旧 = 不写。
func TestSessionSheetWriteNullClearsFields(t *testing.T) {
	sh := newCreateSheet(t)
	seedActive(sh, "N1", nil, 1000)
	pct := 50
	rem := int64(600)
	sh.UpdateProgress("N1", &pct, &rem)
	sh.SetProgressRemindedAt("N1", 4000)
	n, _ := sh.Find("N1")
	n.ProgressReportedAt = 3000
	n.QuietSeconds = 300

	SessionSheet(map[string]any{"sessionID": "N1"}, "sessionID", "write", "", "", false, "",
		`{"State":"stopped","ProgressPercent":null,"RemainingSeconds":null,"ProgressReportedAt":null,"ProgressRemindedAt":null,"QuietSeconds":null}`)
	if n.State != "stopped" {
		t.Fatalf("state write lost: %q", n.State)
	}
	if n.ProgressPercent != nil || n.RemainingSeconds != nil {
		t.Fatalf("pointer fields must clear to nil: %v/%v", n.ProgressPercent, n.RemainingSeconds)
	}
	if n.ProgressReportedAt != 0 || n.ProgressRemindedAt != 0 || n.QuietSeconds != 0 {
		t.Fatalf("value fields must clear to zero: %d/%d/%d", n.ProgressReportedAt, n.ProgressRemindedAt, n.QuietSeconds)
	}
	// 空串照旧不写。
	SessionSheet(map[string]any{"sessionID": "N1"}, "sessionID", "write", "", "", false, "", `{"State":""}`)
	if n.State != "stopped" {
		t.Fatalf("empty string must not write: %q", n.State)
	}
}
