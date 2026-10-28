// Apply execution for manifest-driven installs.
package installer

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// maxManifestFileBytes caps how much of a bundle is read for version/state
// detection so an unexpectedly large payload cannot exhaust center's memory.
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
// into a file at a dotted key path. blockReplace reads a fingerprint block
// from a local payload file; fetchAgentMd instead pulls the body via
// plan.Fetcher (set by the caller, usually Center's config) so the on-disk
// seed always matches Center's runtime config — no per-agent md file needs
// to be shipped.
func ApplyManifest(plan *Plan) error {
	for _, op := range plan.Ops {
		switch op.Op {
		case "copy":
			if err := copyFileCreatingDir(op.SrcAbs, op.DstAbs, 0o644); err != nil {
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
		case "jsonSetDelete":
			if err := jsonSetDeleteFile(op.PathAbs, op.Key); err != nil {
				return fmt.Errorf("installer: jsonSetDelete %s: %w", op.PathAbs, err)
			}
		case "append":
			if err := appendBlock(op.PathAbs, op.Marker, op.Content); err != nil {
				return fmt.Errorf("installer: append %s: %w", op.PathAbs, err)
			}
		case "blockReplace":
			if err := blockReplaceFile(op.PathAbs, op.SrcAbs, op.StartMarker, op.EndMarker); err != nil {
				return fmt.Errorf("installer: blockReplace %s: %w", op.PathAbs, err)
			}
		case "fetchAgentMd":
			if plan.Fetcher == nil {
				return fmt.Errorf("installer: fetchAgentMd %s: no BodyFetcher configured", op.PathAbs)
			}
			body, err := plan.Fetcher(plan.Agent)
			if err != nil {
				return fmt.Errorf("installer: fetchAgentMd %s: %w", op.PathAbs, err)
			}
			if err := writeAgentMdBlock(op.PathAbs, body, op.StartMarker, op.EndMarker); err != nil {
				return fmt.Errorf("installer: fetchAgentMd %s: %w", op.PathAbs, err)
			}
		case "blockRemove":
			if err := blockRemoveFile(op.PathAbs, op.StartMarker, op.EndMarker); err != nil {
				return fmt.Errorf("installer: blockRemove %s: %w", op.PathAbs, err)
			}
		case "toolGuide":
			if plan.GuideFetcher == nil {
				return fmt.Errorf("installer: toolGuide %s: no GuideFetcher configured", op.DstAbs)
			}
			body, err := plan.GuideFetcher()
			if err != nil {
				return fmt.Errorf("installer: toolGuide %s: %w", op.DstAbs, err)
			}
			if err := writeFileCreatingDir(op.DstAbs, []byte(body), 0o644); err != nil {
				return fmt.Errorf("installer: toolGuide %s: %w", op.DstAbs, err)
			}
		default:
			return fmt.Errorf("installer: unhandled op %q", op.Op)
		}
	}
	// Finish on hosts that run their own copy of the plugin: without this the
	// marketplace update stays invisible and the host keeps loading the old
	// version (WorkBuddy only re-imports on its own schedule, if ever).
	if err := applyRuntimeCache(plan); err != nil {
		return err
	}
	return nil
}

// writeFileCreatingDir writes body to path, creating parent directories as
// needed (used by the toolGuide op, whose destination directory may not exist
// yet on a fresh install).
func writeFileCreatingDir(path string, body []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, body, perm)
}

