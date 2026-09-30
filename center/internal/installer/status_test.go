package installer

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestCheckOpsApplied(t *testing.T) {
	dir := t.TempDir()
	existing := filepath.Join(dir, "present.toml")
	if err := os.WriteFile(existing, []byte("a=new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	withBlock := filepath.Join(dir, "AGENTS.md")
	if err := os.WriteFile(withBlock, []byte("x\n<!-- s -->\n<!-- e -->\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := filepath.Join(dir, "cfg.json")
	if err := os.WriteFile(cfg, []byte(`{"a":{"b":1}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	appended := filepath.Join(dir, "app.toml")
	if err := os.WriteFile(appended, []byte("k=v\nmarker-line\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	removed := filepath.Join(dir, "gone.txt") // does not exist

	ops := []OpExec{
		{Op: "copy", DstAbs: existing},
		{Op: "copy", DstAbs: filepath.Join(dir, "missing.js")},
		{Op: "remove", PathAbs: removed},
		{Op: "remove", PathAbs: existing},
		{Op: "modify", PathAbs: existing, To: "new"},
		{Op: "modify", PathAbs: existing, To: "nope"},
		{Op: "jsonSet", PathAbs: cfg, Key: "a.b"},
		{Op: "jsonSet", PathAbs: cfg, Key: "a.x"},
		{Op: "append", PathAbs: appended, Marker: "marker-line"},
		{Op: "append", PathAbs: appended, Marker: "absent"},
		{Op: "blockReplace", PathAbs: withBlock, StartMarker: "<!-- s -->"},
		{Op: "blockReplace", PathAbs: existing, StartMarker: "<!-- s -->"},
		{Op: "blockRemove", PathAbs: withBlock, StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
		{Op: "blockRemove", PathAbs: removed, StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
		{Op: "fetchAgentMd", PathAbs: withBlock, StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
		{Op: "fetchAgentMd", PathAbs: existing, StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
	}
	got := CheckOpsApplied(ops)
	want := []bool{
		true,  // copy dst exists
		false, // copy dst missing
		true,  // remove target gone → done
		false, // remove target exists → not done
		true,  // modify contains "new"
		false, // modify lacks "nope"
		true,  // jsonSet key exists
		false, // jsonSet key missing
		true,  // append marker present
		false, // append marker absent
		true,  // blockReplace start marker present
		false, // blockReplace no marker
		false, // blockRemove still contains markers → not done
		true,  // blockRemove target missing → done
		true,  // fetchAgentMd start marker present
		false, // fetchAgentMd no marker
	}
	if len(got) != len(want) {
		t.Fatalf("len=%d want %d", len(got), len(want))
	}
	for i, w := range want {
		if got[i] != w {
			t.Errorf("op[%d] %s: got %v want %v", i, ops[i].Op, got[i], w)
		}
	}
}

// TestCheckOpsAppliedCopyContentVerifiesArchive asserts that a copy/copyDir
// step is only 已安装 when the destination matches the archive byte-for-byte —
// a stale file of a different build must read as 未完成.
func TestCheckOpsAppliedCopyContentVerifiesArchive(t *testing.T) {
	dir := t.TempDir()
	archive := filepath.Join(dir, "archive")
	if err := os.MkdirAll(archive, 0o755); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(archive, "plugin.js")
	if err := os.WriteFile(src, []byte("console.log('v2')\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	same := filepath.Join(dir, "same.js")
	if err := os.WriteFile(same, []byte("console.log('v2')\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(dir, "stale.js")
	if err := os.WriteFile(stale, []byte("console.log('v1')\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// copyDir tree: archive/with two files, dst matching one and differing one.
	srcTree := filepath.Join(archive, "tree")
	if err := os.MkdirAll(srcTree, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcTree, "a.js"), []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcTree, "b.js"), []byte("b"), 0o644); err != nil {
		t.Fatal(err)
	}
	goodTree := filepath.Join(dir, "goodtree")
	if err := os.MkdirAll(goodTree, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(goodTree, "a.js"), []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(goodTree, "b.js"), []byte("b"), 0o644); err != nil {
		t.Fatal(err)
	}
	badTree := filepath.Join(dir, "badtree")
	if err := os.MkdirAll(badTree, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(badTree, "a.js"), []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(badTree, "b.js"), []byte("CHANGED"), 0o644); err != nil {
		t.Fatal(err)
	}

	ops := []OpExec{
		{Op: "copy", SrcAbs: src, DstAbs: same},
		{Op: "copy", SrcAbs: src, DstAbs: stale},
		{Op: "copy", SrcAbs: src, DstAbs: filepath.Join(dir, "missing.js")},
		{Op: "copy", SrcAbs: filepath.Join(dir, "no-archive.js"), DstAbs: stale}, // unverifiable → existence
		{Op: "copyDir", SrcAbs: srcTree, DstAbs: goodTree},
		{Op: "copyDir", SrcAbs: srcTree, DstAbs: badTree},
		{Op: "copyDir", SrcAbs: srcTree, DstAbs: filepath.Join(dir, "nodir")},
	}
	got := CheckOpsApplied(ops)
	want := []bool{true, false, false, true, true, false, false}
	for i, w := range want {
		if got[i] != w {
			t.Errorf("op[%d] %s: got %v want %v", i, ops[i].Op, got[i], w)
		}
	}
}

func TestCheckUninstallOpsApplied(t *testing.T) {
	dir := t.TempDir()
	present := filepath.Join(dir, "present.toml")
	if err := os.WriteFile(present, []byte("a=old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	withNew := filepath.Join(dir, "not-uninstalled.toml")
	if err := os.WriteFile(withNew, []byte("a=new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	withBlock := filepath.Join(dir, "AGENTS.md")
	if err := os.WriteFile(withBlock, []byte("x\n<!-- s -->\n<!-- e -->\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := filepath.Join(dir, "cfg.json")
	if err := os.WriteFile(cfg, []byte(`{"a":{"b":1}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	appended := filepath.Join(dir, "app.toml")
	if err := os.WriteFile(appended, []byte("k=v\nmarker-line\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gone := filepath.Join(dir, "gone.txt") // does not exist

	ops := []OpExec{
		{Op: "remove", PathAbs: gone},
		{Op: "remove", PathAbs: present},
		{Op: "modify", PathAbs: present, From: "new", To: "old"},
		{Op: "modify", PathAbs: withNew, From: "new", To: "old"},
		{Op: "modify", PathAbs: gone, From: "new", To: "old"},
		{Op: "jsonSetDelete", PathAbs: cfg, Key: "a.b"},
		{Op: "jsonSetDelete", PathAbs: cfg, Key: "a.x"},
		{Op: "jsonSetDelete", PathAbs: gone, Key: "a.b"},
		{Op: "appendRemove", PathAbs: appended, Marker: "marker-line"},
		{Op: "appendRemove", PathAbs: appended, Marker: "absent"},
		{Op: "appendRemove", PathAbs: gone, Marker: "marker-line"},
		{Op: "blockRemove", PathAbs: withBlock, StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
		{Op: "blockRemove", PathAbs: present, StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
		{Op: "blockRemove", PathAbs: gone, StartMarker: "<!-- s -->", EndMarker: "<!-- e -->"},
		{Op: "unknown", PathAbs: present},
	}
	got := CheckUninstallOpsApplied(ops)
	want := []bool{
true,  // remove target gone → no residue
		false, // remove target exists → residue
		true,  // modify restored (contains to, not from) → clean
		false, // modify still contains from → residue
		true,  // modify target missing → clean
		false, // jsonSetDelete key still present → residue
		true,  // jsonSetDelete key already gone → clean
		true,  // jsonSetDelete target missing → clean
		false, // appendRemove marker still present → residue
		true,  // appendRemove marker absent → clean
		true,  // appendRemove target missing → clean
		false, // blockRemove still contains markers → residue
		true,  // blockRemove no markers → clean
		true,  // blockRemove target missing → clean
		false, // unknown op → not clean
	}
	if len(got) != len(want) {
		t.Fatalf("len=%d want %d", len(got), len(want))
	}
	for i, w := range want {
		if got[i] != w {
			t.Errorf("op[%d] %s: got %v want %v", i, ops[i].Op, got[i], w)
		}
	}
}

func TestJSONKeyExists(t *testing.T) {
	if !jsonKeyExists([]byte(`{"a":{"b":1}}`), "a.b") {
		t.Fatal("a.b should exist")
	}
	if jsonKeyExists([]byte(`{"a":{"b":1}}`), "a.c") {
		t.Fatal("a.c should not exist")
	}
	if jsonKeyExists([]byte(`{"a":1}`), "a.b") {
		t.Fatal("scalar a should not nest")
	}
	if jsonKeyExists([]byte(`not json`), "a") {
		t.Fatal("invalid json should be false")
	}
	if jsonKeyExists(nil, "") {
		t.Fatal("empty should be false")
	}
}

var _ = json.Marshal
