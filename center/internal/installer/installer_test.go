// Package installer provides the WOGO install-eye command's pure logic:
// locating the OpenCode home directory, resolving the openboss-EYE source
// bundle, copying it into <opencode-home>/plugins, and best-effort restarting the
// OpenCode process. All filesystem and process operations are injectable
// through value-typed seams so the package can be tested without touching
// the host.
package installer

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// fakeRunner records every call so tests can assert on the call sequence
// and supply canned results. It implements the Runner contract by
// populating the function fields on the returned Runner struct.
type fakeRunner struct {
	findName string
	findPIDs []int
	findErr  error

	findPatternCalls []string
	findPatternPIDs  []int

	termCalls   []int
	termResults map[int]error

	waitCalls   []waitCall
	waitResults map[int]bool

	killCalls   []int
	killResults map[int]error

	spawnCalls []string
	spawnErr   error

	onPathResults map[string]bool
}

type waitCall struct {
	pid     int
	timeout time.Duration
}

func (f *fakeRunner) build() Runner {
	r := Runner{
		FindPIDs: func(name string) ([]int, error) {
			f.findName = name
			return f.findPIDs, f.findErr
		},
		FindPIDsByPattern: func(pattern string) ([]int, error) {
			f.findPatternCalls = append(f.findPatternCalls, pattern)
			return f.findPatternPIDs, f.findErr
		},
		Terminate: func(pid int) error {
			f.termCalls = append(f.termCalls, pid)
			if f.termResults == nil {
				return nil
			}
			return f.termResults[pid]
		},
		WaitTerminated: func(pid int, timeout time.Duration) (bool, error) {
			f.waitCalls = append(f.waitCalls, waitCall{pid: pid, timeout: timeout})
			alive, ok := f.waitResults[pid]
			if !ok {
				return false, nil
			}
			return alive, nil
		},
		Kill: func(pid int) error {
			f.killCalls = append(f.killCalls, pid)
			if f.killResults == nil {
				return nil
			}
			return f.killResults[pid]
		},
		Spawn: func(name string, _ ...string) error {
			f.spawnCalls = append(f.spawnCalls, name)
			return f.spawnErr
		},
		OnPath: func(name string) bool {
			if f.onPathResults == nil {
				return true
			}
			return f.onPathResults[name]
		},
	}
	return r
}

func discardLogger() *log.Logger { return log.New(io.Discard, "", 0) }

// ---------------------------------------------------------------------------
// Detect: OpenCode home directory resolution
// ---------------------------------------------------------------------------

