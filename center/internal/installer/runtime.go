// Runtime plugin cache reconciliation.
//
// Some hosts (WorkBuddy) do not run the plugin folder the installer writes
// into their marketplace: they copy it into their own versioned cache and
// load that copy, recording the choice in a JSON install record. An install
// that only updates the marketplace therefore leaves the host running the old
// version forever, and any detection reading the marketplace copy reports
// "up to date". The manifest's runtimeCache block names both halves of that
// contract so the installer can finish the job and detection can read the
// version actually in effect.
package installer

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// runtimeRecordEntry is the shape hosts store per installed plugin. Unknown
// fields are preserved verbatim through the map round-trip: only the keys the
// installer owns are touched.
type runtimeRecordEntry map[string]any

// runtimeCacheInstalledVersion returns the version the host actually loads:
// the version recorded in its install record when readable, otherwise the
// highest version present under the cache root. "" means "cannot tell", which
// callers treat as "fall back to the static version file".
func runtimeCacheInstalledVersion(in DetectInput, home string, spec *RuntimeCacheSpec) string {
	if spec.RecordFile != "" && spec.RecordKey != "" {
		path, err := expandPath(in, spec.RecordFile, home)
		if err == nil {
			if doc, err := readJSONFile(path); err == nil {
				if entries, ok := runtimeRecordEntries(doc, spec.RecordKey); ok {
					for _, entry := range entries {
						v, _ := entry["version"].(string)
						if v == "" {
							continue
						}
						// The record is only trustworthy while the directory it
						// names is still there: a hand-deleted cache would
						// otherwise keep reporting the old version forever.
						if p, _ := entry["installPath"].(string); p == "" || dirExists(p) {
							return v
						}
					}
				}
			}
		}
	}
	if spec.CacheRoot == "" {
		return ""
	}
	root, err := expandPath(in, spec.CacheRoot, home)
	if err != nil {
		return ""
	}
	return highestCachedVersion(root)
}

// highestCachedVersion picks the newest version-named subdirectory under root.
// Directory names only win when they look like a version (digits and dots) so
// stray folders (tmp, .DS_Store, partial installs) are ignored.
func highestCachedVersion(root string) string {
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	best := ""
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !looksLikeVersion(name) {
			continue
		}
		if best == "" || CompareVersions(name, best) > 0 {
			best = name
		}
	}
	return best
}

