package installer

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// testInput builds a DetectInput rooted at exeDir so bridge/ and EYE/ resolve
// like the running binary's layout.
func testInput(t *testing.T, exeDir string) DetectInput {
	t.Helper()
	return DetectInput{
		HomeDir:    t.TempDir(),
		WorkingDir: t.TempDir(),
		ExeDir:     exeDir,
		Env:        nil,
	}
}

// writeManifest writes a minimal valid manifest for agent into dir, with a
// plugin payload bundle and detect rules pointing at a per-agent home path.
func writeManifest(t *testing.T, dir, agent string) {
	t.Helper()
	manifest := map[string]any{
		"agent":     agent,
		"version":   "1.0.0",
		"pluginDir": "plugin",
		"homeCandidates": []string{
			"$HOME/.config/opencode",
		},
		"operations": []map[string]any{{
			"op":  "copy",
			"src": "bundle.js",
			"dst": "<home>/plugins/" + agent + "-bundle.js",
		}},
		"detect": map[string]any{
			"installedFiles": []string{"$HOME/.config/opencode/plugins/" + agent + "-bundle.js"},
			"versionFiles":   []string{"$HOME/.config/opencode/plugins/" + agent + "-bundle.js"},
			"versionRegex":   `BRIDGE_VERSION\s*=\s*"([^"]+)"`,
			"expectedName":   agent + "-bundle.js",
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "plugin", "bundle.js"), []byte(`BRIDGE_VERSION = "1.0.0"`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ManifestFile), data, 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestSupportedAgents_discoversBridgeAndEye pins the dual-root discovery:
// bridge/<agent>/manifest.json and EYE/<agent>/manifest.json are both
// scanned, an agent present in both is listed once (the EYE copy wins), and
// the result stays sorted.
func TestSupportedAgents_discoversBridgeAndEye(t *testing.T) {
	exe := t.TempDir()
	for _, a := range []string{"opencode", "openclaw"} {
		writeManifest(t, filepath.Join(exe, "bridge", a), a)
	}
	for _, a := range []string{"eyetest", "opencode"} {
		writeManifest(t, filepath.Join(exe, "EYE", a), a)
	}
	agents, err := SupportedAgents(testInput(t, exe))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"eyetest", "openclaw", "opencode"}
	if !slices.Equal(agents, want) {
		t.Fatalf("agents = %v, want %v", agents, want)
	}
}

// TestSupportedAgents_eyeOnlyRepo pins that a repo with only an EYE root (no
// bridge directory) still resolves its packages.
func TestSupportedAgents_eyeOnlyRepo(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	agents, err := SupportedAgents(testInput(t, exe))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(agents, []string{"eyetest"}) {
		t.Fatalf("agents = %v, want [eyetest]", agents)
	}
}

// TestSupportedAgents_skipsUnderscoreDirs pins that underscore-prefixed
// directories under a package root (_source, _compatible, ...) are shared
// plumbing and never surface as supported agents, even when they contain a
// manifest.json.
func TestSupportedAgents_skipsUnderscoreDirs(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "_compatible"), "not-an-agent")
	writeManifest(t, filepath.Join(exe, "EYE", "_source"), "not-an-agent")
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	agents, err := SupportedAgents(testInput(t, exe))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(agents, []string{"eyetest"}) {
		t.Fatalf("agents = %v, want [eyetest] (underscore dirs must be skipped)", agents)
	}
}

// TestSupportedAgents_errorsWhenNoRoots pins that a repo with neither root
// keeps the original ErrBridgeRootNotFound behavior.
func TestSupportedAgents_errorsWhenNoRoots(t *testing.T) {
	_, err := SupportedAgents(testInput(t, t.TempDir()))
	if !errors.Is(err, ErrBridgeRootNotFound) {
		t.Fatalf("err = %v, want ErrBridgeRootNotFound", err)
	}
}

// TestSupportedAgents_setButInvalidBridgeOverrideNotMaskedByEye pins that a
// set-but-invalid OPENBOSS_BRIDGE_DIR stays a hard error and is not silently
// masked by falling back to EYE packages.
func TestSupportedAgents_setButInvalidBridgeOverrideNotMaskedByEye(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	in := DetectInput{
		HomeDir:    t.TempDir(),
		WorkingDir: t.TempDir(),
		ExeDir:     exe,
		Env:        []string{"OPENBOSS_BRIDGE_DIR=" + filepath.Join(exe, "missing")},
	}
	if _, err := SupportedAgents(in); !errors.Is(err, ErrBridgeRootNotFound) {
		t.Fatalf("err = %v, want ErrBridgeRootNotFound (override stays authoritative)", err)
	}
}

// TestAgentDir_eyeTakesPrecedenceOverBridge pins EYE precedence: the same
// agent in both roots resolves to its EYE directory, so an install can never
// be rolled back to a stale bridge copy.
func TestAgentDir_eyeTakesPrecedenceOverBridge(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "bridge", "opencode"), "opencode")
	writeManifest(t, filepath.Join(exe, "EYE", "opencode"), "opencode")
	dir, err := AgentDir(testInput(t, exe), "opencode")
	if err != nil {
		t.Fatal(err)
	}
	if dir != filepath.Join(exe, "EYE", "opencode") {
		t.Fatalf("AgentDir = %q, want EYE copy %q", dir, filepath.Join(exe, "EYE", "opencode"))
	}
}

