// Apply execution for manifest-driven installs.
package installer

import (
	"encoding/json"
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
// replacement inside an existing file; jsonSet deep-merges a JSON value
// into a file at a dotted key path.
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
		case "jsonSet":
			if err := jsonSetFile(op.PathAbs, op.Key, op.Value); err != nil {
				return fmt.Errorf("installer: jsonSet %s: %w", op.PathAbs, err)
			}
		case "append":
			if err := appendBlock(op.PathAbs, op.Marker, op.Content); err != nil {
				return fmt.Errorf("installer: append %s: %w", op.PathAbs, err)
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

// jsonSetFile deep-merges value into the JSON file at path under the dotted
// key. A missing file is created holding just the merged result; an existing
// file that is not valid JSON is left untouched and reported as an error so a
// broken target config fails loudly instead of being silently rewritten.
// Everything outside the targeted key path is preserved byte-for-byte in
// structure (the file is re-marshalled, so formatting may normalize).
func jsonSetFile(path, key string, value json.RawMessage) error {
	if key == "" {
		return fmt.Errorf("jsonSet requires a non-empty key")
	}
	var doc map[string]any
	data, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(data) > maxManifestFileBytes {
			return fmt.Errorf("jsonSet target %s too large (%d bytes > %d cap)", path, len(data), maxManifestFileBytes)
		}
		if err := json.Unmarshal(data, &doc); err != nil {
			return fmt.Errorf("jsonSet target %s is not valid JSON: %v (refusing to rewrite it; fix the config file and retry)", path, err)
		}
		if doc == nil {
			doc = map[string]any{}
		}
	case os.IsNotExist(err):
		doc = map[string]any{}
	default:
		return err
	}

	segments := strings.Split(key, ".")
	cur := doc
	for _, seg := range segments[:len(segments)-1] {
		if seg == "" {
			return fmt.Errorf("jsonSet key %q contains an empty segment", key)
		}
		next, ok := cur[seg].(map[string]any)
		if !ok {
			next = map[string]any{}
			cur[seg] = next
		}
		cur = next
	}
	var val any
	if err := json.Unmarshal(value, &val); err != nil {
		return fmt.Errorf("jsonSet value for %q is not valid JSON: %v", key, err)
	}
	cur[segments[len(segments)-1]] = val

	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	return os.WriteFile(path, out, 0o644)
}

// appendBlock appends content to the file at path, guarded by marker for
// idempotency. A missing file is created holding just the block; an existing
// file is left untouched when it already contains marker; otherwise content
// is appended after a blank line so the block never merges into the previous
// line (TOML sections and many config formats need whitespace separation).
func appendBlock(path, marker, content string) error {
	if marker == "" {
		return fmt.Errorf("append requires a non-empty marker")
	}
	if content == "" {
		return fmt.Errorf("append requires non-empty content")
	}
	data, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(data) > maxManifestFileBytes {
			return fmt.Errorf("append target %s too large (%d bytes > %d cap)", path, len(data), maxManifestFileBytes)
		}
		if strings.Contains(string(data), marker) {
			return nil
		}
		block := content
		if !strings.HasSuffix(block, "\n") {
			block += "\n"
		}
		sep := "\n"
		if len(data) > 0 && data[len(data)-1] == '\n' {
			sep = ""
		}
		return os.WriteFile(path, append(data, sep+block...), 0o644)
	case os.IsNotExist(err):
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		block := content
		if !strings.HasSuffix(block, "\n") {
			block += "\n"
		}
		return os.WriteFile(path, []byte(block), 0o644)
	default:
		return err
	}
}