// copyFileCreatingDir copies a single file, creating the destination's parent
// directory first: the `copy` op targets files inside directories the earlier
// `copyDir` op may not have created (e.g. the marketplace descriptor lands in
// <marketplace>/.codebuddy-plugin/, a sibling of the copied plugin folder), so
// a fresh install would otherwise fail with ENOENT.
func copyFileCreatingDir(src, dst string, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return copyFile(src, dst, perm)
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

// Max agent.md block size: the injected prompt body is bounded so a runaway
// config value cannot make the fingerprint block replace user content.
const maxAgentMdBlockBytes = 64 << 10 // 64 KB

// blockLines locates the fingerprint block boundaries in text: the first line
// containing startMarker, and the first later line containing endMarker.
// Returns start/end byte offsets (start inclusive, end exclusive) and whether
// both markers were found. The trailing newline of the end line stays outside
// the block so a remove leaves a clean line boundary.
func blockLines(text, startMarker, endMarker string) (start, end int, ok bool) {
	if startMarker == "" || endMarker == "" {
		return 0, 0, false
	}
	from := 0
	for {
		nl := strings.IndexByte(text[from:], '\n')
		var line string
		if nl < 0 {
			line = text[from:]
		} else {
			line = text[from : from+nl]
		}
		if strings.Contains(line, startMarker) {
			to := from
			afterStart := from + len(line)
			if nl >= 0 {
				afterStart = from + nl + 1
			}
			for {
				nl2 := strings.IndexByte(text[afterStart:], '\n')
				var line2 string
				if nl2 < 0 {
					line2 = text[afterStart:]
				} else {
					line2 = text[afterStart : afterStart+nl2]
				}
				if strings.Contains(line2, endMarker) {
					to = afterStart + len(line2)
					return from, to, true
				}
				if nl2 < 0 {
					break
				}
				afterStart += nl2 + 1
			}
		}
		if nl < 0 {
			break
		}
		from += nl + 1
	}
	return 0, 0, false
}

// applyAgentMdBlock is the shared fingerprint-block algorithm (mirrors
// EYE/_source/sub-function/agents-md.ts applyAgentMdBlock). When current text
// already contains the start marker the block between the markers is replaced
// by block (everything else is preserved byte-for-byte); otherwise block is
// prepended at the very top. block must carry both marker lines. The block
// always ends with one blank line, and the incoming text's leading newlines
// are trimmed at the seam, so inject/replace/inject is byte-idempotent.
func applyAgentMdBlock(current string, block, startMarker, endMarker string) string {
	block = normalizeBlock(block)
	start, end, ok := blockLines(current, startMarker, endMarker)
	if ok {
		return current[:start] + block + strings.TrimLeft(current[end:], "\n")
	}
	return block + strings.TrimLeft(current, "\n")
}

// stripAgentMdBlock removes the fingerprint block (markers inclusive) from
// text, returning it unchanged when no block is present.
func stripAgentMdBlock(text, startMarker, endMarker string) string {
	start, end, ok := blockLines(text, startMarker, endMarker)
	if !ok {
		return text
	}
	return text[:start] + text[end:]
}

// normalizeBlock ensures block ends with one blank line (two newlines): the
// seam with following content is then always a single blank line.
func normalizeBlock(block string) string {
	return strings.TrimRight(block, "\n") + "\n\n"
}

// blockReplaceFile puts the block from srcAbs (a full fingerprint block) into
// the file at path: replace the existing marked block or prepend at the top.
// A missing target file is created. The source is size-capped.
func blockReplaceFile(path, srcAbs, startMarker, endMarker string) error {
	if startMarker == "" || endMarker == "" {
		return fmt.Errorf("blockReplace requires start/end markers")
	}
	block, err := readManifestFileCapped(srcAbs)
	if err != nil {
		return fmt.Errorf("read block source %s: %w", srcAbs, err)
	}
	if len(block) > maxAgentMdBlockBytes {
		return fmt.Errorf("block source %s too large (%d bytes > %d cap)", srcAbs, len(block), maxAgentMdBlockBytes)
	}
	data, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(data) > maxManifestFileBytes {
			return fmt.Errorf("target %s too large (%d bytes > %d cap)", path, len(data), maxManifestFileBytes)
		}
		return os.WriteFile(path, []byte(applyAgentMdBlock(string(data), string(block), startMarker, endMarker)), 0o644)
	case os.IsNotExist(err):
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		return os.WriteFile(path, []byte(normalizeBlock(string(block))), 0o644)
	default:
		return err
	}
}

// writeAgentMdBlock is the fetchAgentMd counterpart to blockReplaceFile: the
// block body comes from a live fetcher (Center config) instead of a payload
// file, so we wrap it with the fingerprint markers here. The seam semantics
// (inject when absent, replace when present, trailing blank line) come from
// the shared applyAgentMdBlock algorithm — same as the local-file path.
func writeAgentMdBlock(path, body, startMarker, endMarker string) error {
	if startMarker == "" || endMarker == "" {
		return fmt.Errorf("fetchAgentMd requires start/end markers")
	}
	if len(body) > maxAgentMdBlockBytes {
		return fmt.Errorf("fetchAgentMd body too large (%d bytes > %d cap)", len(body), maxAgentMdBlockBytes)
	}
	block := startMarker + " -->\n\n" + body + "\n\n" + endMarker + " -->\n"
	data, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(data) > maxManifestFileBytes {
			return fmt.Errorf("target %s too large (%d bytes > %d cap)", path, len(data), maxManifestFileBytes)
		}
		return os.WriteFile(path, []byte(applyAgentMdBlock(string(data), block, startMarker, endMarker)), 0o644)
	case os.IsNotExist(err):
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		return os.WriteFile(path, []byte(normalizeBlock(block)), 0o644)
	default:
		return err
	}
}

