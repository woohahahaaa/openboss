// Package statepath owns OpenBoss's persistent-state directory and the
// one-time migration from the legacy WOGO directory.
package statepath

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

var ErrConflict = errors.New("OpenBoss state conflicts with legacy WOGO state")

const (
	DirName       = ".openboss"
	legacyDirName = ".wogo"
)

// Migrate copies legacy state into ~/.openboss once. Existing OpenBoss files
// are never overwritten; a full legacy/current conflict is rejected.
func Migrate(home string) error {
	legacy := filepath.Join(home, legacyDirName)
	current := filepath.Join(home, DirName)
	legacyInfo, legacyErr := os.Stat(legacy)
	if errors.Is(legacyErr, os.ErrNotExist) {
		return nil
	}
	if legacyErr != nil {
		return fmt.Errorf("inspect legacy state: %w", legacyErr)
	}
	if !legacyInfo.IsDir() {
		return fmt.Errorf("legacy state path is not a directory: %s", legacy)
	}
	if _, err := os.Stat(current); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect OpenBoss state: %w", err)
	}
	return copyDir(legacy, current)
}

func Path(home string, name string) string {
	return filepath.Join(home, DirName, name)
}

func copyDir(source string, destination string) error {
	return filepath.WalkDir(source, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		target := filepath.Join(destination, rel)
		if entry.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("unsupported legacy state entry: %s", path)
		}
		return copyFile(path, target)
	})
}

func copyFile(source string, destination string) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return err
	}
	if current, err := os.Stat(destination); err == nil {
		if current.ModTime().After(info.ModTime()) {
			return fmt.Errorf("%w: %s", ErrConflict, destination)
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	out, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}
