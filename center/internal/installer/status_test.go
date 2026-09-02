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
