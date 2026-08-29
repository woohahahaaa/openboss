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

	paired := summaryByEyeID(summaries, "paired")
	if len(paired.PairedSessionIDs) != 1 || paired.PairedSessionIDs[0] != "S1" {
		t.Fatalf("paired eye sessionIDs = %v, want [S1]", paired.PairedSessionIDs)
	}
	if paired.HasCurrentPair != true {
		t.Fatalf("paired eye HasCurrentPair = %v, want true", paired.HasCurrentPair)
	}

	obs := summaryByEyeID(summaries, "observer")
	if len(obs.PairedSessionIDs) != 0 {
		t.Fatalf("observer pairedSessionIDs = %v, want empty", obs.PairedSessionIDs)
	}
	if len(obs.AdminSessionIDs) != 1 || obs.AdminSessionIDs[0] != "S1" {
		t.Fatalf("observer adminSessionIDs = %v, want [S1]", obs.AdminSessionIDs)
	}
}

func summaryByEyeID(summaries []EyeSessionSummary, instance string) EyeSessionSummary {
	for _, item := range summaries {
		if item.Eye.Agent == "opencode" && item.Eye.PID == 10 && len(item.Eye.Location) > 0 {
			if instance == "paired" && len(item.PairedSessionIDs) > 0 {
				return item
			}
			if instance == "observer" && len(item.PairedSessionIDs) == 0 {
				return item
			}
		}
	}
	return EyeSessionSummary{}
}