// Given an input with XDG_CONFIG_HOME set and the path existing,
// Detect should return that path as OpenCodeDir and Action "install".
func TestDetect_picksXDGHomeWhenItExists(t *testing.T) {
	root := t.TempDir()
	xdgHome := filepath.Join(root, "xdg")
	mustMkdir(t, filepath.Join(xdgHome, "opencode"))
	exeDir := t.TempDir()
	writeEyeBundleFixture(t, exeDir, "src")

	in := DetectInput{
		XDGConfigHome: xdgHome,
		HomeDir:       filepath.Join(root, "home"),
		WorkingDir:    t.TempDir(),
		ExeDir:        exeDir,
		Env:           nil,
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	if plan.Action != "install" {
		t.Fatalf("Action = %q, want %q", plan.Action, "install")
	}
	if plan.OpenCodeDir != filepath.Join(xdgHome, "opencode") {
		t.Fatalf("OpenCodeDir = %q, want %q", plan.OpenCodeDir, filepath.Join(xdgHome, "opencode"))
	}
	if plan.PluginsDir != filepath.Join(xdgHome, "opencode", "plugins") {
		t.Fatalf("PluginsDir = %q, want %q", plan.PluginsDir, filepath.Join(xdgHome, "opencode", "plugins"))
	}
}

// Given that XDG_CONFIG_HOME points to a non-existent path, Detect
// should fall through to $HOME/.config/opencode when it exists.
func TestDetect_fallsThroughToHomeConfigWhenXDGMissing(t *testing.T) {
	root := t.TempDir()
	homeDir := filepath.Join(root, "home")
	homeConfig := filepath.Join(homeDir, ".config", "opencode")
	mustMkdir(t, homeConfig)
	exeDir := t.TempDir()
	writeEyeBundleFixture(t, exeDir, "src")

	in := DetectInput{
		XDGConfigHome: filepath.Join(root, "xdg-missing"),
		HomeDir:       homeDir,
		WorkingDir:    t.TempDir(),
		ExeDir:        exeDir,
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	if plan.OpenCodeDir != homeConfig {
		t.Fatalf("OpenCodeDir = %q, want %q", plan.OpenCodeDir, homeConfig)
	}
}

// Given that neither XDG nor $HOME/.config/opencode exists but the legacy
// $HOME/.opencode exists, Detect should fall through to the legacy path.
func TestDetect_fallsThroughToLegacyHome(t *testing.T) {
	root := t.TempDir()
	homeDir := filepath.Join(root, "home")
	legacy := filepath.Join(homeDir, ".opencode")
	mustMkdir(t, legacy)
	exeDir := t.TempDir()
	writeEyeBundleFixture(t, exeDir, "src")

	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       homeDir,
		WorkingDir:    t.TempDir(),
		ExeDir:        exeDir,
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	if plan.OpenCodeDir != legacy {
		t.Fatalf("OpenCodeDir = %q, want %q", plan.OpenCodeDir, legacy)
	}
}

// Given that no candidate exists, Detect should return Action "create"
// with the XDG-preferred path resolved for installation.
func TestDetect_returnsCreateWhenNoneExist(t *testing.T) {
	root := t.TempDir()
	homeDir := filepath.Join(root, "home")
	xdgHome := filepath.Join(root, "xdg")
	exeDir := t.TempDir()
	writeEyeBundleFixture(t, exeDir, "src")

	in := DetectInput{
		XDGConfigHome: xdgHome,
		HomeDir:       homeDir,
		WorkingDir:    t.TempDir(),
		ExeDir:        exeDir,
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	if plan.Action != "create" {
		t.Fatalf("Action = %q, want %q", plan.Action, "create")
	}
	wantDir := filepath.Join(xdgHome, "opencode")
	if plan.OpenCodeDir != wantDir {
		t.Fatalf("OpenCodeDir = %q, want %q", plan.OpenCodeDir, wantDir)
	}
	// Action "create" must actually create the directory.
	info, statErr := os.Stat(wantDir)
	if statErr != nil {
		t.Fatalf("OpenCodeDir not created: %v", statErr)
	}
	if !info.IsDir() {
		t.Fatalf("OpenCodeDir is not a directory: %s", info.Mode())
	}
	// And the plugins dir should also exist.
	pluginsInfo, _ := os.Stat(plan.PluginsDir)
	if pluginsInfo == nil || !pluginsInfo.IsDir() {
		t.Fatalf("PluginsDir not created: %q", plan.PluginsDir)
	}
}

// When no XDG and no HOME, Detect should return an error rather than
// silently choosing a wrong location.
func TestDetect_errorsWhenNoAnchorsAvailable(t *testing.T) {
	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       "",
		WorkingDir:    t.TempDir(),
		ExeDir:        t.TempDir(),
	}
	_, err := Detect(context.Background(), in)
	if err == nil {
		t.Fatal("Detect should have errored on missing HOME and XDG_CONFIG_HOME")
	}
}

// ---------------------------------------------------------------------------
// Detect: eye source resolution
// ---------------------------------------------------------------------------

// Given OPENBOSS_EYE_DIR pointing at a valid bundle, Detect must use
// that bundle regardless of the exe/cwd candidates.
func TestDetect_usesOpenBossEyeDirOverride(t *testing.T) {
	eyeDir := t.TempDir()
	mustWrite(t, filepath.Join(eyeDir, "openboss-EYE.js"), "console.log('hi')")
	mustWrite(t, filepath.Join(eyeDir, "openboss-EYE.js.map"), "{}")

	exeDir := t.TempDir()
	writeEyeBundleFixture(t, exeDir, "WRONG")

	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       t.TempDir(),
		WorkingDir:    t.TempDir(),
		ExeDir:        exeDir,
		Env:           []string{"OPENBOSS_EYE_DIR=" + eyeDir},
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	if !slices.ContainsFunc(plan.Files, func(s SourceFile) bool {
		return s.Path == filepath.Join(eyeDir, "openboss-EYE.js")
	}) {
		t.Fatalf("plan.Files missing %s: %+v", filepath.Join(eyeDir, "openboss-EYE.js"), plan.Files)
	}
}

// When OPENBOSS_EYE_DIR is unset, Detect must use the exe-relative path.
func TestDetect_usesExeRelativeEyeDir(t *testing.T) {
	exeDir := t.TempDir()
	eyeDir := writeEyeBundleFixture(t, exeDir, "exe-relative")

	// Put a decoy in cwd to confirm the exe-relative path wins.
	wd := t.TempDir()
	writeEyeBundleFixture(t, wd, "cwd-relative")

	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       t.TempDir(),
		WorkingDir:    wd,
		ExeDir:        exeDir,
		Env:           nil,
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	want := filepath.Join(eyeDir, "openboss-EYE.js")
	if plan.Files[0].Path != want {
		t.Fatalf("Files[0].Path = %q, want %q", plan.Files[0].Path, want)
	}
}

// When neither OPENBOSS_EYE_DIR nor an exe-relative bundle exists,
// Detect must fall back to the cwd-relative path.
func TestDetect_fallsBackToCwdRelativeEyeDir(t *testing.T) {
	exeDir := t.TempDir()
	wd := t.TempDir()
	eyeDir := writeEyeBundleFixture(t, wd, "cwd")

	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       t.TempDir(),
		WorkingDir:    wd,
		ExeDir:        exeDir,
		Env:           nil,
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	want := filepath.Join(eyeDir, "openboss-EYE.js")
	if plan.Files[0].Path != want {
		t.Fatalf("Files[0].Path = %q, want %q", plan.Files[0].Path, want)
	}
}

// When the eye directory contains both openboss-EYE.js and openboss-EYE.js.map,
// Detect must include both source files in the plan.
func TestDetect_includesSourceMapWhenPresent(t *testing.T) {
	eyeDir := t.TempDir()
	mustWrite(t, filepath.Join(eyeDir, "openboss-EYE.js"), "src")
	mustWrite(t, filepath.Join(eyeDir, "openboss-EYE.js.map"), "{}")

	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       t.TempDir(),
		WorkingDir:    t.TempDir(),
		ExeDir:        eyeDir, // eyeDir is the override directory holding the bundle
		Env:           []string{"OPENBOSS_EYE_DIR=" + eyeDir},
	}

	plan, err := Detect(context.Background(), in)
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	if len(plan.Files) != 2 {
		t.Fatalf("Files len = %d, want 2: %+v", len(plan.Files), plan.Files)
	}
	hasJS, hasMap := false, false
	for _, f := range plan.Files {
		switch f.Base {
		case "openboss-EYE.js":
			hasJS = true
		case "openboss-EYE.js.map":
			hasMap = true
		}
	}
	if !hasJS || !hasMap {
		t.Fatalf("expected both openboss-EYE.js and openboss-EYE.js.map, got: %+v", plan.Files)
	}
}

// When the eye source cannot be located anywhere, Detect must
// return an error satisfying errors.Is(err, ErrEyeSourceNotFound).
func TestDetect_errorsWhenEyeSourceMissing(t *testing.T) {
	exeDir := t.TempDir()
	wd := t.TempDir()
	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       t.TempDir(),
		WorkingDir:    wd,
		ExeDir:        exeDir,
		Env:           nil,
	}
	_, err := Detect(context.Background(), in)
	if err == nil {
		t.Fatal("expected error for missing eye source")
	}
	if !errors.Is(err, ErrEyeSourceNotFound) {
		t.Fatalf("err = %v, want errors.Is(ErrEyeSourceNotFound)", err)
	}
}

