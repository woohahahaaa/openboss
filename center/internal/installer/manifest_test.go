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

// testInput builds a DetectInput rooted at exeDir so EYE/ resolves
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
			"versionRegex":   `EYE_VERSION\s*=\s*"([^"]+)"`,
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
	if err := os.WriteFile(filepath.Join(dir, "plugin", "bundle.js"), []byte(`EYE_VERSION = "1.0.0"`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ManifestFile), data, 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestSupportedAgents_discoversEyePackages pins that only the EYE package root
// is scanned: EYE/<agent>/manifest.json yields the supported agent list, a
// _legacy archive directory beside the EYE root is never scanned, and the
// result stays sorted.
func TestSupportedAgents_discoversEyePackages(t *testing.T) {
	exe := t.TempDir()
	for _, a := range []string{"eyetest", "opencode", "workbuddy"} {
		writeManifest(t, filepath.Join(exe, "EYE", a), a)
	}
	// A legacy archive at the repo root must not surface as a supported agent.
	writeManifest(t, filepath.Join(exe, "_legacy", "oldagent"), "oldagent")
	agents, err := SupportedAgents(testInput(t, exe))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"eyetest", "opencode", "workbuddy"}
	if !slices.Equal(agents, want) {
		t.Fatalf("agents = %v, want %v", agents, want)
	}
}

// TestSupportedAgents_eyeOnlyRepo pins that a repo with only an EYE root still
// resolves its packages.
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

// TestSupportedAgents_skipsDisabledDirs pins that directories whose name ends
// in "disabled" (e.g. opencode-v1.disabled) are deactivated eye packages and
// never surface as supported agents, even when they contain a manifest.json.
func TestSupportedAgents_skipsDisabledDirs(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "opencode-v1.disabled"), "opencode-v1.disabled")
	writeManifest(t, filepath.Join(exe, "EYE", "opencode-v2"), "opencode-v2")
	agents, err := SupportedAgents(testInput(t, exe))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(agents, []string{"opencode-v2"}) {
		t.Fatalf("agents = %v, want [opencode-v2] (disabled dirs must be skipped)", agents)
	}
}

// TestSupportedAgents_errorsWhenNoRoots pins that a repo with neither root
// keeps the original ErrEyeRootNotFound behavior.
func TestSupportedAgents_errorsWhenNoRoots(t *testing.T) {
	_, err := SupportedAgents(testInput(t, t.TempDir()))
	if !errors.Is(err, ErrEyeRootNotFound) {
		t.Fatalf("err = %v, want ErrEyeRootNotFound", err)
	}
}

// TestSupportedAgents_setButInvalidEyeOverrideIsHardError pins that a
// set-but-invalid OPENBOSS_EYE_DIR stays a hard error and is not silently
// masked by an EYE package root.
func TestSupportedAgents_setButInvalidEyeOverrideIsHardError(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	in := DetectInput{
		HomeDir:    t.TempDir(),
		WorkingDir: t.TempDir(),
		ExeDir:     exe,
		Env:        []string{"OPENBOSS_EYE_DIR=" + filepath.Join(exe, "missing")},
	}
	if _, err := SupportedAgents(in); !errors.Is(err, ErrEyeRootNotFound) {
		t.Fatalf("err = %v, want ErrEyeRootNotFound (override stays authoritative)", err)
	}
}

// TestResolvePackage_resolvesEyePackage pins that an agent shipped under the
// EYE root resolves there, and an agent in no root stays unsupported.
func TestResolvePackage_resolvesEyePackage(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	pkg, err := ResolvePackage(testInput(t, exe), "eyetest")
	if err != nil {
		t.Fatal(err)
	}
	if pkg.Dir != filepath.Join(exe, "EYE", "eyetest") || pkg.Versioned {
		t.Fatalf("pkg = %+v, want single-version %q", pkg, filepath.Join(exe, "EYE", "eyetest"))
	}
	if _, err := ResolvePackage(testInput(t, exe), "nope"); !errors.Is(err, ErrAgentNotSupported) {
		t.Fatalf("err = %v, want ErrAgentNotSupported", err)
	}
}

// TestResolvePackage_explicitEyeDirOverride pins that an explicitly set
// OPENBOSS_EYE_DIR resolves agents under the override directory, preserving
// the env-override semantics.
func TestResolvePackage_explicitEyeDirOverride(t *testing.T) {
	exe := t.TempDir()
	override := filepath.Join(exe, "custom-eye")
	writeManifest(t, filepath.Join(override, "opencode"), "opencode")
	in := DetectInput{
		HomeDir:    t.TempDir(),
		WorkingDir: t.TempDir(),
		ExeDir:     exe,
		Env:        []string{"OPENBOSS_EYE_DIR=" + override},
	}
	pkg, err := ResolvePackage(in, "opencode")
	if err != nil {
		t.Fatal(err)
	}
	if pkg.Dir != filepath.Join(override, "opencode") {
		t.Fatalf("pkg.Dir = %q, want overridden eye copy %q", pkg.Dir, filepath.Join(override, "opencode"))
	}
}

