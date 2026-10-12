package protocol

import (
	"encoding/json"
	"testing"
)

func TestGroupingModeForAgent_returns_declared_policy(t *testing.T) {
	tests := []struct {
		name  string
		agent string
		want  GroupingMode
	}{
		{name: "opencode groups by host", agent: "opencode", want: GroupingModeByHost},
		{name: "chatgpt groups by host", agent: "chatgpt", want: GroupingModeByHost},
		{name: "workbuddy groups by host", agent: "workbuddy", want: GroupingModeByHost},
		{name: "openclaw groups by host", agent: "openclaw", want: GroupingModeByHost},
		{name: "claude groups by host", agent: "claude", want: GroupingModeByHost},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// When
			got := GroupingModeForAgent(tt.agent)

			// Then
			if got != tt.want {
				t.Fatalf("GroupingModeForAgent(%q) = %q, want %q", tt.agent, got, tt.want)
			}
		})
	}
}

func TestGroupingModeForAgent_returns_by_process_for_unknown_agent(t *testing.T) {
	// Given
	agent := "future-agent"

	// When
	got := GroupingModeForAgent(agent)

	// Then
	if got != GroupingModeByProcess {
		t.Fatalf("GroupingModeForAgent(%q) = %q, want conservative %q", agent, got, GroupingModeByProcess)
	}
}

func TestDeriveEyeID_joins_business_identity_fields(t *testing.T) {
	// Given
	identity := EyeIdentity{
		HostID:         HostID("host-7"),
		AgentPID:       4312,
		EyeStartedAtMs: 1_731_302_400_123,
	}

	// When
	got := DeriveEyeID(identity)

	// Then
	want := EyeID("host-7_4312_1731302400123")
	if got != want {
		t.Fatalf("DeriveEyeID() = %q, want %q", got, want)
	}
}

// TestRegisterIdentityPIDAcceptsLegacyEyePIDKey pins the rename of the wire
// field `eyePID` → `agentPID`: eyes and hook scripts installed before the
// rename keep registering, and the new key always wins when both are present.
func TestRegisterIdentityPIDAcceptsLegacyEyePIDKey(t *testing.T) {
	tests := []struct {
		name   string
		raw    string
		wantD  int
		wantHS int
	}{
		{name: "current key", raw: `{"agentPID": 4242}`, wantD: 4242, wantHS: 4242},
		{name: "legacy key", raw: `{"eyePID": 4141}`, wantD: 4141, wantHS: 4141},
		{name: "both keys prefer current", raw: `{"agentPID": 4242, "eyePID": 4141}`, wantD: 4242, wantHS: 4242},
		{name: "none", raw: `{}`, wantD: 0, wantHS: 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var detail RegisterDetail
			if err := json.Unmarshal([]byte(tt.raw), &detail); err != nil {
				t.Fatalf("RegisterDetail decode: %v", err)
			}
			if got := detail.PID(); got != tt.wantD {
				t.Errorf("RegisterDetail.PID() = %d, want %d", got, tt.wantD)
			}
			var source HookSource
			if err := json.Unmarshal([]byte(tt.raw), &source); err != nil {
				t.Fatalf("HookSource decode: %v", err)
			}
			if got := source.PID(); got != tt.wantHS {
				t.Errorf("HookSource.PID() = %d, want %d", got, tt.wantHS)
			}
		})
	}
}
