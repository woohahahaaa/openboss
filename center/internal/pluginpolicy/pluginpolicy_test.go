package pluginpolicy

import "testing"

// TestParseVersion_acceptsValid pins every legal x.y.z form: decimal segments
// and the wildcard letters x/y/z (each unbounded segment normalizes to 0).
func TestParseVersion_acceptsValid(t *testing.T) {
	cases := []struct {
		in   string
		want Version
	}{
		{"0.0.z", Version{0, 0, 0}},
		{"1.y.z", Version{1, 0, 0}},
		{"1.2.z", Version{1, 2, 0}},
		{"1.2.3", Version{1, 2, 3}},
		{"10.20.30", Version{10, 20, 30}},
		{"0.0.0", Version{0, 0, 0}},
		// Dev-build suffix: ".dev" is accepted and ignored for comparison.
		{"1.2.3.dev", Version{1, 2, 3}},
		{"0.1.7.dev", Version{0, 1, 7}},
	}
	for _, tc := range cases {
		got, ok := ParseVersion(tc.in)
		if !ok {
			t.Errorf("ParseVersion(%q) rejected, want %+v", tc.in, tc.want)
			continue
		}
		if got != tc.want {
			t.Errorf("ParseVersion(%q) = %+v, want %+v", tc.in, got, tc.want)
		}
	}
}

// TestParseVersion_rejectsInvalid pins every illegal form: letters outside
// x/y/z, wrong segment counts, empty segments, and negative numbers.
func TestParseVersion_rejectsInvalid(t *testing.T) {
	for _, in := range []string{
		"1.a.r",
		"a.b.c",
		"1.2",
		"1.2.3.4",
		"1.2.",
		"1..2",
		".1.2",
		"",
		"-1.2.3",
		"1.-2.3",
		"1.2.3x",
		"1..2.3",
	} {
		if v, ok := ParseVersion(in); ok {
			t.Errorf("ParseVersion(%q) = %+v, want rejection", in, v)
		}
	}
}

// TestCompare pins the segment-by-segment ordering: major first, then minor,
// then patch, with the wildcard-normalized 0 values participating normally.
func TestCompare(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"1.0.9", "1.0.10", -1},
		{"0.9.9", "1.0.0", -1},
		{"2.0.0", "1.y.z", 1},
		{"1.y.z", "1.0.0", 0},
		{"1.2.3", "1.2.3", 0},
		{"1.2.3", "1.2.4", -1},
		{"1.3.0", "1.2.9", 1},
		{"0.0.1", "0.0.0", 1},
	}
	for _, tc := range cases {
		a, aok := ParseVersion(tc.a)
		b, bok := ParseVersion(tc.b)
		if !aok || !bok {
			t.Fatalf("test versions %q/%q must parse", tc.a, tc.b)
		}
		if got := Compare(a, b); got != tc.want {
			t.Errorf("Compare(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

// TestLoad_parsesEmbeddedPolicy pins that the go:embed compatible.json
// (copied from EYE/_compatible by the Makefile) loads into the sealed policy
// Center enforces at startup.
func TestLoad_parsesEmbeddedPolicy(t *testing.T) {
	p, err := Load()
	if err != nil {
		t.Fatalf("Load(): %v", err)
	}
	if p.Name != "EYE" {
		t.Errorf("policy name = %q, want EYE", p.Name)
	}
	if p.MinCompatible != (Version{Major: 0, Minor: 1, Patch: 3}) {
		t.Errorf("minCompatible = %+v, want 0.1.3 (EYE/_compatible/compatible.json)", p.MinCompatible)
	}
}
