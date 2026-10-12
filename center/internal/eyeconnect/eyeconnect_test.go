package eyeconnect

import "testing"

func TestTypeForAgentClassifiesByHost(t *testing.T) {
	cases := map[string]Type{
		"opencode":  TypePaired,
		"openclaw":  TypePaired,
		"workbuddy": TypePaired,
		"chatgpt":   TypeHookAttributed,
		"claude":    TypeHookAttributed,
		"unknown":   TypePaired,
	}
	for agent, want := range cases {
		if got := TypeForAgent(agent); got != want {
			t.Errorf("TypeForAgent(%q) = %q, want %q", agent, got, want)
		}
	}
}

// TestSupportsPairingWhitelist pins the product-level pairing whitelist:
// every host that observes sessions over WebSocket pairs, hook-attributed
// hosts (chatgpt, claude) and hosts without a product decision never do.
func TestSupportsPairingWhitelist(t *testing.T) {
	for _, agent := range []string{"opencode", "opencode-v1", "opencode-v2", "openclaw", "workbuddy", "deepseek-harness"} {
		if !SupportsPairing(agent) {
			t.Errorf("SupportsPairing(%q) = false, want true", agent)
		}
	}
	for _, agent := range []string{"chatgpt", "claude", "unknown"} {
		if SupportsPairing(agent) {
			t.Errorf("SupportsPairing(%q) = true, want false", agent)
		}
	}
}

func TestPickHookAttributedTarget(t *testing.T) {
	eyes := []EyeCandidate{
		{Agent: "chatgpt", EyeID: "a", Selected: false, Online: true},
		{Agent: "chatgpt", EyeID: "b", Selected: true, Online: true},
		{Agent: "chatgpt", EyeID: "c", Selected: false, Online: false},
	}
	// Prefers the selected live eye.
	got := PickHookAttributedTarget("chatgpt", eyes)
	if got == nil || got.EyeID != "b" {
		t.Fatalf("PickHookAttributedTarget = %+v, want selected eye b", got)
	}
	// Falls back to the first live eye when none is selected.
	unselected := []EyeCandidate{
		{Agent: "chatgpt", EyeID: "a", Online: true},
		{Agent: "chatgpt", EyeID: "c", Online: true},
	}
	got = PickHookAttributedTarget("chatgpt", unselected)
	if got == nil || got.EyeID != "a" {
		t.Fatalf("PickHookAttributedTarget = %+v, want first live eye a", got)
	}
	// Never picks an offline or foreign-agent eye.
	got = PickHookAttributedTarget("chatgpt", []EyeCandidate{
		{Agent: "chatgpt", EyeID: "c", Online: false},
		{Agent: "opencode", EyeID: "d", Online: true},
	})
	if got != nil {
		t.Fatalf("PickHookAttributedTarget = %+v, want nil (no usable eye)", got)
	}
}
