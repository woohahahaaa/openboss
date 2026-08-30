// Tests for the selection gate's by_host grouping semantics and the
// identity-based by_process path. by_host (the WorkBuddy plugin shape:
// PID=0 Electron hosts spawn one EYE child per session) selects the whole
// host GROUP, never one child — otherwise sibling sessions from the same
// host get rejected. by_process keeps the legacy PID / now optional
// identity pin for OpenCode-style hosts.

package wsserver

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

func TestEvaluateSelectedConn_ByHostSelectedGroupAccepts(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "stable-eye-id-1", GroupingMode: "by_host",
	})
	s.mu.Lock()
	s.selectedProcess[selectionKey("workbuddy", connectionGroupID(eye))] = 1
	s.mu.Unlock()
	ok, reason := s.evaluateSelectedConn(eye)
	if !ok {
		t.Fatalf("by_host group selection must accept, got reason=%q", reason)
	}
	if reason != "by_host_group_selected" {
		t.Errorf("reason = %q, want by_host_group_selected", reason)
	}
}

func TestEvaluateSelectedConn_ByHostSelectedGroupAcceptsSiblingEye(t *testing.T) {
	// Two EYE children under one host group: selecting the host must admit
	// BOTH children (WorkBuddy creates a fresh EYE per session).
	s := New(Config{})
	first := addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "first-eye", GroupingMode: "by_host",
	})
	addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "second-eye", GroupingMode: "by_host",
	})
	s.mu.Lock()
	s.selectedProcess[selectionKey("workbuddy", connectionGroupID(first))] = 1
	s.mu.Unlock()
	// The gate consults only the group index; Eyes registered after the
	// selection (the "sibling" session's EYE) still pass.
	second := &conn{
		agent:    "workbuddy",
		location: first.location,
		register: &protocol.RegisterPayload{
			Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
			EyeInstanceID: "second-EYE", GroupingMode: "by_host",
		},
	}
	ok, reason := s.evaluateSelectedConn(second)
	if !ok {
		t.Fatalf("sibling EYE of selected host must pass, got reason=%q", reason)
	}
	if reason != "by_host_group_selected" {
		t.Errorf("reason = %q, want by_host_group_selected", reason)
	}
}

func TestEvaluateSelectedConn_ByHostPID0FallbackAccepts(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "stable-eye-id-2", GroupingMode: "by_host",
	})
	ok, reason := s.evaluateSelectedConn(eye)
	if !ok {
		t.Fatalf("by_host + PID=0 + no selection should accept, got reason=%q", reason)
	}
	if reason != "by_host_pid0_fallback" {
		t.Errorf("reason = %q, want by_host_pid0_fallback", reason)
	}
}

func TestEvaluateSelectedConn_NoSelectionRejectsByProcess(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "opencode", EyeProcessId: 100, ParentProcessId: 99,
		EyeInstanceID: "opencode-1", GroupingMode: "by_process",
	})
	// addTestEye pre-populates selectedProcess[eye.group] from the eye's
	// PID so the gate would pass on the legacy path. Clear it to assert
	// the "nothing selected" branch.
	s.mu.Lock()
	delete(s.selectedProcess, selectionKey("opencode", connectionGroupID(eye)))
	s.mu.Unlock()
	ok, reason := s.evaluateSelectedConn(eye)
	if ok {
		t.Fatalf("by_process with no selection should reject")
	}
	if reason != "no_process_selected" {
		t.Errorf("reason = %q, want no_process_selected", reason)
	}
}

func TestResolveSelectionByHost_SelectsGroupNotOneChild(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "stable-eye-id-3", GroupingMode: "by_host",
	})
	hostID := connectionGroupID(eye)
	if !s.SelectProcessInGroup("workbuddy", hostID, 0) {
		t.Fatal("SelectProcessInGroup failed")
	}
	// by_host selection records the group (PID=1 sentinel) and must NOT
	// pin a single child identity — the group admittance check runs in
	// evaluateSelectedConn above.
	s.mu.RLock()
	sel := s.selectedProcess[selectionKey("workbuddy", hostID)]
	_, pinned := s.selectedIdentity[selectionKey("workbuddy", hostID)]
	s.mu.RUnlock()
	if sel != 1 {
		t.Errorf("selectedProcess = %d, want 1 (by_host group sentinel)", sel)
	}
	if pinned {
		t.Errorf("by_host selection must not pin a child identity")
	}
	// A later-connecting sibling eye passes the gate because only the
	// group index matters.
	sibling := &conn{
		agent:    "workbuddy",
		location: eye.location,
		register: &protocol.RegisterPayload{
			Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
			EyeInstanceID: "sibling-EYE", GroupingMode: "by_host",
		},
	}
	ok, reason := s.evaluateSelectedConn(sibling)
	if !ok || reason != "by_host_group_selected" {
		t.Errorf("post-select sibling evaluate = (%v, %q), want (true, by_host_group_selected)", ok, reason)
	}
}

func TestEvaluateSelectedConn_ByProcessIdentityMatchAccepts(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "opencode", EyeProcessId: 100, ParentProcessId: 99,
		EyeInstanceID: "opencode-stable", GroupingMode: "by_process",
	})
	s.mu.Lock()
	s.selectedIdentity[selectionKey("opencode", connectionGroupID(eye))] = "opencode-stable"
	s.mu.Unlock()
	ok, reason := s.evaluateSelectedConn(eye)
	if !ok {
		t.Fatalf("by_process identity match should accept, got reason=%q", reason)
	}
	if reason != "identity_match" {
		t.Errorf("reason = %q, want identity_match", reason)
	}
}

func TestEvaluateSelectedConn_ByProcessIdentityMismatchRejects(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "opencode", EyeProcessId: 100, ParentProcessId: 99,
		EyeInstanceID: "actual-eye", GroupingMode: "by_process",
	})
	s.mu.Lock()
	s.selectedIdentity[selectionKey("opencode", connectionGroupID(eye))] = "some-other-eye"
	s.mu.Unlock()
	ok, reason := s.evaluateSelectedConn(eye)
	if ok {
		t.Fatalf("by_process identity mismatch must reject")
	}
	if reason != "identity_mismatch" {
		t.Errorf("reason = %q, want identity_mismatch", reason)
	}
}