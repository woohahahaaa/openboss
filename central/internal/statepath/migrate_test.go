package statepath

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestMigrate_copiesLegacyState_whenOpenBossStateIsAbsent(t *testing.T) {
	// Given
	home := t.TempDir()
	legacy := filepath.Join(home, ".wogo")
	if err := os.MkdirAll(legacy, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "config.json"), []byte(`{"port":19001}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// When
	err := Migrate(home)

	// Then
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(home, ".openboss", "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != `{"port":19001}` {
		t.Fatalf("copied config = %q", data)
	}
}

func TestMigrate_keepsExistingOpenBossState_whenLegacyStateIsAbsent(t *testing.T) {
	// Given
	home := t.TempDir()
	current := filepath.Join(home, ".openboss")
	if err := os.MkdirAll(current, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(current, "config.json"), []byte(`{"port":19002}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// When
	err := Migrate(home)

	// Then
	if err != nil {
		t.Fatal(err)
	}
}

func TestMigrate_refusesConflictingNewerOpenBossState(t *testing.T) {
	// Given
	home := t.TempDir()
	for _, dir := range []string{".wogo", ".openboss"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, ".wogo", "config.json"), []byte("legacy"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".openboss", "config.json"), []byte("current"), 0o600); err != nil {
		t.Fatal(err)
	}

	// When
	err := Migrate(home)

	// Then
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("Migrate() error = %v, want ErrConflict", err)
	}
}

func TestMigrate_copiesOnlyMissingFilesForPartialMigration(t *testing.T) {
	// Given
	home := t.TempDir()
	for _, dir := range []string{".wogo", ".openboss"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, ".wogo", "quiet-overrides.json"), []byte("legacy"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".openboss", "config.json"), []byte("current"), 0o600); err != nil {
		t.Fatal(err)
	}

	// When
	err := Migrate(home)

	// Then
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(home, ".openboss", "quiet-overrides.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "legacy" {
		t.Fatalf("copied state = %q", data)
	}
}

func TestPath_usesOpenBossStateDirectory(t *testing.T) {
	// Given
	home := t.TempDir()

	// When
	got := Path(home, "port")

	// Then
	want := filepath.Join(home, ".openboss", "port")
	if got != want {
		t.Fatalf("Path() = %q, want %q", got, want)
	}
}
