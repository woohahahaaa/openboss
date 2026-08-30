// Tests for the identity-based selection gate (select by stable
// EyeInstanceID before falling back to legacy PID comparison). Pins the
// behaviour the WorkBuddy plugin needs to be selected without a real
// process PID, and that an identity-mismatched connection is rejected
// even when its group would otherwise qualify.

package wsserver

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

func TestEvaluateSelectedConn_IdentityMatchAccepts(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "stable-eye-id-1", GroupingMode: "by_host",
	})
	s.mu.Lock()
	s.selectedIdentity[selectionKey("workbuddy", connectionGroupID(eye))] = "stable-eye-id-1"
	s.mu.Unlock()
	ok, reason := s.evaluateSelectedConn(eye)
	if !ok {
		t.Fatalf("expected identity match, got reason=%q", reason)
	}
	if reason != "identity_match" {
		t.Errorf("reason = %q, want identity_match", reason)
	}
}

func TestEvaluateSelectedConn_IdentityMismatchRejects(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "actual-eye", GroupingMode: "by_host",
	})
	s.mu.Lock()
	s.selectedIdentity[selectionKey("workbuddy", connectionGroupID(eye))] = "some-other-eye"
	s.mu.Unlock()
	ok, reason := s.evaluateSelectedConn(eye)
	if ok {
		t.Fatalf("expected identity mismatch to reject")
	}
	if reason != "identity_mismatch" {
		t.Errorf("reason = %q, want identity_mismatch", reason)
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

func TestEvaluateSelectedConn_NoSelectionRejectsNonFallback(t *testing.T) {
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

func TestResolveSelection_PinsIdentityOnFirstSelection(t *testing.T) {
	s := New(Config{})
	eye := addTestEye(s, protocol.RegisterPayload{
		Agent: "workbuddy", EyeProcessId: 0, ParentProcessId: 0,
		EyeInstanceID: "stable-eye-id-3", GroupingMode: "by_host",
	})
	hostID := connectionGroupID(eye)
	if !s.SelectProcessInGroup("workbuddy", hostID, 0) {
		t.Fatal("SelectProcessInGroup failed")
	}
	// After selection, both the PID index and the identity index must be
	// populated so a later evaluateSelectedConn hits the identity path.
	s.mu.RLock()
	pinned := s.selectedIdentity[selectionKey("workbuddy", hostID)]
	s.mu.RUnlock()
	if pinned != "stable-eye-id-3" {
		t.Errorf("pinned identity = %q, want stable-eye-id-3", pinned)
	}
	// And a second connection of the same instance must pass the gate.
	ok, reason := s.evaluateSelectedConn(eye)
	if !ok || reason != "identity_match" {
		t.Errorf("post-select evaluate = (%v, %q), want (true, identity_match)", ok, reason)
	}
}