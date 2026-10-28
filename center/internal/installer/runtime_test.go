package installer

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// runtimeFixture builds an EYE package declaring a runtimeCache and a host
// that already has an older version installed. It returns the DetectInput, the
// package dir and the home-relative paths the assertions need.
type runtimeFixture struct {
	in          DetectInput
	pkgDir      string
	marketplace string
	cacheRoot   string
	recordFile  string
}

func newRuntimeFixture(t *testing.T) runtimeFixture {
	t.Helper()
	exe := t.TempDir()
	pkg := filepath.Join(exe, "EYE", "wb")
	if err := os.MkdirAll(filepath.Join(pkg, "plugin", "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "plugin", "bin", "openboss-EYE.js"), []byte(`EYE_VERSION = "0.2.38"`), 0o644); err != nil {
		t.Fatal(err)
	}
	manifest := map[string]any{
		"agent":     "wb",
		"version":   "0.2.38",
		"pluginDir": "plugin",
		"homeCandidates": []string{
			"$HOME/.wb",
		},
		"operations": []map[string]any{{
			"op":  "copyDir",
			"src": ".",
			"dst": "<home>/marketplaces/openboss-local/plugins/openboss-EYE",
		}, {
			"op":    "jsonSet",
			"path":  "$HOME/.wb/settings.json",
			"key":   "enabledPlugins.openboss-EYE@openboss-local",
			"value": true,
		}},
		"runtimeCache": map[string]any{
			"cacheRoot":  "$HOME/.wb/cache/openboss-local/openboss-EYE",
			"source":     "<home>/marketplaces/openboss-local/plugins/openboss-EYE",
			"recordFile": "$HOME/.wb/installed_plugins.json",
			"recordKey":  "plugins.openboss-EYE@openboss-local",
		},
		"detect": map[string]any{
			"installedFiles": []string{"$HOME/.wb/marketplaces/openboss-local/plugins/openboss-EYE/bin/openboss-EYE.js"},
			"versionFiles":   []string{"$HOME/.wb/marketplaces/openboss-local/plugins/openboss-EYE/bin/openboss-EYE.js"},
			"versionRegex":   `EYE_VERSION\s*=\s*"([^"]+)"`,
			"expectedName":   "openboss-EYE",
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, ManifestFile), data, 0o644); err != nil {
		t.Fatal(err)
	}
	in := DetectInput{HomeDir: t.TempDir(), WorkingDir: t.TempDir(), ExeDir: exe}
	home := in.HomeDir
	// Install the older version the way the host would: a marketplace copy
	// already on disk plus a cache entry and record pointing at it.
	oldBundle := filepath.Join(home, ".wb", "marketplaces", "openboss-local", "plugins", "openboss-EYE", "bin", "openboss-EYE.js")
	if err := os.MkdirAll(filepath.Dir(oldBundle), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldBundle, []byte(`EYE_VERSION = "0.2.35"`), 0o644); err != nil {
		t.Fatal(err)
	}
	oldCache := filepath.Join(home, ".wb", "cache", "openboss-local", "openboss-EYE", "0.2.35")
	if err := os.MkdirAll(filepath.Join(oldCache, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldCache, "bin", "openboss-EYE.js"), []byte(`EYE_VERSION = "0.2.35"`), 0o644); err != nil {
		t.Fatal(err)
	}
	record := map[string]any{
		"plugins": map[string]any{
			"openboss-EYE@openboss-local": []any{map[string]any{
				"scope":       "user",
				"installPath": oldCache,
				"version":     "0.2.35",
				"installedAt": "2026-10-10T01:14:32.665Z",
				"lastUpdated": "2026-10-27T06:03:42.520Z",
			}},
			"other-plugin@x": []any{map[string]any{"version": "9.9.9"}},
		},
	}
	recData, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	recordFile := filepath.Join(home, ".wb", "installed_plugins.json")
	if err := os.WriteFile(recordFile, recData, 0o644); err != nil {
		t.Fatal(err)
	}
	return runtimeFixture{
		in:          in,
		pkgDir:      pkg,
		marketplace: filepath.Dir(filepath.Dir(oldBundle)),
		cacheRoot:   filepath.Join(home, ".wb", "cache", "openboss-local", "openboss-EYE"),
		recordFile:  recordFile,
	}
}

// TestRuntimeCacheDetectionReadsEffectiveVersion pins the core bug behind the
// stuck "up to date" state: the marketplace copy already says 0.2.38 while the
// host still loads 0.2.35 from its cache, so detection must report 0.2.35.
func TestRuntimeCacheDetectionReadsEffectiveVersion(t *testing.T) {
	f := newRuntimeFixture(t)
	// Simulate a half-applied upgrade: marketplace payload already updated.
	if err := os.WriteFile(filepath.Join(f.marketplace, "bin", "openboss-EYE.js"), []byte(`EYE_VERSION = "0.2.38"`), 0o644); err != nil {
		t.Fatal(err)
	}
	inst, err := CheckInstalled(f.in, "wb", "")
	if err != nil {
		t.Fatal(err)
	}
	if inst.Version != "0.2.35" {
		t.Fatalf("Version = %q, want 0.2.35 (the version the host loads)", inst.Version)
	}
	if inst.ArchiveVersion != "0.2.38" {
		t.Fatalf("ArchiveVersion = %q, want 0.2.38", inst.ArchiveVersion)
	}
	if inst.ContentMatched {
		t.Fatal("ContentMatched = true, want false while the cache still holds 0.2.35")
	}
}

// TestRuntimeCacheDetectionFallsBackToCacheDirs covers hosts whose install
// record is missing or unreadable: the newest cached version is the best
// available answer.
func TestRuntimeCacheDetectionFallsBackToCacheDirs(t *testing.T) {
	f := newRuntimeFixture(t)
	if err := os.Remove(f.recordFile); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(f.cacheRoot, "0.2.9"), 0o755); err != nil {
		t.Fatal(err)
	}
	inst, err := CheckInstalled(f.in, "wb", "")
	if err != nil {
		t.Fatal(err)
	}
	if inst.Version != "0.2.35" {
		t.Fatalf("Version = %q, want 0.2.35 (numeric order, not lexical)", inst.Version)
	}
}

