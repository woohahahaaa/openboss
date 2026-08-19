// Apply execution for manifest-driven installs.
package installer

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// maxManifestFileBytes caps how much of a bundle is read for version/state
// detection so an unexpectedly large payload cannot exhaust central's memory.
const maxManifestFileBytes = 5 << 20 // 5 MB

// readManifestFileCapped returns the file contents, refusing files larger
// than maxManifestFileBytes.
func readManifestFileCapped(path string) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Size() > maxManifestFileBytes {
		return nil, fmt.Errorf("file too large (%d bytes > %d cap)", info.Size(), maxManifestFileBytes)
	}
	return os.ReadFile(path)
}

// ApplyManifest executes every operation of a resolved Plan in order.
// copy/copyDir overwrite existing destinations; remove deletes a file
// (missing file is not an error); modify performs an exact-substring
// replacement inside an existing file.
func ApplyManifest(plan *Plan) error {
	for _, op := range plan.Ops {
		switch op.Op {
		case "copy":
			if err := copyFile(op.SrcAbs, op.DstAbs, 0o644); err != nil {
				return fmt.Errorf("installer: copy %s -> %s: %w", op.SrcAbs, op.DstAbs, err)
			}
		case "copyDir":
			if err := copyTree(op.SrcAbs, op.DstAbs); err != nil {
				return fmt.Errorf("installer: copyDir %s -> %s: %w", op.SrcAbs, op.DstAbs, err)
			}
		case "remove":
			if err := os.Remove(op.PathAbs); err != nil && !os.IsNotExist(err) {
				return fmt.Errorf("installer: remove %s: %w", op.PathAbs, err)
			}
		case "modify":
			if err := modifyFile(op.PathAbs, op.From, op.To); err != nil {
				return fmt.Errorf("installer: modify %s: %w", op.PathAbs, err)
			}
		default:
			return fmt.Errorf("installer: unhandled op %q", op.Op)
		}
	}
	return nil
}

// copyTree recursively copies src into dst, preserving relative structure.
// Existing destination files are overwritten; extra files already at dst are
// left in place.
func copyTree(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return copyFile(src, dst, 0o644)
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	for _, e := range entries {
		s := filepath.Join(src, e.Name())
		d := filepath.Join(dst, e.Name())
		if e.IsDir() {
			if err := copyTree(s, d); err != nil {
				return err
			}
			continue
		}
		if err := copyFile(s, d, 0o644); err != nil {
			return err
		}
	}
	return nil
}

// modifyFile performs an exact-substring replacement inside path. The file is
// read, its content replaced (all occurrences of from), and written back with
// mode 0o644. A missing file or a missing "from" occurrence is an error so a
// misdeclared manifest fails loudly instead of silently corrupting state.
func modifyFile(path, from, to string) error {
	if from == "" {
		return fmt.Errorf("modify requires a non-empty from substring")
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.Size() > maxManifestFileBytes {
		return fmt.Errorf("modify target %s too large (%d bytes > %d cap)", path, info.Size(), maxManifestFileBytes)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if !strings.Contains(string(data), from) {
		return fmt.Errorf("modify target %s does not contain %q", path, from)
	}
	updated := strings.ReplaceAll(string(data), from, to)
	return os.WriteFile(path, []byte(updated), 0o644)
}
