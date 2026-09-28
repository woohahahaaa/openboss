package installer

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// writeManifestWithCompat writes a manifest for agent into EYE/<agent>/ with
// the given agentCompatible value and a minimal copy payload.
func writeManifestWithCompat(t *testing.T, exe, agent, agentCompatible string) {
	t.Helper()
	manifest := map[string]any{
		"agent":           agent,
		"version":         "1.0.0",
		"pluginDir":       "plugin",
		"agentCompatible": agentCompatible,
		"homeCandidates":  []string{"$HOME/.config/opencode"},
		"operations": []map[string]any{{
			"op":  "copy",
			"src": "bundle.js",
			"dst": "<home>/plugins/" + agent + "-bundle.js",
		}},
		"detect": map[string]any{
			"installedFiles": []string{"$HOME/.config/opencode/plugins/" + agent + "-bundle.js"},
			"versionFiles":   []string{"$HOME/.config/opencode/plugins/" + agent + "-bundle.js"},
			"versionRegex":   `EYE_VERSION\s*=\s*"([^"]+)"`,
			"expectedName":   agent + "-bundle.js",
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(exe, "EYE", agent)
	if err := os.MkdirAll(filepath.Join(dir, "plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ManifestFile), data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestParseAgentCompatible(t *testing.T) {
	valid := map[string]*AgentCompatRange{
		"":                  nil,
		"[,0.2.2]":          {Min: "", Max: "0.2.2"},
		"[2.0.1,]":          {Min: "2.0.1", Max: ""},
		"[1.2.3,1.3.1.3]":   {Min: "1.2.3", Max: "1.3.1.3"},
		"[2026.8.2,]":       {Min: "2026.8.2", Max: ""},
		"[0.153.1,0.154.0]": {Min: "0.153.1", Max: "0.154.0"},
	}
	for s, want := range valid {
		got, err := ParseAgentCompatible(s)
		if err != nil {
			t.Errorf("ParseAgentCompatible(%q) error: %v", s, err)
			continue
		}
		if want == nil {
			if got != nil {
				t.Errorf("ParseAgentCompatible(%q) = %+v, want nil (no gate)", s, got)
			}
			continue
		}
		if got == nil {
			t.Errorf("ParseAgentCompatible(%q) = nil, want %+v", s, want)
			continue
		}
		if got.Min != want.Min || got.Max != want.Max {
			t.Errorf("ParseAgentCompatible(%q) = {%q,%q}, want {%q,%q}", s, got.Min, got.Max, want.Min, want.Max)
		}
	}

	invalid := []string{
		"[1.3.1.3,1.2.3]", // max < min
		"[2.0.1",          // missing bracket
		"2.0.1,]",         // missing bracket
		"[abc,]",          // non-numeric bound
		"[1.2.,]",         // trailing dot
		"[1..2,]",         // consecutive dots
		"[1.2,2.0,3.0]",   // two commas
	}
	for _, s := range invalid {
		if got, err := ParseAgentCompatible(s); err == nil {
			t.Errorf("ParseAgentCompatible(%q) = %+v, want error", s, got)
		}
	}
}

func TestCompareAgentVersions(t *testing.T) {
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
		if got := CompareAgentVersions(c.a, c.b); got != c.want {
			t.Errorf("CompareAgentVersions(%q, %q) = %d, want %d", c.a, c.b, got, c.want)
		}
	}
}

func TestAgentCompatRange_Contains(t *testing.T) {
	full, err := ParseAgentCompatible("[1.2.3,1.3.1.3]")
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{"1.2.3", "1.2.4", "1.3.1.3"} {
		if !full.Contains(v) {
			t.Errorf("[1.2.3,1.3.1.3].Contains(%q) = false, want true (inclusive)", v)
		}
	}
	for _, v := range []string{"1.2.2", "1.3.1.4", "2.0.0"} {
		if full.Contains(v) {
			t.Errorf("[1.2.3,1.3.1.3].Contains(%q) = true, want false", v)
		}
	}

	minOnly, err := ParseAgentCompatible("[2.0.1,]")
	if err != nil {
		t.Fatal(err)
	}
	if !minOnly.Contains("2.0.1") || !minOnly.Contains("9.9.9") || minOnly.Contains("2.0.0") {
		t.Errorf("[2.0.1,] bounds violated: got 2.0.1=%v 9.9.9=%v 2.0.0=%v", minOnly.Contains("2.0.1"), minOnly.Contains("9.9.9"), minOnly.Contains("2.0.0"))
	}

	maxOnly, err := ParseAgentCompatible("[,0.2.2]")
	if err != nil {
		t.Fatal(err)
	}
	if !maxOnly.Contains("0.1.0") || !maxOnly.Contains("0.2.2") || maxOnly.Contains("0.2.3") {
		t.Errorf("[,0.2.2] bounds violated: got 0.1.0=%v 0.2.2=%v 0.2.3=%v", maxOnly.Contains("0.1.0"), maxOnly.Contains("0.2.2"), maxOnly.Contains("0.2.3"))
	}
}

func TestAgentCompatRange_Describe(t *testing.T) {
	cases := []struct {
		rangeStr string
		want     string
	}{
		{"[1.2.3,1.3.1.3]", "仅支持 1.2.3 到 1.3.1.3 版本"},
		{"[2.0.1,]", "仅支持版本号不小于 2.0.1 的版本"},
		{"[,0.2.2]", "仅支持版本号不大于 0.2.2 的版本"},
	}
	for _, c := range cases {
		r, err := ParseAgentCompatible(c.rangeStr)
		if err != nil {
			t.Fatal(err)
		}
		if got := r.Describe(); got != c.want {
			t.Errorf("Describe(%q) = %q, want %q", c.rangeStr, got, c.want)
		}
	}
}

// fakeProber builds a VersionProber returning the given AgentVersion for any
// agent.
func fakeProber(v AgentVersion) VersionProber {
	return func(agent string) (AgentVersion, error) { return v, nil }
}

func TestCheckAgentCompatible(t *testing.T) {
	exe := t.TempDir()
	writeManifestWithCompat(t, exe, "chatgpt", "[2.0.1,]")
	in := testInput(t, exe)
	in.VersionProber = fakeProber(AgentVersion{Found: true, Version: "2.0.5"})
	if err := CheckAgentCompatible(in, "chatgpt"); err != nil {
		t.Fatalf("in-range install should pass, got %v", err)
	}

	// Agent software missing entirely.
	in.VersionProber = fakeProber(AgentVersion{})
	err := CheckAgentCompatible(in, "chatgpt")
	if err == nil || !errors.Is(err, ErrAgentNotInstalled) {
		t.Fatalf("missing agent: err = %v, want ErrAgentNotInstalled", err)
	}
	if !strings.Contains(err.Error(), "未在电脑上发现已安装的 chatgpt") {
		t.Fatalf("missing-agent message = %q, want it to mention 未在电脑上发现已安装的 chatgpt", err.Error())
	}

	// Version below the minimum.
	in.VersionProber = fakeProber(AgentVersion{Found: true, Version: "1.9.0"})
	err = CheckAgentCompatible(in, "chatgpt")
	if err == nil {
		t.Fatal("below-min version should fail the gate")
	}
	msg := err.Error()
	if !strings.Contains(msg, "没有匹配 chatgpt v1.9.0 版本的 openboss 插件") {
		t.Fatalf("mismatch message = %q, want the 没有匹配… 前缀", msg)
	}
	if !strings.Contains(msg, "仅支持版本号不小于 2.0.1 的版本") {
		t.Fatalf("mismatch message = %q, want the 仅支持版本号不小于 2.0.1 clause", msg)
	}

	// Agent present but version undeterminable.
	in.VersionProber = fakeProber(AgentVersion{Found: true, Raw: "garbled"})
	err = CheckAgentCompatible(in, "chatgpt")
	if err == nil || !errors.Is(err, ErrAgentVersionUnknown) {
		t.Fatalf("unknown-version: err = %v, want ErrAgentVersionUnknown", err)
	}
	if !strings.Contains(err.Error(), "无法读取 chatgpt 的版本") {
		t.Fatalf("unknown-version message = %q, want 无法读取 chatgpt 的版本", err.Error())
	}

	// Full range message.
	writeManifestWithCompat(t, exe, "opencode", "[1.2.3,1.3.1.3]")
	in2 := testInput(t, exe)
	in2.VersionProber = fakeProber(AgentVersion{Found: true, Version: "9.9.9"})
	err = CheckAgentCompatible(in2, "opencode")
	if err == nil || !strings.Contains(err.Error(), "仅支持 1.2.3 到 1.3.1.3 版本") {
		t.Fatalf("full-range message = %q, want the 仅支持 … 到 … 版本 clause", err)
	}

	// Max-only message.
	writeManifestWithCompat(t, exe, "openclaw", "[,0.2.2]")
	in3 := testInput(t, exe)
	in3.VersionProber = fakeProber(AgentVersion{Found: true, Version: "0.3.0"})
	err = CheckAgentCompatible(in3, "openclaw")
	if err == nil || !strings.Contains(err.Error(), "仅支持版本号不大于 0.2.2 的版本") {
		t.Fatalf("max-only message = %q, want the 仅支持版本号不大于 clause", err)
	}
}

func TestCheckAgentCompatible_noGateWhenEmpty(t *testing.T) {
	// An empty agentCompatible must never gate an install, even when the
	// agent software is entirely absent.
	exe := t.TempDir()
	writeManifestWithCompat(t, exe, "workbuddy", "")
	in := testInput(t, exe)
	in.VersionProber = fakeProber(AgentVersion{})
	if err := CheckAgentCompatible(in, "workbuddy"); err != nil {
		t.Fatalf("empty agentCompatible must pass regardless of prober, got %v", err)
	}
}

func TestLoadManifest_rejectsBadAgentCompatible(t *testing.T) {
	exe := t.TempDir()
	writeManifestWithCompat(t, exe, "chatgpt", "[1.3.1.3,1.2.3]") // max < min
	dir, err := AgentDir(testInput(t, exe), "chatgpt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := LoadManifest(dir); err == nil {
		t.Fatal("LoadManifest must reject a manifest whose agentCompatible max < min")
	}
}