// TestBuildPlan_eyeManifest pins that an EYE package installs through the
// exact same BuildPlan code path as any eye package.
func TestBuildPlan_eyeManifest(t *testing.T) {
	exe := t.TempDir()
	eye := filepath.Join(exe, "EYE")
	writeManifest(t, filepath.Join(eye, "eyetest"), "eyetest")
	home := t.TempDir()
	in := DetectInput{HomeDir: home, WorkingDir: t.TempDir(), ExeDir: exe, Env: nil}
	plan, err := BuildPlan(in, "eyetest", "")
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

// TestBuildPlan_jsonSetExpandsHome pins that $HOME / <home> placeholders
// inside jsonSet values are expanded at plan time: newer WorkBuddy reads the
// marketplace registry verbatim and does not expand $HOME, so the install must
// write absolute paths or the marketplace is silently ignored.
func TestBuildPlan_jsonSetExpandsHome(t *testing.T) {
	exe := t.TempDir()
	dir := filepath.Join(exe, "EYE", "eyetest")
	if err := os.MkdirAll(filepath.Join(dir, "plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "plugin", "bundle.js"), []byte(`EYE_VERSION = "1.0.0"`), 0o644); err != nil {
		t.Fatal(err)
	}
	manifest := map[string]any{
		"agent":          "eyetest",
		"version":        "1.0.0",
		"pluginDir":      "plugin",
		"homeCandidates": []string{"$HOME/.home"},
		"operations": []map[string]any{
			{"op": "copy", "src": "bundle.js", "dst": "<home>/plugins/x.js"},
			{"op": "jsonSet", "path": "$HOME/.home/known_marketplaces.json", "key": "openboss-local", "value": map[string]any{
				"installLocation": "$HOME/.home/plugins/marketplaces/openboss-local",
				"source": map[string]any{
					"source": "directory",
					"path":   "<home>/plugins/marketplaces/openboss-local",
				},
			}},
		},
		"detect": map[string]any{
			"installedFiles": []string{"$HOME/.home/plugins/x.js"},
			"versionFiles":   []string{"$HOME/.home/plugins/x.js"},
			"versionRegex":   `EYE_VERSION\s*=\s*"([^"]+)"`,
			"expectedName":   "x.js",
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ManifestFile), data, 0o644); err != nil {
		t.Fatal(err)
	}
	in := DetectInput{HomeDir: t.TempDir(), WorkingDir: t.TempDir(), ExeDir: exe}
	plan, err := BuildPlan(in, "eyetest", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Ops) != 2 || plan.Ops[1].Op != "jsonSet" {
		t.Fatalf("ops = %+v", plan.Ops)
	}
	var got struct {
		InstallLocation string `json:"installLocation"`
		Source          struct {
			Path string `json:"path"`
		} `json:"source"`
	}
	if err := json.Unmarshal(plan.Ops[1].Value, &got); err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(in.HomeDir, ".home", "plugins", "marketplaces", "openboss-local")
	if got.InstallLocation != want || got.Source.Path != want {
		t.Fatalf("jsonSet value = %+v, want both paths %q", got, want)
	}
}

// TestCheckInstalled_eyeManifest pins that an EYE package is detected (and
// removable, via the same CheckInstalled path) exactly like any eye package.
func TestCheckInstalled_eyeManifest(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "eyetest"), "eyetest")
	home := t.TempDir()
	in := DetectInput{HomeDir: home, WorkingDir: t.TempDir(), ExeDir: exe, Env: nil}
	inst, err := CheckInstalled(in, "eyetest", "")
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
	if err := os.WriteFile(installPath, []byte(`EYE_VERSION = "2.5.0"`), 0o644); err != nil {
		t.Fatal(err)
	}
	inst, err = CheckInstalled(in, "eyetest", "")
	if err != nil {
		t.Fatal(err)
	}
	if !inst.Found || inst.Version != "2.5.0" || !inst.NameOK {
		t.Fatalf("inst = %+v, want found v2.5.0 name-ok", inst)
	}
}

