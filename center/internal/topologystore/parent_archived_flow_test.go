// 出厂画布的父级归档分支（入口2 逐条查证 EYE）端到端：
// 自己不是 archived 时读父记录，父为 archived/parent_archived → 落
// parent_archived；自己的 archived 优先于 parent_archived；父正常/无父不受影响。
package topologystore

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func TestBuiltinFlowParentArchived(t *testing.T) {
	sh := sheet.New(5, nil)
	for _, id := range []string{"P", "C", "R", "P2", "C2", "P3", "C3", "E", "E2"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	// 父链：C→P（父归档）、C2→P2（父归档 + 自己归档）、C3→P3（父正常）、
	// E→P（父归档，但查询出错）、E2→P3（父正常，查询出错）。
	sh.EnsureNodeForHost("opencode", "h1", "C", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C2", []string{"P2"})
	sh.EnsureNodeForHost("opencode", "h1", "C3", []string{"P3"})
	sh.EnsureNodeForHost("opencode", "h1", "E", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "E2", []string{"P3"})
	writeState := func(id, state string) {
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: state, Mode: "writeThenRead",
		})
	}
	// 轮询剧本：C2 自己的结果 archived（优先）；E/E2 查询出错（防抖 3 次后落
	// system_error）；父 P/P2 由 EYE 上报 archived；其余 ok。
	res := map[string]string{"C2": "archived", "P": "archived", "P2": "archived", "E": "error", "E2": "error"}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(_host, _agent, sid string) (string, string, map[string]string) {
			if r, ok := res[sid]; ok {
				return r, "", nil
			}
			return "ok", "", nil
		},
	})
	defer base.SetRuntime(nil)
	// 落表行走画布写入面，先绑定活动表运行时再写（Go 不再给新行写默认状态：
	// 创建出来的行状态为空，播种必须显式写）。
	for _, id := range []string{"C", "R", "C2", "C3", "P3", "E", "E2"} {
		writeState(id, "working")
	}
	writeState("P", "archived")
	writeState("P2", "archived")

	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	if err := eng.RunPollResult(map[string]any{}); err != nil {
		t.Fatalf("RunPollResult: %v", err)
	}

	state := func(id string) (string, string) {
		n, ok := sh.Find(id)
		if !ok {
			t.Fatalf("session %s missing from sheet", id)
		}
		return n.State, n.StateColor
	}
	if s, _ := state("C"); s != "parent_archived" {
		t.Fatalf("C (parent archived) → %q, want parent_archived", s)
	}
	if _, c := state("C"); c != "#868686" {
		t.Fatalf("C StateColor = %q, want #868686", c)
	}
	if s, _ := state("C2"); s != "archived" {
		t.Fatalf("C2 (own archived) → %q, want archived (own beats parent)", s)
	}
	if s, _ := state("C3"); s != "working" {
		t.Fatalf("C3 (parent working) → %q, want working", s)
	}
	if s, _ := state("R"); s != "working" {
		t.Fatalf("R (root) → %q, want working", s)
	}
	// 查询出错有防抖：一轮出错不再直接落 error（连续 3 轮才落，
	// 期间保持原状态），父归档判定也不参与。
	if s, _ := state("E"); s != "working" {
		t.Fatalf("E (one query error, parent archived) → %q, want working (debounce)", s)
	}
	if s, _ := state("E2"); s != "working" {
		t.Fatalf("E2 (one query error) → %q, want working (debounce)", s)
	}
	if s, _ := state("P"); s != "archived" {
		t.Fatalf("P mutated to %q, want archived", s)
	}
	// 第三轮连续出错 → 防抖阈值到达，落 system_error（system_error 不在查询
	// 请求清单里：之后不再轮询，也不需要广播/兜底回答来判 not_found；复活靠
	// EYE 上报的复活链）。
	for i := 0; i < 2; i++ {
		if err := eng.RunPollResult(map[string]any{}); err != nil {
			t.Fatalf("RunPollResult #%d: %v", i+2, err)
		}
	}
	if s, _ := state("E"); s != "system_error" {
		t.Fatalf("E after 3 error cycles → %q, want system_error", s)
	}
	if s, _ := state("E2"); s != "system_error" {
		t.Fatalf("E2 after 3 error cycles → %q, want system_error", s)
	}
}