// When OPENBOSS_EYE_DIR is set but does not contain openboss-EYE.js, Detect
// must NOT silently fall through to the exe/cwd candidates — that
// would mask a real configuration error.
func TestDetect_errorsWhenOpenBossEyeDirSetButInvalid(t *testing.T) {
	override := t.TempDir() // exists but no openboss-EYE.js inside

	in := DetectInput{
		XDGConfigHome: "",
		HomeDir:       t.TempDir(),
		WorkingDir:    t.TempDir(),
		ExeDir:        t.TempDir(),
		Env:           []string{"OPENBOSS_EYE_DIR=" + override},
	}
	_, err := Detect(context.Background(), in)
	if err == nil {
		t.Fatal("expected error when OPENBOSS_EYE_DIR is set but invalid")
	}
	if !errors.Is(err, ErrEyeSourceNotFound) {
		t.Fatalf("err = %v, want errors.Is(ErrEyeSourceNotFound)", err)
	}
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

// Given a plan, Apply must copy each source file to plan.PluginsDir
// using the same basename and mode 0644.
func TestApply_copiesFilesWithMode0644(t *testing.T) {
	root := t.TempDir()
	pluginsDir := filepath.Join(root, "opencode", "plugins")
	src := filepath.Join(root, "src")
	mustMkdir(t, src)

	srcJS := filepath.Join(src, "openboss-EYE.js")
	srcMap := filepath.Join(src, "openboss-EYE.js.map")
	mustWrite(t, srcJS, "JS CONTENT")
	mustWrite(t, srcMap, "MAP CONTENT")

	plan := InstallPlan{
		Action:      "install",
		OpenCodeDir: filepath.Join(root, "opencode"),
		PluginsDir:  pluginsDir,
		Files: []SourceFile{
			{Path: srcJS, Base: "openboss-EYE.js"},
			{Path: srcMap, Base: "openboss-EYE.js.map"},
		},
	}

	if err := Apply(plan); err != nil {
		t.Fatalf("Apply: %v", err)
	}

	destJS := filepath.Join(pluginsDir, "openboss-EYE.js")
	destMap := filepath.Join(pluginsDir, "openboss-EYE.js.map")
	assertFileEquals(t, destJS, "JS CONTENT")
	assertFileEquals(t, destMap, "MAP CONTENT")
	assertFileMode(t, destJS, 0o644)
	assertFileMode(t, destMap, 0o644)
}

// When destination files already exist, Apply must overwrite them
// with the new content (mode 0644).
func TestApply_overwritesExistingFiles(t *testing.T) {
	root := t.TempDir()
	pluginsDir := filepath.Join(root, "plugins")
	mustMkdir(t, pluginsDir)
	mustWrite(t, filepath.Join(pluginsDir, "openboss-EYE.js"), "OLD CONTENT")
	assertFileMode(t, filepath.Join(pluginsDir, "openboss-EYE.js"), 0o644)
	// Make existing file non-0644 to confirm Apply resets the mode.
	_ = os.Chmod(filepath.Join(pluginsDir, "openboss-EYE.js"), 0o600)

	src := filepath.Join(root, "src.js")
	mustWrite(t, src, "NEW CONTENT")

	plan := InstallPlan{
		Action:      "install",
		PluginsDir:  pluginsDir,
		OpenCodeDir: filepath.Dir(pluginsDir),
		Files:       []SourceFile{{Path: src, Base: "openboss-EYE.js"}},
	}

	if err := Apply(plan); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	assertFileEquals(t, filepath.Join(pluginsDir, "openboss-EYE.js"), "NEW CONTENT")
	assertFileMode(t, filepath.Join(pluginsDir, "openboss-EYE.js"), 0o644)
}

// When plan.PluginsDir does not yet exist, Apply must create it
// before copying.
func TestApply_createsMissingPluginsDir(t *testing.T) {
	root := t.TempDir()
	pluginsDir := filepath.Join(root, "deeply", "nested", "plugins")
	src := filepath.Join(root, "src.js")
	mustWrite(t, src, "CONTENT")

	plan := InstallPlan{
		Action:      "install",
		PluginsDir:  pluginsDir,
		OpenCodeDir: filepath.Dir(pluginsDir),
		Files:       []SourceFile{{Path: src, Base: "openboss-EYE.js"}},
	}
	if err := Apply(plan); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginsDir, "openboss-EYE.js")); err != nil {
		t.Fatalf("expected copied file: %v", err)
	}
}