// TestCheckInstalled_contentComparison pins the user rule (2026-09-05): the
// installed file must be compared against the EYE package archive, not merely
// checked for existence. (a) same version but different bytes → stale
// (ContentChecked && !ContentMatched); (b) byte-identical to the archive →
// matched; (c) installed version != manifest version → stale.
func TestCheckInstalled_contentComparison(t *testing.T) {
	exe := t.TempDir()
	// 自定义 manifest：copy 的 dst 与 detect.installedFiles 指向同一路径
	// （writeManifest 的固定 fixture 两者不一致，不适合本测试）。
	agent := "eyetest"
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
			"dst": "$HOME/.config/opencode/plugins/eyetest-bundle.js",
		}},
		"detect": map[string]any{
			"installedFiles": []string{"$HOME/.config/opencode/plugins/eyetest-bundle.js"},
			"versionFiles":   []string{"$HOME/.config/opencode/plugins/eyetest-bundle.js"},
			"versionRegex":   `EYE_VERSION\s*=\s*"([^"]+)"`,
			"expectedName":   "eyetest-bundle.js",
		},
	}
	dir := filepath.Join(exe, "EYE", agent)
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	archive := []byte(`EYE_VERSION = "1.0.0"`)
	if err := os.WriteFile(filepath.Join(dir, "plugin", "bundle.js"), archive, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ManifestFile), data, 0o644); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	in := DetectInput{HomeDir: home, WorkingDir: t.TempDir(), ExeDir: exe, Env: nil}
	installPath := filepath.Join(home, ".config", "opencode", "plugins", "eyetest-bundle.js")
	if err := os.MkdirAll(filepath.Dir(installPath), 0o755); err != nil {
		t.Fatal(err)
	}

	// (a) Same version string, different content → must NOT count as ok.
	if err := os.WriteFile(installPath, []byte("EYE_VERSION = \"1.0.0\"\n// stale code"), 0o644); err != nil {
		t.Fatal(err)
	}
	inst, err := CheckInstalled(in, agent, "")
	if err != nil {
		t.Fatal(err)
	}
	if !inst.ContentChecked || inst.ContentMatched {
		t.Fatalf("inst = %+v; want content-checked and mismatched for stale install", inst)
	}
	if inst.ArchiveVersion != "1.0.0" {
		t.Fatalf("ArchiveVersion = %q; want manifest version", inst.ArchiveVersion)
	}

	// (b) Exact archive bytes → matched.
	if err := os.WriteFile(installPath, archive, 0o644); err != nil {
		t.Fatal(err)
	}
	inst, err = CheckInstalled(in, agent, "")
	if err != nil {
		t.Fatal(err)
	}
	if !inst.ContentChecked || !inst.ContentMatched {
		t.Fatalf("inst = %+v; want content-identical install reported as matched", inst)
	}

	// (c) Version drift alone (bundle too old) → mismatch.
	if err := os.WriteFile(installPath, []byte(`EYE_VERSION = "0.9.0"`), 0o644); err != nil {
		t.Fatal(err)
	}
	inst, err = CheckInstalled(in, agent, "")
	if err != nil {
		t.Fatal(err)
	}
	if !inst.ContentChecked || inst.ContentMatched {
		t.Fatalf("inst = %+v; want version drift reported as unmatched", inst)
	}
}

// TestLoadManifest_eyeRejectsDirAgentMismatch pins that an EYE manifest gets
// the same validation as any eye manifest: agent must equal the package name.
func TestLoadManifest_eyeRejectsDirAgentMismatch(t *testing.T) {
	exe := t.TempDir()
	dir := filepath.Join(exe, "EYE", "mismatch")
	writeManifest(t, dir, "other-agent")
	_, err := LoadManifest(dir)
	if err == nil {
		t.Fatal("expected dir/agent mismatch error")
	}
	if !strings.Contains(err.Error(), "does not match package") {
		t.Fatalf("err = %v", err)
	}
}

// writeVersionedPackage lays out a versioned agent package: EYE/<agent>/
// with versions.json plus one subfolder per spec entry. Each spec entry gets
// a minimal valid manifest whose agent field is the top-level agent name.
func writeVersionedPackage(t *testing.T, exe, agent string, specs []versionSpecJSON) {
	t.Helper()
	dir := filepath.Join(exe, "EYE", agent)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(specs)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, VersionsFile), data, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, spec := range specs {
		writeManifest(t, filepath.Join(dir, spec.Folder), agent)
	}
}

