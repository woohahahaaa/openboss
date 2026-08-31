package codexhooks

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUpsertTrustSectionPreservesOtherConfig(t *testing.T) {
	in := "model = \"x\"\n\n[plugins.\"other\"]\nenabled = true\n"
	out := upsertTrustSection(in, "openboss-eye@openboss-local:hooks.json:stop:0:0", "sha256:abc")
	if !strings.Contains(out, "model = \"x\"") || !strings.Contains(out, "[plugins.\"other\"]") {
		t.Fatalf("unrelated config was lost:\n%s", out)
	}
	if !strings.Contains(out, "[hooks.state.\"openboss-eye@openboss-local:hooks.json:stop:0:0\"]\ntrusted_hash = \"sha256:abc\"") {
		t.Fatalf("trust section missing:\n%s", out)
	}
}

func TestUpsertTrustSectionUpdatesIdempotently(t *testing.T) {
	in := "[hooks.state.\"k\"]\ntrusted_hash = \"sha256:old\"\nother = true\n\n[next]\nx = 1\n"
	out := upsertTrustSection(in, "k", "sha256:new")
	out = upsertTrustSection(out, "k", "sha256:new")
	if strings.Count(out, "[hooks.state.\"k\"]") != 1 || strings.Count(out, "trusted_hash = \"sha256:new\"") != 1 {
		t.Fatalf("update was not idempotent:\n%s", out)
	}
	if !strings.Contains(out, "other = true") || !strings.Contains(out, "[next]") {
		t.Fatalf("section content was lost:\n%s", out)
	}
}

func TestMergeTrustedHashesWritesBackupAndPreservesFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	original := "model = \"x\"\n"
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := mergeTrustedHashes(path, map[string]string{"k": "sha256:abc"}); err != nil {
		t.Fatal(err)
	}
	backup, err := os.ReadFile(path + ".bak-openboss-hooks")
	if err != nil || string(backup) != original {
		t.Fatalf("backup = %q err=%v", backup, err)
	}
	got, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(got), "trusted_hash = \"sha256:abc\"") {
		t.Fatalf("config = %q err=%v", got, err)
	}
}

func TestNormalizeEventMatchesCodexAndPayloadNames(t *testing.T) {
	if normalizeEvent("UserPromptSubmit") != normalizeEvent("userPromptSubmit") {
		t.Fatal("event names should normalize equally")
	}
}