// Apply must surface errors when the source file is missing.
func TestApply_errorsWhenSourceMissing(t *testing.T) {
	plan := InstallPlan{
		Action:      "install",
		PluginsDir:  t.TempDir(),
		OpenCodeDir: t.TempDir(),
		Files:       []SourceFile{{Path: "/this/path/does/not/exist.js", Base: "openboss-EYE.js"}},
	}
	if err := Apply(plan); err == nil {
		t.Fatal("expected Apply to fail when source is missing")
	}
}

// ---------------------------------------------------------------------------
// RestartOpenCode
// ---------------------------------------------------------------------------

// When the runner reports no live opencode process, RestartOpenCode
// must return nil and not invoke Terminate, Kill, or Spawn.
func TestRestartOpenCode_noopWhenNotRunning(t *testing.T) {
	f := &fakeRunner{findPIDs: nil}
	if err := RestartOpenCode(f.build(), discardLogger()); err != nil {
		t.Fatalf("RestartOpenCode: %v", err)
	}
	if f.findName != "opencode" {
		t.Fatalf("FindPIDs called with %q, want %q", f.findName, "opencode")
	}
	if len(f.termCalls) != 0 {
		t.Fatalf("expected no Terminate calls, got %v", f.termCalls)
	}
	if len(f.killCalls) != 0 {
		t.Fatalf("expected no Kill calls, got %v", f.killCalls)
	}
	if len(f.spawnCalls) != 0 {
		t.Fatalf("expected no Spawn calls, got %v", f.spawnCalls)
	}
}

