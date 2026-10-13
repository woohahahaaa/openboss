package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

func TestUnpairSessionClearsPairButRetainsObservers(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 60, OnPairedEyeActivity: func(PairedEyeActivity) {}})
	s.now = func() time.Time { return now }

	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "candidate"})

	s.dispatch(pairedEye, activeFrame("S1"))
	if !s.UnpairSession("S1") {
		t.Fatal("UnpairSession must report success for a paired session")
	}
	if got := s.getPairedEye("S1"); got != nil {
		t.Fatalf("paired eye after UnpairSession = %v, want nil", got)
	}
	if s.UnpairSession("S1") {
		t.Fatal("UnpairSession must report no-op once the pair is already cleared")
	}

	s.dispatch(candidate, activeFrame("S1"))
	if got := s.getPairedEye("S1"); got != candidate {
		t.Fatalf("post-unpair observation = %v, want candidate", got)
	}
}

func TestPairedSessionsForAgentExposesObserverRelationships(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 60, EyeIdleEvictionSec: 60})
	s.now = func() time.Time { return now }

	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired"})
	observer := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "observer"})

	s.dispatch(pairedEye, activeFrame("S1"))
	s.dispatch(observer, activeFrame("S1"))

	summaries := s.PairedSessionsForAgent("opencode")
	if len(summaries) != 2 {
		t.Fatalf("PairedSessionsForAgent count = %d, want 2", len(summaries))
	}

	// Latest reporter wins: the second eye took S1 over from the first.
	latest := summaryByEyeID(summaries, "observer")
	if len(latest.PairedSessionIDs) != 1 || latest.PairedSessionIDs[0] != "S1" {
		t.Fatalf("latest reporter sessionIDs = %v, want [S1]", latest.PairedSessionIDs)
	}
	if latest.HasCurrentPair != true {
		t.Fatalf("latest reporter HasCurrentPair = %v, want true", latest.HasCurrentPair)
	}

	// The superseded first eye keeps the observation as admin-only.
	former := summaryByEyeID(summaries, "paired")
	if len(former.PairedSessionIDs) != 0 {
		t.Fatalf("superseded eye pairedSessionIDs = %v, want empty", former.PairedSessionIDs)
	}
	if len(former.AdminSessionIDs) != 1 || former.AdminSessionIDs[0] != "S1" {
		t.Fatalf("superseded eye adminSessionIDs = %v, want [S1]", former.AdminSessionIDs)
	}
}

func summaryByEyeID(summaries []EyeSessionSummary, instance string) EyeSessionSummary {
	for _, item := range summaries {
		if item.Eye.Agent == "opencode" && item.Eye.PID == 10 && len(item.Eye.Location) > 0 && item.Eye.EyeID == instance {
			return item
		}
	}
	return EyeSessionSummary{}
}
