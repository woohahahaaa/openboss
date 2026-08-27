package auth

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

var hex64 = regexp.MustCompile(`^[0-9a-f]{64}$`)

// TestLoadOrCreate_generatesAndPersists pins that a missing token file gets a
// fresh 32-byte hex token (64 hex chars) written atomically with 0600 mode.
func TestLoadOrCreate_generatesAndPersists(t *testing.T) {
	// Given: no token file yet.
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)

	// When: LoadOrCreate creates it.
	tok, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}

	// Then: the token is a 32-byte hex string and the file exists with 0600.
	if !hex64.MatchString(tok) {
		t.Fatalf("token %q is not 64 hex chars", tok)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat token file: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("token file mode = %o, want 0600", perm)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != tok {
		t.Fatalf("file content %q != returned token %q", string(got), tok)
	}
}

// TestLoadOrCreate_isIdempotent pins that a second call reads the existing
// file back unchanged (a central restart must not rotate the token).
func TestLoadOrCreate_isIdempotent(t *testing.T) {
	// Given: an existing token file.
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)
	first, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}

	// When: LoadOrCreate is called again.
	second, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}

	// Then: both calls return the same token.
	if second != first {
		t.Fatalf("second call returned %q, want same token %q", second, first)
	}
}

// TestLoadOrCreate_readsExistingContent pins that an externally written token
// file is adopted verbatim (survives restart with a hand-authored token).
func TestLoadOrCreate_readsExistingContent(t *testing.T) {
	// Given: a pre-existing token file.
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)
	const existing = "aabbccdd"
	if err := os.WriteFile(path, []byte(existing+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// When: LoadOrCreate reads it.
	tok, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}

	// Then: the existing token is returned, not a fresh one.
	if tok != existing {
		t.Fatalf("token = %q, want existing %q", tok, existing)
	}
}

// TestLoadOrCreate_atomicWriteLeavesNoTempFile pins atomicity: after the
// write only the final token file remains in the directory.
func TestLoadOrCreate_atomicWriteLeavesNoTempFile(t *testing.T) {
	// Given: an empty state dir.
	dir := t.TempDir()

	// When: the token is created.
	if _, err := LoadOrCreate(filepath.Join(dir, FileName)); err != nil {
		t.Fatal(err)
	}

	// Then: the directory holds exactly the token file.
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != FileName {
		t.Fatalf("entries = %v, want only %s", entries, FileName)
	}
}