// When opencode is running and the process dies on SIGTERM before
// the grace expires, RestartOpenCode must Terminate, observe the
// wait, NOT Kill, then Spawn.
func TestRestartOpenCode_diesOnSigtermAndSpawns(t *testing.T) {
	f := &fakeRunner{
		findPIDs:      []int{4242},
		waitResults:   map[int]bool{4242: false},
		onPathResults: map[string]bool{"opencode": true},
	}
	if err := RestartOpenCode(f.build(), discardLogger()); err != nil {
		t.Fatalf("RestartOpenCode: %v", err)
	}
	if !slices.Equal(f.termCalls, []int{4242}) {
		t.Fatalf("termCalls = %v, want [4242]", f.termCalls)
	}
	if len(f.waitCalls) != 1 || f.waitCalls[0].pid != 4242 {
		t.Fatalf("waitCalls = %+v, want one call for 4242", f.waitCalls)
	}
	if f.waitCalls[0].timeout != defaultGrace {
		t.Fatalf("grace = %v, want %v", f.waitCalls[0].timeout, defaultGrace)
	}
	if len(f.killCalls) != 0 {
		t.Fatalf("expected no Kill calls, got %v", f.killCalls)
	}
	if !slices.Equal(f.spawnCalls, []string{"opencode"}) {
		t.Fatalf("spawnCalls = %v, want [opencode]", f.spawnCalls)
	}
}