// TestRuntimeCacheMissingMeansNotInstalled pins the other half of the
// detection contract: a marketplace copy with nothing in the runtime cache is
// not an install, so the wizard must offer to install instead of reporting the
// archive version as up to date.
func TestRuntimeCacheMissingMeansNotInstalled(t *testing.T) {
	f := newRuntimeFixture(t)
	if err := os.Remove(f.recordFile); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(f.cacheRoot); err != nil {
		t.Fatal(err)
	}
	inst, err := CheckInstalled(f.in, "wb", "")
	if err != nil {
		t.Fatal(err)
	}
	if inst.Found {
		t.Fatalf("Found = true with an empty runtime cache (version %q)", inst.Version)
	}
}

// TestRuntimeCacheRecordWithMissingDirFallsBack covers a record pointing at a
// cache directory that no longer exists (hand-deleted or half-removed): the
// recorded version must not be trusted, the surviving cache dirs decide.
func TestRuntimeCacheRecordWithMissingDirFallsBack(t *testing.T) {
	f := newRuntimeFixture(t)
	if err := os.MkdirAll(filepath.Join(f.cacheRoot, "0.2.30", "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(f.cacheRoot, "0.2.35")); err != nil {
		t.Fatal(err)
	}
	inst, err := CheckInstalled(f.in, "wb", "")
	if err != nil {
		t.Fatal(err)
	}
	if inst.Version != "0.2.30" {
		t.Fatalf("Version = %q, want 0.2.30 (record dir is gone)", inst.Version)
	}
}

// TestApplyManifestReconcilesRuntimeCache pins the missing install step: after
// the marketplace ops land, the payload must also reach cache/<version> and the
// host record must point there — otherwise the host keeps running the old copy
// no matter how often it restarts.
func TestApplyManifestReconcilesRuntimeCache(t *testing.T) {
	f := newRuntimeFixture(t)
	plan, err := BuildPlan(f.in, "wb", "")
	if err != nil {
		t.Fatal(err)
	}
	if plan.Runtime == nil {
		t.Fatal("plan.Runtime = nil, want expanded runtimeCache")
	}
	if err := ApplyManifest(plan); err != nil {
		t.Fatal(err)
	}
	cached := filepath.Join(f.cacheRoot, "0.2.38", "bin", "openboss-EYE.js")
	data, err := os.ReadFile(cached)
	if err != nil {
		t.Fatalf("cache payload missing: %v", err)
	}
	if string(data) != `EYE_VERSION = "0.2.38"` {
		t.Fatalf("cached payload = %q", string(data))
	}
	doc, err := readJSONFile(f.recordFile)
	if err != nil {
		t.Fatal(err)
	}
	entries, ok := runtimeRecordEntries(doc, "plugins.openboss-EYE@openboss-local")
	if !ok || len(entries) != 1 {
		t.Fatalf("record entries = %#v, ok=%v", entries, ok)
	}
	if got := entries[0]["version"]; got != "0.2.38" {
		t.Fatalf("record version = %v, want 0.2.38", got)
	}
	if got := entries[0]["installPath"]; got != filepath.Join(f.cacheRoot, "0.2.38") {
		t.Fatalf("record installPath = %v", got)
	}
	if got := entries[0]["scope"]; got != "user" {
		t.Fatalf("record scope = %v, want preserved", got)
	}
	if got := entries[0]["installedAt"]; got != "2026-10-10T01:14:32.665Z" {
		t.Fatalf("record installedAt = %v, want preserved", got)
	}
	// Unrelated plugin records survive the rewrite untouched.
	others, ok := runtimeRecordEntries(doc, "plugins.other-plugin@x")
	if !ok || len(others) != 1 || others[0]["version"] != "9.9.9" {
		t.Fatalf("unrelated record was lost: %#v", doc["plugins"])
	}
}

// TestRuntimeCacheDetectionAfterInstallSeesNewVersion closes the loop: once the
// install finished, detection reports the installed version, so the update
// badge clears instead of sticking forever.
func TestRuntimeCacheDetectionAfterInstallSeesNewVersion(t *testing.T) {
	f := newRuntimeFixture(t)
	plan, err := BuildPlan(f.in, "wb", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := ApplyManifest(plan); err != nil {
		t.Fatal(err)
	}
	inst, err := CheckInstalled(f.in, "wb", "")
	if err != nil {
		t.Fatal(err)
	}
	if inst.Version != "0.2.38" {
		t.Fatalf("Version = %q, want 0.2.38 after reconcile", inst.Version)
	}
	if !inst.ContentMatched {
		t.Fatal("ContentMatched = false after a completed install")
	}
}