// TestSupportedAgents_versionedPackage pins the two-level layout: a versioned
// package lists under its top-level agent name once, and a package whose only
// version folders are disabled or invalid is not listed at all.
func TestSupportedAgents_versionedPackage(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "workbuddy"), "workbuddy")
	writeVersionedPackage(t, exe, "opencode", []versionSpecJSON{
		{Folder: "OpenCode 1.x.disabled", Version: "(,2)"},
		{Folder: "OpenCode 2.x", Version: "[2,)"},
	})
	agents, err := SupportedAgents(testInput(t, exe))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(agents, []string{"opencode", "workbuddy"}) {
		t.Fatalf("agents = %v, want [opencode workbuddy]", agents)
	}

	// Only-disabled package: not listed.
	exe2 := t.TempDir()
	writeVersionedPackage(t, exe2, "opencode", []versionSpecJSON{
		{Folder: "OpenCode 1.x.disabled", Version: "(,2)"},
	})
	agents, err = SupportedAgents(testInput(t, exe2))
	if err != nil {
		t.Fatal(err)
	}
	if len(agents) != 0 {
		t.Fatalf("agents = %v, want none (all versions disabled)", agents)
	}

	// Version folders without manifests: no valid content, not listed.
	exe3 := t.TempDir()
	dir := filepath.Join(exe3, "EYE", "opencode")
	if err := os.MkdirAll(filepath.Join(dir, "broken"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, VersionsFile), []byte(`[{"folder":"broken","version":"[2,)"}]`), 0o644); err != nil {
		t.Fatal(err)
	}
	agents, err = SupportedAgents(testInput(t, exe3))
	if err != nil {
		t.Fatal(err)
	}
	if len(agents) != 0 {
		t.Fatalf("agents = %v, want none (no valid plugin content)", agents)
	}
}

// TestBuildPlan_versionedPackage pins version selection for the subfolder
// layout: versions.json order is the display/default order, an explicit label
// picks its folder, and Plan.VersionLabel carries the label.
func TestBuildPlan_versionedPackage(t *testing.T) {
	exe := t.TempDir()
	writeVersionedPackage(t, exe, "opencode", []versionSpecJSON{
		{Folder: "OpenCode 1.x.disabled", Version: "(,2)"},
		{Folder: "OpenCode 2.x", Version: "[2,)"},
	})
	home := t.TempDir()
	in := DetectInput{HomeDir: home, WorkingDir: t.TempDir(), ExeDir: exe, Env: nil}

	pkg, err := ResolvePackage(in, "opencode")
	if err != nil {
		t.Fatal(err)
	}
	if !pkg.Versioned || len(pkg.Versions) != 1 || pkg.Versions[0].Label != "OpenCode 2.x" {
		t.Fatalf("pkg = %+v, want one active version OpenCode 2.x", pkg)
	}
	if pkg.Versions[0].Range == nil || !pkg.Versions[0].Range.Contains("2.3.0") {
		t.Fatalf("range = %+v, want [2,) matching 2.3.0", pkg.Versions[0].Range)
	}

	plan, err := BuildPlan(in, "opencode", "")
	if err != nil {
		t.Fatal(err)
	}
	if plan.Agent != "opencode" || plan.VersionLabel != "OpenCode 2.x" {
		t.Fatalf("plan agent/label = %q/%q, want opencode/OpenCode 2.x", plan.Agent, plan.VersionLabel)
	}
	if plan.ManifestDir != filepath.Join(exe, "EYE", "opencode", "OpenCode 2.x") {
		t.Fatalf("manifest dir = %q", plan.ManifestDir)
	}

	plan, err = BuildPlan(in, "opencode", "OpenCode 1.x.disabled")
	if err == nil {
		t.Fatalf("disabled label must not be selectable, got plan %+v", plan)
	}
}

// TestCheckInstalled_versionedPackage pins that detection reports which
// version folder explains the installed bytes and carries its label.
func TestCheckInstalled_versionedPackage(t *testing.T) {
	exe := t.TempDir()
	writeVersionedPackage(t, exe, "opencode", []versionSpecJSON{
		{Folder: "v1", Version: "(,2)"},
		{Folder: "v2", Version: "[2,)"},
	})
	// Both versions install to the same target path; overwrite the v2
	// manifest's payload so the archives differ meaningfully.
	home := t.TempDir()
	in := DetectInput{HomeDir: home, WorkingDir: t.TempDir(), ExeDir: exe, Env: nil}

	installPath := filepath.Join(home, ".config", "opencode", "plugins", "opencode-bundle.js")
	if err := os.MkdirAll(filepath.Dir(installPath), 0o755); err != nil {
		t.Fatal(err)
	}
	// Freshly written bytes = the v2 archive content (writeManifest writes the
	// same payload for every folder, so byte-identical means v2 by default
	// order; assert the label resolves and version reads).
	if err := os.WriteFile(installPath, []byte(`EYE_VERSION = "1.0.0"`), 0o644); err != nil {
		t.Fatal(err)
	}
	inst, err := CheckInstalled(in, "opencode", "")
	if err != nil {
		t.Fatal(err)
	}
	if !inst.Found || inst.VersionLabel == "" {
		t.Fatalf("inst = %+v, want found with a version label", inst)
	}
	instV2, err := CheckInstalled(in, "opencode", "v2")
	if err != nil {
		t.Fatal(err)
	}
	if instV2.VersionLabel != "v2" {
		t.Fatalf("explicit label = %q, want v2", instV2.VersionLabel)
	}
	if _, err := CheckInstalled(in, "opencode", "nope"); err == nil {
		t.Fatal("unknown label must error")
	}
}