// When opencode ignores SIGTERM and remains alive after the grace
// period, RestartOpenCode must follow up with SIGKILL before spawning.
func TestRestartOpenCode_sigkillAfterGraceExpires(t *testing.T) {
	f := &fakeRunner{
		findPIDs:      []int{7777},
		waitResults:   map[int]bool{7777: true},
		onPathResults: map[string]bool{"opencode": true},
	}
	if err := RestartOpenCode(f.build(), discardLogger()); err != nil {
		t.Fatalf("RestartOpenCode: %v", err)
	}
	if !slices.Equal(f.killCalls, []int{7777}) {
		t.Fatalf("killCalls = %v, want [7777]", f.killCalls)
	}
	if len(f.spawnCalls) != 1 {
		t.Fatalf("expected one spawn call, got %v", f.spawnCalls)
	}
}

// When the binary is not on PATH, RestartOpenCode must NOT spawn,
// must return nil, and the logger must receive a manual-restart hint.
func TestRestartOpenCode_logsManualInstructionWhenNotOnPath(t *testing.T) {
	f := &fakeRunner{
		findPIDs:      []int{111},
		waitResults:   map[int]bool{111: false},
		onPathResults: map[string]bool{"opencode": false},
	}
	buf := &strings.Builder{}
	lg := log.New(buf, "", 0)

	if err := RestartOpenCode(f.build(), lg); err != nil {
		t.Fatalf("RestartOpenCode: %v", err)
	}
	if len(f.spawnCalls) != 0 {
		t.Fatalf("expected no Spawn calls, got %v", f.spawnCalls)
	}
	if !strings.Contains(strings.ToLower(buf.String()), "opencode") {
		t.Fatalf("log output did not mention opencode: %q", buf.String())
	}
	if !strings.Contains(strings.ToLower(buf.String()), "restart") &&
		!strings.Contains(strings.ToLower(buf.String()), "manually") {
		t.Fatalf("log output did not instruct a manual restart: %q", buf.String())
	}
}

// When multiple opencode PIDs are alive, RestartOpenCode must attempt
// to terminate every one and then spawn a single fresh process.
func TestRestartOpenCode_handlesMultiplePIDs(t *testing.T) {
	f := &fakeRunner{
		findPIDs:      []int{101, 202, 303},
		waitResults:   map[int]bool{101: false, 202: false, 303: true},
		onPathResults: map[string]bool{"opencode": true},
	}
	if err := RestartOpenCode(f.build(), discardLogger()); err != nil {
		t.Fatalf("RestartOpenCode: %v", err)
	}
	if !slices.Equal(f.termCalls, []int{101, 202, 303}) {
		t.Fatalf("termCalls = %v, want [101 202 303]", f.termCalls)
	}
	if !slices.Equal(f.killCalls, []int{303}) {
		t.Fatalf("killCalls = %v, want [303]", f.killCalls)
	}
	if len(f.spawnCalls) != 1 {
		t.Fatalf("expected one spawn, got %v", f.spawnCalls)
	}
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

func mustMkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
}

func mustWrite(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// writeEyeBundleFixture lays out a minimal single-version opencode package
// under exeDir/EYE/opencode (manifest.json + plugin bundle) and returns the
// plugin dir holding openboss-EYE.js.
func writeEyeBundleFixture(t *testing.T, exeDir, content string) string {
	t.Helper()
	dir := filepath.Join(exeDir, "EYE", "opencode")
	mustWrite(t, filepath.Join(dir, "plugin", "openboss-EYE.js"), content)
	manifest := map[string]any{
		"agent":      "opencode",
		"version":    "1.0.0",
		"pluginDir":  "plugin",
		"operations": []map[string]any{},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(dir, ManifestFile), string(data))
	return filepath.Join(dir, "plugin")
}

func assertFileEquals(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	if string(got) != want {
		t.Fatalf("%s body = %q, want %q", path, got, want)
	}
}

func assertFileMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("%s mode = %o, want %o", path, got, want)
	}
}

