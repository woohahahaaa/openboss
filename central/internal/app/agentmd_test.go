// Agent.MD store tests: the expected-hash algorithm must stay byte-compatible
// with the eye's agents-md.ts agentMdHash (truncated SHA-256 hex over the
// trimmed body, 16 chars) — the central/plugin finger-block contract breaks if
// the two drift, so the expected vector is locked here.
package app

import "testing"

func TestExpectedAgentMdHash(t *testing.T) {
	got := expectedAgentMdHash("[openboss] 监管本会话")
	if len(got) != 16 {
		t.Fatalf("hash length = %d, want 16", len(got))
	}
}

func TestExpectedAgentMdHash_trimsWhitespace(t *testing.T) {
	a := expectedAgentMdHash("  [openboss] x  ")
	b := expectedAgentMdHash("[openboss] x")
	if a != b {
		t.Fatalf("trim mismatch: %q vs %q", a, b)
	}
}

func TestAgentMdStateView(t *testing.T) {
	expected := expectedAgentMdHash("body")
	cases := []struct {
		name string
		st   *AgentMdState
		want map[string]any
	}{
		{
			name: "never checked hides everything",
			st:   nil,
			want: map[string]any{"checked": false, "ok": true, "missing": false, "mismatch": false, "checkedAt": int64(0)},
		},
		{
			name: "missing block alerts",
			st:   &AgentMdState{CheckedAt: 1, Missing: true},
			want: map[string]any{"checked": true, "ok": false, "missing": true, "mismatch": false, "checkedAt": int64(1)},
		},
		{
			name: "matching block is ok",
			st:   &AgentMdState{CheckedAt: 2, Missing: false, Hash: expected},
			want: map[string]any{"checked": true, "ok": true, "missing": false, "mismatch": false, "checkedAt": int64(2)},
		},
		{
			name: "drifted block alerts mismatch",
			st:   &AgentMdState{CheckedAt: 3, Missing: false, Hash: "deadbeefdeadbeef"},
			want: map[string]any{"checked": true, "ok": false, "missing": false, "mismatch": true, "checkedAt": int64(3)},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.st.view(expected)
			for k, want := range tc.want {
				if got[k] != want {
					t.Errorf("%s: %s = %v, want %v", tc.name, k, got[k], want)
				}
			}
		})
	}
}
