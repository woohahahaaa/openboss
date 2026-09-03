// Package eyeembed bundles the OpenBoss EYE directory (agent plugin
// manifests and source bundles) into the Wails binary so the .app is
// fully self-contained: no separate EYE/ copy needed at build or run
// time.
//
// At startup the Wails app extracts the embedded tree into a per-user
// directory under ~/.openboss/eye/ and sets OPENBOSS_EYE_DIR so the
// running center backend can discover every supported agent.
package eyeembed

import (
	"embed"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
)

//go:embed all:EYE
var eyeFS embed.FS

// Extract materializes the embedded EYE tree under ~/.openboss/eye/
// and returns that path. Safe to call multiple times: the second call
// is a no-op and returns the cached path.
func Extract(logf func(string, ...any)) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	target := filepath.Join(home, ".openboss", "eye")
	marker := filepath.Join(target, ".extracted-by-wails")
	if _, err := os.Stat(marker); err == nil {
		logf("eyeembed: using cached %s", target)
		return target, nil
	}

	if err := os.MkdirAll(target, 0o755); err != nil {
		return "", fmt.Errorf("mkdir %s: %w", target, err)
	}
	if err := walk(eyeFS, "EYE", target, logf); err != nil {
		return "", err
	}
	if err := os.WriteFile(marker, []byte(runtime.GOOS+"\n"), 0o644); err != nil {
		logf("eyeembed: write marker: %v", err)
	}
	logf("eyeembed: extracted to %s", target)
	return target, nil
}

func walk(fsys fs.FS, dir, dest string, logf func(string, ...any)) error {
	entries, err := fs.ReadDir(fsys, dir)
	if err != nil {
		return fmt.Errorf("read %s: %w", dir, err)
	}
	for _, e := range entries {
		src := filepath.Join(dir, e.Name())
		dst := filepath.Join(dest, e.Name())
		if e.IsDir() {
			if err := os.MkdirAll(dst, 0o755); err != nil {
				return err
			}
			if err := walk(fsys, src, dst, logf); err != nil {
				return err
			}
			continue
		}
		if err := copyFile(fsys, src, dst); err != nil {
			return err
		}
	}
	return nil
}

func copyFile(fsys fs.FS, src, dst string) error {
	in, err := fsys.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	return nil
}