func looksLikeVersion(v string) bool {
	return versionStrRe.MatchString(v)
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// removeRuntimeCache undoes applyRuntimeCache: the cached version directory is
// removed and the host record entry is dropped, leaving the host with nothing
// to load. A missing directory or record is not an error (uninstall must be
// repeatable).
func removeRuntimeCache(plan *UninstallPlan) error {
	rt := plan.Runtime
	if rt == nil {
		return nil
	}
	version := plan.Manifest.Version
	if version != "" {
		if err := os.RemoveAll(filepath.Join(rt.CacheRoot, version)); err != nil {
			return fmt.Errorf("installer: runtimeCache remove %s: %w", filepath.Join(rt.CacheRoot, version), err)
		}
	}
	if rt.RecordFile == "" || rt.RecordKey == "" {
		return nil
	}
	doc, err := readJSONFile(rt.RecordFile)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if err := deleteRuntimeRecord(doc, rt.RecordKey); err != nil {
		return err
	}
	return writeJSONFile(rt.RecordFile, doc)
}

// deleteRuntimeRecord removes the record key, and its now-empty parent chain,
// so installed_plugins.json does not keep a dangling entry for an uninstalled
// plugin.
func deleteRuntimeRecord(doc map[string]any, recordKey string) error {
	segments := strings.Split(recordKey, ".")
	if len(segments) == 0 {
		return fmt.Errorf("empty record key")
	}
	parents := make([]map[string]any, 0, len(segments))
	cur := doc
	for _, seg := range segments[:len(segments)-1] {
		next, ok := cur[seg].(map[string]any)
		if !ok {
			return nil // nothing recorded
		}
		parents = append(parents, cur)
		cur = next
	}
	delete(cur, segments[len(segments)-1])
	// Prune empty ancestors bottom-up (plugins: {}, which hosts tolerate).
	for i := len(parents) - 1; i >= 0; i-- {
		if len(cur) != 0 {
			break
		}
		parent := parents[i]
		delete(parent, segments[i])
		cur = parent
	}
	return nil
}

// RuntimeCacheApplied reports whether the install already finished for a
// runtime-cache host: the payload sits in <cacheRoot>/<version> and the host
// record points at it. It powers the install wizard's per-step status column.
func RuntimeCacheApplied(plan *Plan) bool {
	rt := plan.Runtime
	if rt == nil {
		return true
	}
	cacheDir := filepath.Join(rt.CacheRoot, plan.Manifest.Version)
	if rt.Source != "" && !treeMatchesArchive(rt.Source, cacheDir) {
		return false
	}
	if rt.RecordFile == "" || rt.RecordKey == "" {
		return true
	}
	doc, err := readJSONFile(rt.RecordFile)
	if err != nil {
		return false
	}
	entries, ok := runtimeRecordEntries(doc, rt.RecordKey)
	if !ok || len(entries) == 0 {
		return false
	}
	version, _ := entries[0]["version"].(string)
	installPath, _ := entries[0]["installPath"].(string)
	return version == plan.Manifest.Version && installPath == cacheDir
}

// applyRuntimeCache finishes an install for hosts with a runtime cache:
// the payload is mirrored into <cacheRoot>/<version> and the host's install
// record is repointed at it. Both steps are idempotent, so reinstalling the
// same version is a no-op apart from the record's timestamp.
func applyRuntimeCache(plan *Plan) error {
	rt := plan.Runtime
	if rt == nil {
		return nil
	}
	version := plan.Manifest.Version
	if version == "" {
		return fmt.Errorf("installer: runtimeCache: manifest version is empty")
	}
	cacheDir := filepath.Join(rt.CacheRoot, version)
	if rt.Source != "" {
		if info, err := os.Stat(rt.Source); err != nil || !info.IsDir() {
			return fmt.Errorf("installer: runtimeCache source %q is not a directory", rt.Source)
		}
		if err := copyTree(rt.Source, cacheDir); err != nil {
			return fmt.Errorf("installer: runtimeCache copy %s -> %s: %w", rt.Source, cacheDir, err)
		}
	}
	if rt.RecordFile == "" || rt.RecordKey == "" {
		return nil
	}
	if err := updateRuntimeRecord(rt.RecordFile, rt.RecordKey, version, cacheDir); err != nil {
		return fmt.Errorf("installer: runtimeCache record %s: %w", rt.RecordFile, err)
	}
	return nil
}

// updateRuntimeRecord points the host's install record at cacheDir/version.
// The entry keeps every field the host wrote before (scope, installedAt,
// anything unknown); only version / installPath / lastUpdated are replaced.
// A missing file, key or entry is created rather than treated as an error:
// fresh hosts have no record yet.
func updateRuntimeRecord(recordFile, recordKey, version, cacheDir string) error {
	doc, err := readJSONFile(recordFile)
	if err != nil {
		if !os.IsNotExist(err) {
			return err
		}
		doc = map[string]any{}
	}
	entries, _ := runtimeRecordEntries(doc, recordKey)
	if len(entries) == 0 || entries[0] == nil {
		entry := runtimeRecordEntry{"scope": "user"}
		entries = []runtimeRecordEntry{entry}
	}
	entry := entries[0]
	entry["version"] = version
	entry["installPath"] = cacheDir
	entry["lastUpdated"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if _, ok := entry["installedAt"]; !ok {
		entry["installedAt"] = entry["lastUpdated"]
	}
	if err := setRuntimeRecordEntries(doc, recordKey, entries); err != nil {
		return err
	}
	return writeJSONFile(recordFile, doc)
}

// runtimeRecordEntries resolves the dotted record key and returns the entry
// list stored there. A node that is an object is treated as a single entry so
// hosts that switched from object to array shape keep working.
func runtimeRecordEntries(doc map[string]any, recordKey string) ([]runtimeRecordEntry, bool) {
	node, ok := jsonPathGet(doc, recordKey)
	if !ok {
		return nil, false
	}
	switch typed := node.(type) {
	case []any:
		entries := make([]runtimeRecordEntry, 0, len(typed))
		for _, item := range typed {
			if obj, ok := item.(map[string]any); ok {
				entries = append(entries, runtimeRecordEntry(obj))
			}
		}
		return entries, true
	case map[string]any:
		return []runtimeRecordEntry{runtimeRecordEntry(typed)}, true
	default:
		return nil, false
	}
}

func setRuntimeRecordEntries(doc map[string]any, recordKey string, entries []runtimeRecordEntry) error {
	segments := strings.Split(recordKey, ".")
	if len(segments) == 0 {
		return fmt.Errorf("empty record key")
	}
	cur := doc
	for _, seg := range segments[:len(segments)-1] {
		next, ok := cur[seg].(map[string]any)
		if !ok {
			next = map[string]any{}
			cur[seg] = next
		}
		cur = next
	}
	list := make([]any, 0, len(entries))
	for _, entry := range entries {
		list = append(list, map[string]any(entry))
	}
	cur[segments[len(segments)-1]] = list
	return nil
}

func jsonPathGet(doc map[string]any, key string) (any, bool) {
	cur := any(doc)
	for _, seg := range strings.Split(key, ".") {
		obj, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		next, ok := obj[seg]
		if !ok {
			return nil, false
		}
		cur = next
	}
	return cur, true
}

func readJSONFile(path string) (map[string]any, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(data)) == "" {
		return map[string]any{}, nil
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, err
	}
	return doc, nil
}

// writeJSONFile replaces path atomically (temp file + rename in the same
// directory) so a crash mid-write cannot leave the host with a truncated
// install record.
func writeJSONFile(path string, doc map[string]any) error {
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".openboss-record-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(out); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return err
	}
	if err := os.Chmod(tmpName, 0o644); err != nil {
		os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		os.Remove(tmpName)
		return err
	}
	return nil
}