// ---------------------------------------------------------------------------
// jsonSet: JSON merge into config files
// ---------------------------------------------------------------------------

func TestJsonSet_mergesIntoExistingPreservingOtherKeys(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "openclaw.json")
	orig := `{"gateway":{"mode":"local"},"models":{"mode":"replace"}}`
	if err := os.WriteFile(path, []byte(orig), 0o644); err != nil {
		t.Fatal(err)
	}
	entry := json.RawMessage(`{"enabled":true,"hooks":{"allowConversationAccess":true}}`)
	if err := jsonSetFile(path, "plugins.entries.openclaw-EYE", entry); err != nil {
		t.Fatalf("jsonSetFile: %v", err)
	}
	var doc map[string]any
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatalf("result not valid JSON: %v\n%s", err, data)
	}
	if doc["gateway"].(map[string]any)["mode"] != "local" {
		t.Fatalf("unrelated key clobbered: %s", data)
	}
	if doc["models"].(map[string]any)["mode"] != "replace" {
		t.Fatalf("unrelated key clobbered: %s", data)
	}
	entryDoc, ok := doc["plugins"].(map[string]any)["entries"].(map[string]any)["openclaw-EYE"].(map[string]any)
	if !ok {
		t.Fatalf("entry missing: %s", data)
	}
	if entryDoc["enabled"] != true {
		t.Fatalf("enabled not set: %s", data)
	}
	if entryDoc["hooks"].(map[string]any)["allowConversationAccess"] != true {
		t.Fatalf("allowConversationAccess not set: %s", data)
	}
}

func TestJsonSet_createsMissingFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "openclaw.json")
	entry := json.RawMessage(`{"enabled":true}`)
	if err := jsonSetFile(path, "plugins.entries.openclaw-EYE", entry); err != nil {
		t.Fatalf("jsonSetFile: %v", err)
	}
	var doc map[string]any
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatalf("result not valid JSON: %v\n%s", err, data)
	}
	if _, ok := doc["plugins"].(map[string]any)["entries"].(map[string]any)["openclaw-EYE"]; !ok {
		t.Fatalf("entry missing: %s", data)
	}
}

func TestJsonSet_rejectsInvalidJSON(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "openclaw.json")
	if err := os.WriteFile(path, []byte(`{"broken": true,}`), 0o644); err != nil {
		t.Fatal(err)
	}
	entry := json.RawMessage(`{"enabled":true}`)
	if err := jsonSetFile(path, "plugins.entries.openclaw-EYE", entry); err == nil {
		t.Fatal("expected error for invalid JSON target")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != `{"broken": true,}` {
		t.Fatalf("invalid target was rewritten: %s", data)
	}
}

// ---------------------------------------------------------------------------
// RestartOpenClaw: gateway restart through a supervisor
// ---------------------------------------------------------------------------

func TestRestartOpenClaw_noopWhenNotRunning(t *testing.T) {
	f := &fakeRunner{}
	r := f.build()
	if err := RestartOpenClaw(r, discardLogger()); err != nil {
		t.Fatalf("RestartOpenClaw: %v", err)
	}
	if len(f.termCalls) != 0 {
		t.Fatalf("terminated %v for a missing gateway", f.termCalls)
	}
	if len(f.findPatternCalls) == 0 || f.findPatternCalls[0] != openclawGatewayPattern {
		t.Fatalf("pattern calls = %v, want [%s]", f.findPatternCalls, openclawGatewayPattern)
	}
}

