package installer

import (
	"strings"
	"testing"
)

func TestParseVersionRange(t *testing.T) {
	type want struct {
		min, max string
	}
	valid := map[string]want{
		"[2,)":              {"2", ""},
		"(,2)":              {"", "2"},
		"[2,2]":             {"2", "2"},
		"(1,2]":             {"1", "2"},
		"[1.2.3,1.3.1.3]":   {"1.2.3", "1.3.1.3"},
		"[2026.8.2,)":       {"2026.8.2", ""},
		"(,0.154.0]":        {"", "0.154.0"},
		"[0.153.1,0.154.0]": {"0.153.1", "0.154.0"},
	}
	for s, w := range valid {
		got, err := ParseVersionRange(s)
		if err != nil {
			t.Errorf("ParseVersionRange(%q) error: %v", s, err)
			continue
		}
		if got.Min != w.min || got.Max != w.max {
			t.Errorf("ParseVersionRange(%q) = {%q,%q}, want {%q,%q}", s, got.Min, got.Max, w.min, w.max)
		}
		if got.Raw != s {
			t.Errorf("ParseVersionRange(%q).Raw = %q, want %q", s, got.Raw, s)
		}
	}

	invalid := []string{
		"[1.3.1.3,1.2.3]", // max < min
		"[2,2)",           // empty range (equal bounds, not both inclusive)
		"(2,2]",           // empty range
		"[2.0.1",          // missing closing bracket
		"2.0.1,]",         // missing opening bracket
		"[abc,]",          // non-numeric bound
		"[1.2.,]",         // trailing dot
		"[1..2,]",         // consecutive dots
		"[1.2,2.0,3.0]",   // two commas
		"(,)",             // no bounds at all
		"[,]",             // no bounds at all
		"2.0.1",           // no brackets
	}
	for _, s := range invalid {
		if got, err := ParseVersionRange(s); err == nil {
			t.Errorf("ParseVersionRange(%q) = %+v, want error", s, got)
		}
	}
}

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"1.2.3", "1.2.3", 0},
		{"1.2.3", "1.3.1.3", -1},
		{"1.3.1.3", "1.2.3", 1},
		{"2.0.1", "1.99.99", 1},
		{"2026.8.2", "1.99", 1},
		{"0.153.1", "0.154.0", -1},
		{"1.2.3", "1.2", 1}, // missing trailing segments compare as 0
	}
	for _, c := range cases {
		if got := CompareVersions(c.a, c.b); got != c.want {
			t.Errorf("CompareVersions(%q, %q) = %d, want %d", c.a, c.b, got, c.want)
		}
	}
}

func TestVersionRange_Contains(t *testing.T) {
	cases := []struct {
		rangeStr string
		in       []string
		out      []string
	}{
		{
			rangeStr: "[1.2.3,1.3.1.3]",
			in:       []string{"1.2.3", "1.2.4", "1.3.1.3"},
			out:      []string{"1.2.2", "1.3.1.4", "2.0.0"},
		},
		{
			rangeStr: "(,2)",
			in:       []string{"0.1", "1.0.0", "1.999.999"},
			out:      []string{"2", "2.0.0", "3.1"},
		},
		{
			rangeStr: "[2,)",
			in:       []string{"2", "2.0.0", "9.9.9", "2026.8.2"},
			out:      []string{"1.9.9", "0.1"},
		},
		{
			rangeStr: "[2,2]",
			in:       []string{"2", "2.0", "2.0.0"},
			out:      []string{"1.9", "2.1"},
		},
		{
			rangeStr: "(1,2]",
			in:       []string{"1.1", "2", "2.0.0"},
			out:      []string{"1", "1.0.0", "2.1"},
		},
	}
	for _, c := range cases {
		r, err := ParseVersionRange(c.rangeStr)
		if err != nil {
			t.Fatalf("ParseVersionRange(%q): %v", c.rangeStr, err)
		}
		for _, v := range c.in {
			if !r.Contains(v) {
				t.Errorf("%s.Contains(%q) = false, want true", c.rangeStr, v)
			}
		}
		for _, v := range c.out {
			if r.Contains(v) {
				t.Errorf("%s.Contains(%q) = true, want false", c.rangeStr, v)
			}
		}
	}

	var nilRange *VersionRange
	if nilRange.Contains("1.0.0") {
		t.Error("nil VersionRange must contain nothing")
	}
	if r, _ := ParseVersionRange("[2,)"); r.Contains("") || r.Contains("garbled") {
		t.Error("invalid version strings must not match a range")
	}
}

// fakeProber builds a VersionProber returning the given AgentVersion for any
// agent.
func fakeProber(v AgentVersion) VersionProber {
	return func(agent string) (AgentVersion, error) { return v, nil }
}

// TestCheckInstalled_HintRanges covers the range-based hint resolution used
// by the install catalog: a probed software version matches the interval of
// exactly one entry for the opencode-style split.
func TestCheckInstalled_HintRanges(t *testing.T) {
	for _, c := range []struct {
		probed  string
		matched string
	}{
		{"1.5.0", "(,2)"},
		{"2.0.0", "[2,)"},
		{"2.4.1", "[2,)"},
	} {
		var hit []string
		for _, spec := range []string{"(,2)", "[2,)"} {
			r, err := ParseVersionRange(spec)
			if err != nil {
				t.Fatal(err)
			}
			if r.Contains(c.probed) {
				hit = append(hit, spec)
			}
		}
		if len(hit) != 1 || !strings.EqualFold(hit[0], c.matched) {
			t.Errorf("probed %s matched %v, want exactly [%s]", c.probed, hit, c.matched)
		}
	}
}