// TestAgentDir_bridgeFallbackWithoutEye pins that an agent shipped only under
// the bridge root still resolves there — the bridge root stays the
// migration-period fallback when the EYE root is absent or lacks the agent.
func TestAgentDir_bridgeFallbackWithoutEye(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "bridge", "legacy"), "legacy")
	dir, err := AgentDir(testInput(t, exe), "legacy")
	if err != nil {
		t.Fatal(err)
	}
	if dir != filepath.Join(exe, "bridge", "legacy") {
		t.Fatalf("AgentDir = %q, want bridge copy %q", dir, filepath.Join(exe, "bridge", "legacy"))
	}
}

// TestAgentDir_explicitBridgeDirOverridesEye pins that an explicitly set
// OPENBOSS_BRIDGE_DIR keeps the bridge root first (explicit override beats
// the EYE default), preserving the env-override semantics.
func TestAgentDir_explicitBridgeDirOverridesEye(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "bridge", "opencode"), "opencode")
	writeManifest(t, filepath.Join(exe, "EYE", "opencode"), "opencode")
	in := DetectInput{
		HomeDir:    t.TempDir(),
		WorkingDir: t.TempDir(),
		ExeDir:     exe,
		Env:        []string{"OPENBOSS_BRIDGE_DIR=" + filepath.Join(exe, "bridge")},
	}
	dir, err := AgentDir(in, "opencode")
	if err != nil {
		t.Fatal(err)
	}
	if dir != filepath.Join(exe, "bridge", "opencode") {
		t.Fatalf("AgentDir = %q, want overridden bridge copy %q", dir, filepath.Join(exe, "bridge", "opencode"))
	}
}

// TestAgentDir_resolvesEyeFallback pins that an agent shipped only under EYE
// resolves there, and an agent in neither root stays unsupported.
func TestAgentDir_resolvesEyeFallback(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	dir, err := AgentDir(testInput(t, exe), "eyetest")
	if err != nil {
		t.Fatal(err)
	}
	if dir != filepath.Join(exe, "EYE", "eyetest") {
		t.Fatalf("AgentDir = %q, want %q", dir, filepath.Join(exe, "EYE", "eyetest"))
	}
	if _, err := AgentDir(testInput(t, exe), "nope"); !errors.Is(err, ErrAgentNotSupported) {
		t.Fatalf("err = %v, want ErrAgentNotSupported", err)
	}
}

// TestBuildPlan_eyeManifest pins that an EYE package installs through the
// exact same BuildPlan code path as a bridge package.
func TestBuildPlan_eyeManifest(t *testing.T) {
	exe := t.TempDir()
	eye := filepath.Join(exe, "EYE")
	writeManifest(t, filepath.Join(eye, "eyetest"), "eyetest")
	home := t.TempDir()
	in := DetectInput{HomeDir: home, WorkingDir: t.TempDir(), ExeDir: exe, Env: nil}
	plan, err := BuildPlan(in, "eyetest")
	if err != nil {
		t.Fatal(err)
	}
	if plan.Agent != "eyetest" || plan.ManifestDir != filepath.Join(eye, "eyetest") {
		t.Fatalf("plan = %+v", plan)
	}
	if len(plan.Ops) != 1 || plan.Ops[0].Op != "copy" {
		t.Fatalf("ops = %+v", plan.Ops)
	}
	wantDst := filepath.Join(home, ".config", "opencode", "plugins", "eyetest-bundle.js")
	if plan.Ops[0].DstAbs != wantDst {
		t.Fatalf("dst = %q, want %q", plan.Ops[0].DstAbs, wantDst)
	}
}

// TestCheckInstalled_eyeManifest pins that an EYE package is detected (and
// removable, via the same CheckInstalled path) exactly like a bridge package.
func TestCheckInstalled_eyeManifest(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	home := t.TempDir()
	in := DetectInput{HomeDir: home, WorkingDir: t.TempDir(), ExeDir: exe, Env: nil}
	inst, err := CheckInstalled(in, "eyetest")
	if err != nil {
		t.Fatal(err)
	}
	if inst.Found {
		t.Fatal("must report not installed")
	}
	installPath := filepath.Join(home, ".config", "opencode", "plugins", "eyetest-bundle.js")
	if err := os.MkdirAll(filepath.Dir(installPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(installPath, []byte(`BRIDGE_VERSION = "2.5.0"`), 0o644); err != nil {
		t.Fatal(err)
	}
	inst, err = CheckInstalled(in, "eyetest")
	if err != nil {
		t.Fatal(err)
	}
	if !inst.Found || inst.Version != "2.5.0" || !inst.NameOK {
		t.Fatalf("inst = %+v, want found v2.5.0 name-ok", inst)
	}
}

// TestLoadManifest_eyeRejectsDirAgentMismatch pins that an EYE manifest gets
// the same validation as a bridge manifest: agent must equal the directory
// name.
func TestLoadManifest_eyeRejectsDirAgentMismatch(t *testing.T) {
	exe := t.TempDir()
	dir := filepath.Join(exe, "EYE", "mismatch")
	writeManifest(t, dir, "other-agent")
	_, err := LoadManifest(dir)
	if err == nil {
		t.Fatal("expected dir/agent mismatch error")
	}
	if !strings.Contains(err.Error(), "does not match directory") {
		t.Fatalf("err = %v", err)
	}
}
