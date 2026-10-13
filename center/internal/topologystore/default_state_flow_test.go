// 新建默认状态回填（曾经的 1s 扫表链分支）已删除：Go 创建行只建行 + 出生
// 时钟（状态为空 = 「画布还没盖过章」），画布也不再给空状态行盖任何默认值
// ——状态由入口 1 的活动/复活链在真实事件里盖章。这里把行为（扫表链不碰空
// 状态行）与出厂画布上没有这条分支都钉住，防止回填链路被重新引入。
package topologystore

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// TestBuiltinFlowDoesNotBackfillDefaultState: a stateless row is left exactly
// as Go created it by the sweep (no State/StateColor default), while rows that
// already carry a state stay exactly as written.
func TestBuiltinFlowDoesNotBackfillDefaultState(t *testing.T) {
	sh := newGraceSheet(t)
	// Stateless row: EnsureNodeForHost writes no lifecycle field, so this is
	// the state a Go-created row is really in.
	sh.EnsureNodeForHost("opencode", "h1", "stateless", nil)
	stateless, ok := sh.Find("stateless")
	if !ok || stateless.State != "" || stateless.StateColor != "" {
		t.Fatalf("fixture row should start stateless: %+v", stateless)
	}
	// Rows that already carry a state: a canvas stop and a canvas-renamed
	// state. Neither may be rewritten by the sweep.
	seed := func(id, fields, values string) {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: fields, NewValue: values, Mode: "writeThenRead",
		})
	}
	seed("stopped", "State", "stopped")
	seed("renamed", "State", "rolling_now")

	runSweepOnce(t, BuiltinDefaultFlow())

	n, ok := sh.Find("stateless")
	if !ok {
		t.Fatal("stateless row disappeared")
	}
	if n.State != "" || n.StateColor != "" {
		t.Fatalf("the sweep must not backfill a default state: state=%q color=%q", n.State, n.StateColor)
	}
	if n.LastValidAt <= 0 {
		t.Fatalf("the row must keep its born clock: %+v", n)
	}

	// A second sweep must not churn the row either.
	before := *n
	runSweepOnce(t, BuiltinDefaultFlow())
	after, _ := sh.Find("stateless")
	if after.State != before.State || after.StateColor != before.StateColor || after.LastValidAt != before.LastValidAt {
		t.Fatalf("further sweeps rewrote the stateless row: %+v -> %+v", before, after)
	}

	// The guarded rows stayed exactly as written.
	if got, _ := sh.Find("stopped"); got.State != "stopped" {
		t.Fatalf("stopped row was rewritten: state=%q", got.State)
	}
	if got, _ := sh.Find("renamed"); got.State != "rolling_now" {
		t.Fatalf("renamed state was rewritten: state=%q", got.State)
	}
}

// TestBuiltinFlowHasNoDefaultStateBranch pins the removal on the stored canvas:
// the old 默认状态回填 card (判断状态为空 → 回填默认状态 ← 默认状态写入值) and
// its wiring are gone, so the sweep can never re-acquire a backfill step.
func TestBuiltinFlowHasNoDefaultStateBranch(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				CustomTitle string                     `json:"customTitle"`
				Title       string                     `json:"title"`
				Values      map[string]json.RawMessage `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
		Edges []struct {
			Source string `json:"source"`
			Target string `json:"target"`
		} `json:"edges"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	banned := map[string]bool{"判断状态为空": true, "默认状态写入值": true, "回填默认状态": true, "默认状态回填": true}
	for _, n := range doc.Nodes {
		if banned[n.Data.CustomTitle] || banned[n.Data.Title] {
			t.Fatalf("默认状态回填分支的节点仍在画布上：%s（%q）", n.ID, n.Data.CustomTitle)
		}
	}
	// The branch's route handle would survive on any leftover edge/condition.
	if raw := string(BuiltinDefaultFlow()); strings.Contains(raw, "stateUnset") {
		t.Fatalf("画布仍引用回填分支的分路 stateUnset")
	}
}