// blockRemoveFile strips the fingerprint block from the file at path. A
// missing file is not an error (nothing to strip).
func blockRemoveFile(path, startMarker, endMarker string) error {
	if startMarker == "" || endMarker == "" {
		return fmt.Errorf("blockRemove requires start/end markers")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if len(data) > maxManifestFileBytes {
		return fmt.Errorf("target %s too large (%d bytes > %d cap)", path, len(data), maxManifestFileBytes)
	}
	out := stripAgentMdBlock(string(data), startMarker, endMarker)
	if out == string(data) {
		return nil
	}
	return os.WriteFile(path, []byte(normalizeTrailingNL(out)), 0o644)
}

// normalizeTrailingNL trims the file to a single trailing newline after a
// strip: two blank lines left behind by the removed block collapse to one.
func normalizeTrailingNL(s string) string {
	s = strings.TrimRight(s, "\n")
	return s + "\n"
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

// jsonSetDeleteFile removes the dotted key from the JSON file at path. A
// missing file is a no-op (nothing to clean); an existing file that is not
// valid JSON is left untouched and reported as an error, mirroring
// jsonSetFile's refuse-to-rewrite rule.
func jsonSetDeleteFile(path, key string) error {
	if key == "" {
		return fmt.Errorf("jsonSetDelete requires a non-empty key")
	}
	data, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(data) > maxManifestFileBytes {
			return fmt.Errorf("jsonSetDelete target %s too large (%d bytes > %d cap)", path, len(data), maxManifestFileBytes)
		}
		out, err := jsonKeyDelete(data, key)
		if err != nil {
			return fmt.Errorf("jsonSetDelete target %s is not valid JSON: %v (refusing to rewrite it; fix the config file and retry)", path, err)
		}
		if out == nil || bytes.Equal(out, data) {
			return nil // empty document or missing key: nothing to delete
		}
		return os.WriteFile(path, out, 0o644)
	case os.IsNotExist(err):
		return nil
	default:
		return err
	}
}

// jsonKeyDelete removes the dotted key from a JSON document. A missing key is
// a no-op (returns the document unchanged). Returns the re-marshalled
// document or an error when the input is not valid JSON.
func jsonKeyDelete(data []byte, key string) ([]byte, error) {
	var doc map[string]any
	if len(strings.TrimSpace(string(data))) == 0 {
		return nil, nil
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, err
	}
	if doc == nil {
		return nil, nil
	}
	segments := strings.Split(key, ".")
	if len(segments) == 0 || segments[0] == "" {
		return nil, fmt.Errorf("jsonKeyDelete: empty key")
	}
	cur := doc
	for _, seg := range segments[:len(segments)-1] {
		next, ok := cur[seg].(map[string]any)
		if !ok {
			return data, nil // path does not exist: nothing to delete
		}
		cur = next
	}
	last := segments[len(segments)-1]
	if _, ok := cur[last]; !ok {
		return data, nil // key not present: nothing to delete
	}
	delete(cur, last)
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(out, '\n'), nil
}

// appendBlockContent returns the exact block text an append op wrote, so
// uninstall can remove it byte-for-byte. The op's Content with a trailing
// newline matches what appendBlock writes for a new file; existing files get
// "\n"+block. The returned string is the canonical append payload.
func appendBlockContent(op OpExec) (string, bool) {
	if op.Content == "" {
		return "", false
	}
	block := op.Content
	if !strings.HasSuffix(block, "\n") {
		block += "\n"
	}
	return block, true
}

// stripAppendedBlockByContent removes the exact block text (as written by an
// append op) from content, along with the empty/separator line that preceded
// it. A missing block leaves the content unchanged.
func stripAppendedBlockByContent(text, block string) string {
	idx := strings.Index(text, block)
	if idx < 0 {
		return text
	}
	end := idx + len(block)
	start := idx
	// Swallow the "\n"-or-blank separator that lies just before the block
	// when the block does not start at the file top. One newline is the
	// append separator; a blank line (two newlines) is kept intact so
	// surrounding sections keep their spacing.
	if start > 0 && text[start-1] == '\n' {
		if start >= 2 && text[start-2] == '\n' {
			start-- // consume one of the two newlines: keep the blank line
		} else {
			start-- // consume the single separator newline
		}
	}
	return text[:start] + text[end:]
}

// stripAppendedBlock removes the marker line (and its trailing newline)
// from text. It is best-effort: a missing marker leaves the content
// unchanged. Prefer stripAppendedBlockByContent when the appended block text
// is known — it removes the whole block, not just the marker line.
func stripAppendedBlock(text, marker string) string {
	idx := strings.Index(text, marker)
	if idx < 0 {
		return text
	}
	start := idx
	if nl := strings.LastIndexByte(text[:idx], '\n'); nl >= 0 {
		start = nl + 1
	}
	end := start
	if nl := strings.IndexByte(text[start:], '\n'); nl >= 0 {
		end = start + nl + 1
	} else {
		end = len(text)
	}
	return text[:start] + text[end:]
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
