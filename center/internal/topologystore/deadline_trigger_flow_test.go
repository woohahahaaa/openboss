// 静默截止触发（1s 扫表链）端到端：Go 侧的 quiet-deadline 定时器与其唤醒
// 通道已删除，触发条件搬到画布上——
// 「判断静默截止」读 LastActivityAgo >= QuietSeconds、Frozen=false、
// ReminderedCount < 上限，命中后进入既有的静默提醒门（判断静默达标）与发送
// 节点。发送节点只有一条入边，同一拍不会双发。
package topologystore

import (
	"encoding/json"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestBuiltinFlowSweepDeadlineTrigger: a quiet active session is reminded by
// one sweep (no Go timer); a frozen parent and a terminal session are not; and
// the shared reminder gate never double-sends within a sweep (the deadline node
// is Condition#9's only data input).
func TestBuiltinFlowSweepDeadlineTrigger(t *testing.T) {
	sh := sheet.New(5, nil)
	var mu sync.Mutex
	sent := map[string]int{}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		SendReminder: func(sid, _ string) bool {
			mu.Lock()
			sent[sid]++
			mu.Unlock()
			return true
		},
		RemindText:    func(source, sid string) string { return source + "@" + sid },
		RemoveSession: func(sid string) { sh.Remove(sid) },
	})
	t.Cleanup(func() { base.SetRuntime(nil) })

	now := time.Now().Unix()
	seed := func(id, state, class string, quiet, lastValid, count int64, frozen bool) {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State;StateClass;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt",
			NewValue:   state + ";" + class + ";" + strconv.FormatInt(quiet, 10) + ";" + strconv.FormatInt(lastValid, 10) + ";" + strconv.FormatInt(count, 10) + ";0",
			Mode:       "writeThenRead",
		})
		if frozen {
			if n, _ := sh.Find(id); n != nil {
				n.Frozen = true
			}
		}
	}
	// Quiet active leaf: the deadline has passed → reminded by this sweep.
	seed("quiet", "working", sheet.StateClassActive, 5, now-100, 0, false)
	// Frozen parent with a live child: never reminded while frozen.
	seed("frozen", "working", sheet.StateClassActive, 5, now-100, 0, true)
	sh.EnsureNodeForHost("opencode", "h1", "frozenChild", []string{"frozen"})
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "frozenChild",
		WriteField: "StateClass", NewValue: sheet.StateClassActive, Mode: "writeThenRead",
	})
	// Terminal session with an overdue clock: exempt.
	seed("stopped", "stopped", sheet.StateClassTerminal, 5, now-100, 0, false)

	runSweepOnce(t, BuiltinDefaultFlow())

	mu.Lock()
	quietSent, frozenSent, stoppedSent := sent["quiet"], sent["frozen"], sent["stopped"]
	mu.Unlock()
	if quietSent != 1 {
		t.Fatalf("quiet active session must be reminded once by the sweep, got %d", quietSent)
	}
	if frozenSent != 0 {
		t.Fatalf("frozen parent must not be reminded, got %d", frozenSent)
	}
	if stoppedSent != 0 {
		t.Fatalf("terminal session must not be reminded, got %d", stoppedSent)
	}
	if n, _ := sh.Find("quiet"); n.ReminderedCount != 1 || n.LastRemindedAt <= 0 {
		t.Fatalf("quiet reminder not accounted: count=%d lastAt=%d", n.ReminderedCount, n.LastRemindedAt)
	}

	// No double reminder within one cycle: one more sweep must not re-send
	// (the cooldown anchor now blocks the shared gate).
	runSweepOnce(t, BuiltinDefaultFlow())
	mu.Lock()
	after := sent["quiet"]
	mu.Unlock()
	if after != 1 {
		t.Fatalf("quiet session reminded twice (%d) — the deadline path and the gate must share one send", after)
	}
}

// TestBuiltinFlowDeadlineFeedsSharedReminderGate pins the canvas wiring: the
// deadline condition is the only path into the reminder gate (Condition#9),
// and its own data input comes from the sweep's group port.
func TestBuiltinFlowDeadlineFeedsSharedReminderGate(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				CustomTitle string `json:"customTitle"`
				Parent      string `json:"parent"`
			} `json:"data"`
		} `json:"nodes"`
		Edges []struct {
			Source       string `json:"source"`
			SourceHandle string `json:"sourceHandle"`
			Target       string `json:"target"`
			TargetHandle string `json:"targetHandle"`
		} `json:"edges"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	const deadlineNode = "center/internal/nodelogic/condition.go#Condition#34"
	const gateNode = "center/internal/nodelogic/condition.go#Condition#9"
	found := false
	dataInput := false
	inbound := 0
	for _, e := range doc.Edges {
		if e.Target == gateNode && e.TargetHandle == "in:data" {
			inbound++
			if e.Source == deadlineNode && e.SourceHandle == "out:deadlinePassed" {
				found = true
			}
		}
		if e.Target == deadlineNode && e.Source == "port-in-group-default-7-18" {
			dataInput = true
		}
	}
	if !found {
		t.Fatal("判断静默截止 must feed 判断静默达标 via out:deadlinePassed")
	}
	if !dataInput {
		t.Fatal("判断静默截止 must receive the per-session packet from the 静默提醒 group port")
	}
	if inbound != 1 {
		t.Fatalf("reminder gate must have exactly one data input (deadline), got %d", inbound)
	}
	parented := false
	for _, n := range doc.Nodes {
		if n.ID == deadlineNode && n.Data.Parent == "group-default-7" {
			parented = true
		}
	}
	if !parented {
		t.Fatal("判断静默截止 must live inside the 静默提醒 group")
	}
}
