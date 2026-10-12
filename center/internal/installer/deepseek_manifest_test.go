// Manifest integration test for the deepseek-harness EYE package: plans,
// installs, detects and uninstalls exactly what Center ships in
// EYE/deepseek-harness. The test runs against the real in-repo payload (no
// fixtures) so drift between manifest.json and the package layout fails here.

package installer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// deepseekDetectInput builds a DetectInput whose HOME is an isolated temp dir
// and whose EYE source root is the in-repo EYE directory.
func deepseekDetectInput(t *testing.T, home string) DetectInput {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	eyeRoot := filepath.Join(repoRoot, "EYE")
	if _, err := os.Stat(filepath.Join(eyeRoot, "deepseek-harness", ManifestFile)); err != nil {
		t.Skipf("deepseek-harness EYE package missing: %v", err)
	}
	return DetectInput{
		HomeDir:    home,
		WorkingDir: repoRoot,
		ExeDir:     repoRoot,
		Env:        []string{"OPENBOSS_EYE_DIR=" + eyeRoot},
	}
}

func TestDeepseekHarnessManifestLifecycle(t *testing.T) {
	home := t.TempDir()
	in := deepseekDetectInput(t, home)

	plan, err := BuildPlan(in, "deepseek-harness", "")
	if err != nil {
		t.Fatalf("BuildPlan: %v", err)
	}
	if len(plan.Ops) != 4 {
		t.Fatalf("expected 4 ops, got %d", len(plan.Ops))
	}

	pluginDir := filepath.Join(home, ".dsh", "eye", "dsh-openboss-eye")
	if plan.Ops[0].Op != "copyDir" || plan.Ops[0].DstAbs != pluginDir {
		t.Fatalf("copyDir op wrong: %+v", plan.Ops[0])
	}
	patchPath := filepath.Join(home, ".dsh", "cordis.patch.yml")
	if plan.Ops[2].Op != "append" || plan.Ops[2].PathAbs != patchPath {
		t.Fatalf("append op wrong: %+v", plan.Ops[2])
	}
	wantName := filepath.Join(pluginDir, "index.js")
	if !strings.Contains(plan.Ops[2].Content, wantName) {
		t.Fatalf("append content missing expanded module path %q:\n%s", wantName, plan.Ops[2].Content)
	}
	if plan.Ops[3].Op != "fetchAgentMd" || plan.Ops[3].PathAbs != filepath.Join(home, ".dsh", "AGENTS.md") {
		t.Fatalf("fetchAgentMd op wrong: %+v", plan.Ops[3])
	}

	plan.Fetcher = func(agent string) (string, error) {
		if agent != "deepseek-harness" {
			t.Fatalf("fetcher agent = %q", agent)
		}
		return "# openboss monitoring body", nil
	}
	plan.GuideFetcher = func() (string, error) { return "# boss tool guide", nil }

	if err := ApplyManifest(plan); err != nil {
		t.Fatalf("ApplyManifest: %v", err)
	}

	installedBundle, err := os.ReadFile(filepath.Join(pluginDir, "index.js"))
	if err != nil || len(installedBundle) == 0 {
		t.Fatalf("index.js not installed: %v", err)
	}
	if guide, err := os.ReadFile(filepath.Join(pluginDir, "tool-guide.md")); err != nil || string(guide) != "# boss tool guide" {
		t.Fatalf("tool-guide.md not deployed: %v %q", err, string(guide))
	}
	patch, err := os.ReadFile(patchPath)
	if err != nil {
		t.Fatalf("cordis.patch.yml not created: %v", err)
	}
	for _, want := range []string{"# [openboss]:start", "- id: openboss-eye", wantName, "- insert:"} {
		if !strings.Contains(string(patch), want) {
			t.Fatalf("cordis.patch.yml missing %q:\n%s", want, string(patch))
		}
	}
	agentsMD, err := os.ReadFile(filepath.Join(home, ".dsh", "AGENTS.md"))
	if err != nil {
		t.Fatalf("AGENTS.md not created: %v", err)
	}
	if !strings.Contains(string(agentsMD), "<!-- [openboss]:start") ||
		!strings.Contains(string(agentsMD), "# openboss monitoring body") {
		t.Fatalf("AGENTS.md block missing:\n%s", string(agentsMD))
	}

	inst, err := CheckInstalled(in, "deepseek-harness", "")
	if err != nil {
		t.Fatalf("CheckInstalled: %v", err)
	}
	if !inst.Found || !inst.NameOK {
		t.Fatalf("install not detected: %+v", inst)
	}
	// The pin tracks the package's own version file: bumping the EYE package
	// must never require editing this test (a stale pin fails the suite for the
	// wrong reason).
	wantVersion := deepseekPackageVersion(t)
	if inst.Version != wantVersion {
		t.Fatalf("detected version %q, want %q", inst.Version, wantVersion)
	}
	if !inst.ContentChecked || !inst.ContentMatched {
		t.Fatalf("installed bundle does not match the archive: %+v", inst)
	}

	unplan, err := BuildUninstallPlan(in, "deepseek-harness", "")
	if err != nil {
		t.Fatalf("BuildUninstallPlan: %v", err)
	}
	if _, err := ApplyUninstall(unplan); err != nil {
		t.Fatalf("ApplyUninstall: %v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginDir, "index.js")); !os.IsNotExist(err) {
		t.Fatalf("index.js still present after uninstall: %v", err)
	}
	patchAfter, _ := os.ReadFile(patchPath)
	if strings.Contains(string(patchAfter), "[openboss]:start") {
		t.Fatalf("cordis.patch.yml block still present after uninstall:\n%s", string(patchAfter))
	}
	agentsAfter, _ := os.ReadFile(filepath.Join(home, ".dsh", "AGENTS.md"))
	if strings.Contains(string(agentsAfter), "[openboss]:start") {
		t.Fatalf("AGENTS.md block still present after uninstall:\n%s", string(agentsAfter))
	}
}

// deepseekPackageVersion reads the version literal out of the in-repo package so
// the lifecycle test asserts "the installed bundle reports the package's
// version" instead of a hand-maintained pin that drifts on every bump.
func deepseekPackageVersion(t *testing.T) string {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	path := filepath.Join(repoRoot, "EYE", "deepseek-harness", "src", "version.ts")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Skipf("deepseek-harness version file missing: %v", err)
	}
	const needle = `export const EYE_VERSION = "`
	text := string(raw)
	i := strings.Index(text, needle)
	if i < 0 {
		t.Fatalf("EYE_VERSION not found in %s", path)
	}
	rest := text[i+len(needle):]
	j := strings.Index(rest, `"`)
	if j < 0 {
		t.Fatalf("EYE_VERSION literal unterminated in %s", path)
	}
	return rest[:j]
}
