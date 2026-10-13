package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestSubsessionCheckCountsLiveChildren asserts the checker node counts
// direct children of the given session whose configured field hits the state
// list, filtering by host + agent, and passes the identity fields downstream.
func TestSubsessionCheckCountsLiveChildren(t *testing.T) {
	sh := sheet.New(5, nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "C1", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C2", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C3", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "OTHER", nil)
	sh.EnsureNodeForHost("other", "h1", "C4", []string{"P"})

	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	defer base.SetRuntime(nil)

	c1, _ := sh.Find("C1")
	c1.State = "subsession_working"
	c2, _ := sh.Find("C2")
	c2.State = "stopped"
	c3, _ := sh.Find("C3")
	c3.State = "stopped"

	out := SubsessionCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"working;subsession_working", "State")
	if out["count"] != 1 {
		t.Fatalf("count = %v, want 1 (only C1 live, C2 stopped, C4 other agent)", out["count"])
	}
	if out["hasActive"] != true {
		t.Fatalf("hasActive = %v, want true", out["hasActive"])
	}
	if out["sessionID"] != "P" || out["agent"] != "opencode" || out["host"] != "h1" {
		t.Fatalf("identity not passed through: %+v", out)
	}

	// No live child → false.
	c1.State = "stopped"
	out = SubsessionCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"working;subsession_working", "State")
	if out["count"] != 0 || out["hasActive"] != false {
		t.Fatalf("count = %v hasActive = %v, want 0/false", out["count"], out["hasActive"])
	}

	// Identity may be supplied by the record (agentType/hostID) instead.
	out = SubsessionCheck(map[string]any{"sessionID": "P", "agentType": "opencode", "hostID": "h1"},
		"working;subsession_working", "State")
	if out["agent"] != "opencode" || out["host"] != "h1" {
		t.Fatalf("agentType/hostID aliases not honored: %+v", out)
	}
}

// TestSubsessionCheckConfigDrivesCount asserts the count follows the node's
// configured state list and comparison field — both canvas data: a renamed
// live state counts when the list names it, a terminal state does not, an
// empty list is zero hits, and a blank field falls back to State.
func TestSubsessionCheckConfigDrivesCount(t *testing.T) {
	sh := sheet.New(5, nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "renamedLive", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "renamedTerminal", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "frozenChild", []string{"P"})

	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	defer base.SetRuntime(nil)

	ra, _ := sh.Find("renamedLive")
	ra.State = "running"
	rt, _ := sh.Find("renamedTerminal")
	rt.State = "removed"
	fz, _ := sh.Find("frozenChild")
	fz.State = "working"
	fz.Frozen = true

	out := SubsessionCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"running", "State")
	if out["count"] != 1 {
		t.Fatalf("count = %v, want 1 (the list names the renamed live state)", out["count"])
	}
	out = SubsessionCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"removed", "State")
	if out["count"] != 1 {
		t.Fatalf("count = %v, want 1 (the list names the renamed terminal state)", out["count"])
	}
	// Blank field falls back to State.
	out = SubsessionCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"working", "")
	if out["count"] != 1 {
		t.Fatalf("blank field must fall back to State: %v", out["count"])
	}
	// A non-state field can be compared too (frozen-child check wiring).
	out = SubsessionCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"true", "Frozen")
	if out["count"] != 1 {
		t.Fatalf("field=Frozen list=true count = %v, want 1", out["count"])
	}
	// Empty list = zero hits (no hardcoded fallback).
	out = SubsessionCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"}, "", "State")
	if out["count"] != 0 {
		t.Fatalf("empty list must be zero hits: %v", out["count"])
	}
}

// TestClearProgressNodeWipesFourFields asserts the Clear Progress node clears
// all four progress fields and passes the packet through.
func TestClearProgressNodeWipesFourFields(t *testing.T) {
	sh := sheet.New(5, nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	defer base.SetRuntime(nil)

	pct, secs := 42, int64(3600)
	sh.UpdateProgress("P", &pct, &secs)
	sh.SetProgressRemindedAt("P", 1234)

	out := ClearProgress(map[string]any{"sessionID": "P", "eventType": "boss_stop"})
	if out["cleared"] != true {
		t.Fatalf("cleared = %v, want true", out["cleared"])
	}
	if out["eventType"] != "boss_stop" {
		t.Fatalf("packet not passed through: %+v", out)
	}
	n, _ := sh.Find("P")
	if n.ProgressReportedAt != 0 || n.ProgressPercent != nil || n.RemainingSeconds != nil || n.ProgressRemindedAt != 0 {
		t.Fatalf("progress not cleared: %+v", n)
	}
}
