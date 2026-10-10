package installer

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReverseOps(t *testing.T) {
	ops := []Operation{
		{Op: "copy", Dst: "<home>/plugins/a.js"},
		{Op: "copyDir", Dst: "<home>/plugins/dir"},
		{Op: "modify", Path: "<home>/conf.toml", From: "old", To: "new"},
		{Op: "jsonSet", Path: "<home>/cfg.json", Key: "a.b", Value: json.RawMessage(`1`)},
		{Op: "append", Path: "<home>/conf.toml", Marker: "<!-- x -->", Content: "block"},
		{Op: "blockReplace", Path: "<home>/AGENTS.md", StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
		{Op: "remove", Path: "<home>/old.txt"},
	}
	rev := reverseOps(ops)
	wantOps := []string{"remove", "remove", "modify", "jsonSetDelete", "appendRemove", "blockRemove"}
	if len(rev) != len(wantOps) {
		t.Fatalf("reverseOps len = %d, want %d", len(rev), len(wantOps))
	}
	for i, w := range wantOps {
		if rev[i].Op != w {
			t.Fatalf("reverseOps[%d].Op = %q, want %q", i, rev[i].Op, w)
		}
	}
	// modify is swapped back.
	if rev[2].From != "new" || rev[2].To != "old" {
		t.Fatalf("modify reverse wrong: from=%q to=%q", rev[2].From, rev[2].To)
	}
	// remove stays remove with the copied dst path.
	if rev[0].Path != ops[0].Dst {
		t.Fatalf("copy reverse path = %q, want %q", rev[0].Path, ops[0].Dst)
	}
}

func TestUninstallOps_prefersExplicit(t *testing.T) {
	m := &Manifest{
		Operations: []Operation{{Op: "copy", Dst: "<home>/a"}},
		Uninstall:  []Operation{{Op: "remove", Path: "<home>/only-this"}},
	}
	ops := UninstallOps(m)
	if len(ops) != 1 || ops[0].Path != "<home>/only-this" {
		t.Fatalf("explicit uninstall not preferred: %#v", ops)
	}
	m2 := &Manifest{Operations: []Operation{{Op: "copy", Dst: "<home>/b"}}}
	if ops2 := UninstallOps(m2); len(ops2) != 1 || ops2[0].Path != "<home>/b" {
		t.Fatalf("reversed uninstall wrong: %#v", ops2)
	}
}

func TestApplyUninstall_removeAndBackupMutation(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "conf.toml")
	if err := os.WriteFile(target, []byte("a=new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	plan := &UninstallPlan{
		Agent: "opencode",
		Ops: []OpExec{
			{Op: "modify", PathAbs: target, From: "new", To: "old"},
			{Op: "remove", PathAbs: filepath.Join(dir, "nope-missing")},
		},
	}
	backup, err := ApplyUninstall(plan)
	if err != nil {
		t.Fatalf("ApplyUninstall: %v", err)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "a=old\n" {
		t.Fatalf("uninstall modify result = %q", data)
	}
	if backup == "" {
		t.Fatal("backup dir should be non-empty when a file was mutated")
	}
	entries, err := os.ReadDir(backup)
	if err != nil || len(entries) == 0 {
		t.Fatalf("backup dir should contain the pre-uninstall file: %v", err)
	}
}

func TestApplyUninstall_noChange_noBackup(t *testing.T) {
	plan := &UninstallPlan{
		Agent: "opencode",
		Ops:   []OpExec{{Op: "remove", PathAbs: filepath.Join(t.TempDir(), "gone")}},
	}
	backup, err := ApplyUninstall(plan)
	if err != nil {
		t.Fatalf("ApplyUninstall: %v", err)
	}
	if backup != "" {
		t.Fatalf("no-op uninstall should not produce a backup dir, got %q", backup)
	}
}

// TestUninstall_ignoresAgentPresence locks the rule that uninstall always
// scans for and removes residual files regardless of whether the agent
// software is installed: the prober reports the agent as not installed, yet
// the residual file is still removed (uninstall never consults the hint).
func TestUninstall_ignoresAgentPresence(t *testing.T) {
	exe := t.TempDir()
	writeManifest(t, filepath.Join(exe, "EYE", "chatgpt"), "chatgpt")
	in := testInput(t, exe)
	// Simulate the agent software being entirely absent.
	in.VersionProber = fakeProber(AgentVersion{})

	home := in.HomeDir
	residual := filepath.Join(home, ".config", "opencode", "plugins", "chatgpt-bundle.js")
	if err := os.MkdirAll(filepath.Dir(residual), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(residual, []byte("residual eye file"), 0o644); err != nil {
		t.Fatal(err)
	}

	plan, err := BuildUninstallPlan(in, "chatgpt", "")
	if err != nil {
		t.Fatalf("BuildUninstallPlan: %v", err)
	}
	if _, err := ApplyUninstall(plan); err != nil {
		t.Fatalf("ApplyUninstall: %v", err)
	}
	if _, err := os.Stat(residual); !os.IsNotExist(err) {
		t.Fatalf("residual file should be removed even though the agent is not installed, stat err = %v", err)
	}
}

// TestBuildUninstallPlan_versionedPreservesLabel pins that a versioned
// package's uninstall plan is built from the detected version and carries its
// label.
func TestBuildUninstallPlan_versionedPreservesLabel(t *testing.T) {
	exe := t.TempDir()
	writeVersionedPackage(t, exe, "opencode", []versionSpecJSON{
		{Folder: "v1", Version: "(,2)"},
		{Folder: "v2", Version: "[2,)"},
	})
	in := testInput(t, exe)
	plan, err := BuildUninstallPlan(in, "opencode", "")
	if err != nil {
		t.Fatal(err)
	}
	if plan.VersionLabel != "v1" {
		t.Fatalf("VersionLabel = %q, want v1 (first entry)", plan.VersionLabel)
	}
	plan, err = BuildUninstallPlan(in, "opencode", "v2")
	if err != nil {
		t.Fatal(err)
	}
	if plan.VersionLabel != "v2" {
		t.Fatalf("VersionLabel = %q, want v2", plan.VersionLabel)
	}
}

func TestJsonKeyDelete(t *testing.T) {
	in := []byte(`{"a": {"b": 1, "c": 2}}`)
	out, err := jsonKeyDelete(in, "a.b")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), `"b"`) {
		t.Fatalf("key b not removed: %s", out)
	}
	// Missing key is a no-op, same bytes.
	again, err := jsonKeyDelete(in, "x.y")
	if err != nil || string(again) != string(in) {
		t.Fatalf("missing-key delete should no-op: %v %q", err, again)
	}
}

func TestStripAppendedBlock(t *testing.T) {
	content := "# config\n\nblock-line1\nblock-line2\nx-marker\n\n# next section"
	out := stripAppendedBlock(content, "x-marker")
	if strings.Contains(out, "x-marker") {
		t.Fatalf("marker line not stripped: %q", out)
	}
	if !strings.Contains(out, "# config") || !strings.Contains(out, "# next section") {
		t.Fatalf("surrounding content lost: %q", out)
	}
	// Missing marker: unchanged.
	if out := stripAppendedBlock(content, "nope"); out != content {
		t.Fatalf("missing marker should no-op")
	}
}

func TestStripAppendedBlockByContent(t *testing.T) {
	block := "# openboss\nb1\nb2\n"
	content := "# config\n\n" + block + "# next section"
	out := stripAppendedBlockByContent(content, block)
	if strings.Contains(out, "openboss") || strings.Contains(out, "\nb1\n") {
		t.Fatalf("block not stripped: %q", out)
	}
	if !strings.Contains(out, "# config") || !strings.Contains(out, "# next section") {
		t.Fatalf("surrounding content lost: %q", out)
	}
	// Missing block: unchanged.
	if out := stripAppendedBlockByContent(content, "missing-block\n"); out != content {
		t.Fatalf("missing block should no-op")
	}
}