func TestRestartOpenClaw_terminatesAndWaitsForRespawn(t *testing.T) {
	f := &fakeRunner{findPIDs: []int{42}}
	old := respawnWait
	respawnWait = 2 * time.Second
	defer func() { respawnWait = old }()
	findCalls := 0
	r := Runner{
		FindPIDs: f.build().FindPIDs,
		FindPIDsByPattern: func(string) ([]int, error) {
			findCalls++
			if findCalls == 1 {
				return []int{42}, nil
			}
			return []int{43}, nil
		},
		Terminate:      func(pid int) error { f.termCalls = append(f.termCalls, pid); return nil },
		WaitTerminated: func(pid int, timeout time.Duration) (bool, error) { return false, nil },
		Kill:           func(pid int) error { return nil },
		Spawn:          func(string, ...string) error { return nil },
		OnPath:         func(string) bool { return true },
	}
	if err := RestartOpenClaw(r, discardLogger()); err != nil {
		t.Fatalf("RestartOpenClaw: %v", err)
	}
	if len(f.termCalls) != 1 || f.termCalls[0] != 42 {
		t.Fatalf("termCalls = %v, want [42]", f.termCalls)
	}
	if findCalls < 2 {
		t.Fatalf("respawn was not polled (findCalls=%d)", findCalls)
	}
}

func TestRestartOpenClaw_manualInstructionWhenNoRespawn(t *testing.T) {
	f := &fakeRunner{findPIDs: []int{42}}
	old := respawnWait
	respawnWait = 50 * time.Millisecond
	defer func() { respawnWait = old }()
	findCalls := 0
	r := Runner{
		FindPIDs: f.build().FindPIDs,
		FindPIDsByPattern: func(string) ([]int, error) {
			findCalls++
			if findCalls == 1 {
				return []int{42}, nil
			}
			return nil, nil
		},
		Terminate:      func(pid int) error { return nil },
		WaitTerminated: func(pid int, timeout time.Duration) (bool, error) { return false, nil },
		Kill:           func(pid int) error { return nil },
		Spawn:          func(string, ...string) error { return nil },
		OnPath:         func(string) bool { return true },
	}
	var buf strings.Builder
	if err := RestartOpenClaw(r, log.New(&buf, "", 0)); err != nil {
		t.Fatalf("RestartOpenClaw: %v", err)
	}
	if !strings.Contains(buf.String(), "manually") {
		t.Fatalf("manual instruction missing: %q", buf.String())
	}
}

func TestAppendBlock_createsMissingFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	block := "\n# >>> marker >>>\nfoo = 1\n"
	if err := appendBlock(path, "# >>> marker >>>", block); err != nil {
		t.Fatalf("appendBlock: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !strings.Contains(string(data), "# >>> marker >>>") {
		t.Fatalf("marker missing in created file: %q", string(data))
	}
}

func TestAppendBlock_idempotentWhenMarkerPresent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	block := "# >>> boss-EYE >>>\n[mcp_servers.boss]\nfoo = 1\n"
	if err := appendBlock(path, "# >>> boss-EYE >>>", block); err != nil {
		t.Fatalf("appendBlock: %v", err)
	}
	if err := appendBlock(path, "# >>> boss-EYE >>>", block); err != nil {
		t.Fatalf("second appendBlock: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := strings.Count(string(data), "[mcp_servers.boss]"); got != 1 {
		t.Fatalf("block appended twice (count=%d): %q", got, string(data))
	}
}

func TestAppendBlock_appendsToExistingPreservingContent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	if err := os.WriteFile(path, []byte("a = 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	block := "# >>> boss-EYE >>>\nfoo = 2\n"
	if err := appendBlock(path, "# >>> boss-EYE >>>", block); err != nil {
		t.Fatalf("appendBlock: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !strings.HasPrefix(string(data), "a = 1\n") {
		t.Fatalf("existing content clobbered: %q", string(data))
	}
	if !strings.Contains(string(data), "foo = 2") {
		t.Fatalf("block missing: %q", string(data))
	}
}
