package installer

import (
	"os"
	"path/filepath"
	"testing"
)

// TestApplyManifest_copyCreatesDestinationDir pins the WorkBuddy marketplace
// descriptor install: the `copy` op lands in <marketplace>/.codebuddy-plugin/,
// a sibling directory the earlier `copyDir` op does not create, so on a fresh
// install the destination parent must be created by the copy itself. Without
// it the install failed with:
//
//	installer: copy ...marketplace.json: open ...marketplace.json: no such file or directory
func TestApplyManifest_copyCreatesDestinationDir(t *testing.T) {
	root := t.TempDir()
	src := filepath.Join(root, "marketplace.json")
	if err := os.WriteFile(src, []byte(`{"name":"openboss-local"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// The parent of dst does not exist yet.
	dst := filepath.Join(root, "openboss-local", ".codebuddy-plugin", "marketplace.json")

	plan := &Plan{Ops: []OpExec{{Op: "copy", SrcAbs: src, DstAbs: dst}}}
	if err := ApplyManifest(plan); err != nil {
		t.Fatalf("ApplyManifest: %v", err)
	}

	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatalf("read copied file: %v", err)
	}
	if string(got) != `{"name":"openboss-local"}` {
		t.Fatalf("copied content = %q", got)
	}
}
