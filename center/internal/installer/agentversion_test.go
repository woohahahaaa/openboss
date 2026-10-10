package installer

import "testing"

// TestParseProbeOutput pins the version extraction from real agent --version
// outputs observed on a mac (opencode v2.0.18, codex-cli 0.153.1, OpenClaw
// 2026.8.2, Claude Code 2.1.3) plus the Info.plist style "5.4.7".
func TestParseProbeOutput(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{"opencode v2.0.18", "2.0.18"},
		{"codex-cli 0.153.1", "0.153.1"},
		{"codex version 0.44.0", "0.44.0"},
		{"OpenClaw 2026.8.2 (0965053)", "2026.8.2"},
		{"2.1.3 (Claude Code)", "2.1.3"},
		{"5.4.7", "5.4.7"},
		{"garbled, no version here", ""},
		{"", ""},
		{"2026", "2026"}, // single-segment output still counts
	}
	for _, c := range cases {
		if got := parseProbeOutput(c.raw); got != c.want {
			t.Errorf("parseProbeOutput(%q) = %q, want %q", c.raw, got, c.want)
		}
	}
}
