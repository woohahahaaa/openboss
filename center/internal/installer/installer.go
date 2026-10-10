// Package installer provides the OpenBoss install-eye command's pure logic:
// locating the OpenCode home directory, resolving the openboss-EYE source
// bundle, copying it into <opencode-home>/plugins, and best-effort restarting
// the OpenCode process. All filesystem and process operations are injectable
// through value-typed seams so the package can be tested without touching
// the host environment.
//
// The package is split across two files:
//
//   - installer.go owns the public API (Detect, Apply, RestartOpenCode),
//     the typed data shapes, and the filesystem-only logic.
//   - runner.go owns the process-control Runner abstraction and the
//     default implementation backed by pgrep / proc signals / exec.
package installer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// PlanAction values describe what Detect decided about the OpenCode home.
const (
	// ActionInstall means the OpenCode home already existed and the eye
	// will be installed (or overwritten) in place.
	ActionInstall = "install"
	// ActionCreate means no OpenCode home existed; Detect created one and
	// the eye will be installed into the new location.
	ActionCreate = "create"
)

// defaultEyeFile is the entry-point filename expected inside the eye
// source directory. Unified across the opencode agent as "openboss-EYE.js".
const defaultEyeFile = "openboss-EYE.js"

// defaultEyeMap is the optional source map sibling of defaultEyeFile.
const defaultEyeMap = "openboss-EYE.js.map"

// Sentinel errors exposed for callers that need to branch on cause.
var (
	// ErrEyeSourceNotFound is returned (wrapped) when Detect cannot
	// locate the eye bundle in any of the search paths.
	ErrEyeSourceNotFound = errors.New("installer: eye source not found")
	// ErrNoHomeAnchor is returned when neither XDG_CONFIG_HOME nor HOME
	// is available, so no candidate opencode home can be resolved.
	ErrNoHomeAnchor = errors.New("installer: neither XDG_CONFIG_HOME nor HOME is set")
)

// SourceFile describes one file to be copied from disk into the plugins
// directory during Apply.
type SourceFile struct {
	// Path is the absolute path to read from.
	Path string
	// Base is the destination filename (basename) inside PluginsDir.
	Base string
}

// InstallPlan is the value produced by Detect and consumed by Apply.
// All paths are absolute.
type InstallPlan struct {
	// Action is ActionInstall or ActionCreate.
	Action string
	// OpenCodeDir is the resolved (and possibly newly created) opencode home.
	OpenCodeDir string
	// PluginsDir is <OpenCodeDir>/plugins. Detect ensures it exists.
	PluginsDir string
	// Files is the ordered list of files to copy.
	Files []SourceFile
}

// DetectInput is the set of environment values Detect needs. Callers
// (typically cmd/install-eye) gather these from os.Getenv, os.UserHomeDir,
// os.Getwd, and os.Executable so the pure detection logic stays testable.
type DetectInput struct {
	// XDGConfigHome is the value of $XDG_CONFIG_HOME (may be empty).
	XDGConfigHome string
	// HomeDir is the value of $HOME (may be empty).
	HomeDir string
	// WorkingDir is the current working directory.
	WorkingDir string
	// ExeDir is the directory containing the running binary.
	ExeDir string
	// Env is the raw process environment, scanned for OPENBOSS_EYE_DIR.
	Env []string
	// VersionProber probes an agent's installed software version, used to
	// mark the matching version entry as "适合本机" in the install catalog.
	// Nil means DefaultVersionProber. Injected for tests so the hint can be
	// exercised without spawning real agent binaries.
	VersionProber VersionProber
}

// VersionProber returns the detected agent-software version for an agent.
// Found=false means the software is not installed on this machine at all.
type VersionProber func(agent string) (AgentVersion, error)

// SourceError carries the list of paths Detect tried when it could not
// locate an eye bundle. It satisfies errors.Is(ErrEyeSourceNotFound).
type SourceError struct {
	Tried []string
}

// Error implements error.
func (e *SourceError) Error() string {
	return fmt.Sprintf("installer: eye source not found in any of: %s",
		strings.Join(e.Tried, ", "))
}

// Is reports whether the target is ErrEyeSourceNotFound.
func (e *SourceError) Is(target error) bool {
	return target == ErrEyeSourceNotFound
}

// Detect builds an InstallPlan by resolving the OpenCode home directory and
// locating the eye source bundle. The context is reserved for future
// cancellation hooks; the current implementation does not block on I/O.
//
// When the opencode home does not exist, Detect creates it and the plugins
// subdirectory, and reports Action "create". When it does exist, Detect
// ensures only the plugins subdirectory exists and reports Action "install".
func Detect(ctx context.Context, in DetectInput) (InstallPlan, error) {
	_ = ctx // reserved

	home, preExisted, err := resolveOpenCodeHome(in)
	if err != nil {
		return InstallPlan{}, err
	}

	pluginsDir := filepath.Join(home, "plugins")
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return InstallPlan{}, fmt.Errorf("installer: create plugins dir %q: %w", pluginsDir, err)
	}

	files, err := resolveEyeFiles(in)
	if err != nil {
		return InstallPlan{}, err
	}

	action := ActionInstall
	if !preExisted {
		action = ActionCreate
	}
	return InstallPlan{
		Action:      action,
		OpenCodeDir: home,
		PluginsDir:  pluginsDir,
		Files:       files,
	}, nil
}

// resolveOpenCodeHome returns the first existing opencode home candidate
// (and whether it pre-existed) or, if none exist, the preferred path to
// create. It returns ErrNoHomeAnchor when no anchor (XDG or HOME) is set.
func resolveOpenCodeHome(in DetectInput) (string, bool, error) {
	candidates := openCodeHomeCandidates(in)
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			return c, true, nil
		}
	}
	if len(candidates) == 0 {
		return "", false, ErrNoHomeAnchor
	}
	return candidates[0], false, nil
}

// openCodeHomeCandidates builds the ordered list of opencode home paths
// in priority order: $XDG_CONFIG_HOME/opencode, $HOME/.config/opencode,
// $HOME/.opencode. Empty anchors are skipped.
func openCodeHomeCandidates(in DetectInput) []string {
	var all []string
	if in.XDGConfigHome != "" {
		all = append(all, filepath.Join(in.XDGConfigHome, "opencode"))
	}
	if in.HomeDir != "" {
		all = append(all, filepath.Join(in.HomeDir, ".config", "opencode"))
		all = append(all, filepath.Join(in.HomeDir, ".opencode"))
	}
	return all
}

// resolveEyeFiles locates the eye source bundle. The order is:
//  1. OPENBOSS_EYE_DIR (when set, must be valid; we do not silently fall back).
//  2. The opencode package under the resolved EYE root: the plugin dir of its
//     first active version (versioned layout) or of the single-version
//     package.
func resolveEyeFiles(in DetectInput) ([]SourceFile, error) {
	tried := make([]string, 0, 3)
	if override := envLookup(in.Env, "OPENBOSS_EYE_DIR"); override != "" {
		tried = append(tried, override)
		files, err := collectEyeFiles(override)
		if err != nil {
			return nil, &SourceError{Tried: tried}
		}
		return files, nil
	}

	pluginDir := ""
	if pkg, err := ResolvePackage(in, "opencode"); err == nil {
		if pkg.Versioned {
			entry := pkg.Versions[0]
			pluginDir = filepath.Join(entry.Dir, entry.Manifest.PluginDir)
		} else {
			pluginDir = filepath.Join(pkg.Dir, pkg.Manifest.PluginDir)
		}
	}
	if pluginDir == "" {
		tried = append(tried,
			filepath.Join(in.ExeDir, "EYE", "opencode"),
			filepath.Join(in.WorkingDir, "EYE", "opencode"))
		return nil, &SourceError{Tried: tried}
	}
	tried = append(tried, pluginDir)
	if files, err := collectEyeFiles(pluginDir); err == nil {
		return files, nil
	}

	return nil, &SourceError{Tried: tried}
}

// collectEyeFiles returns the [openboss-EYE.js, openboss-EYE.js.map?] pair for
// the given directory, or an error if the entry-point file is missing.
func collectEyeFiles(dir string) ([]SourceFile, error) {
	entry := filepath.Join(dir, defaultEyeFile)
	if info, err := os.Stat(entry); err != nil || info.IsDir() {
		return nil, fmt.Errorf("no %s in %q", defaultEyeFile, dir)
	}
	files := []SourceFile{{Path: entry, Base: defaultEyeFile}}
	if info, err := os.Stat(filepath.Join(dir, defaultEyeMap)); err == nil && !info.IsDir() {
		files = append(files, SourceFile{Path: filepath.Join(dir, defaultEyeMap), Base: defaultEyeMap})
	}
	return files, nil
}

// Apply copies each file in plan.Files into plan.PluginsDir. Existing
// files are overwritten and the destination mode is set to 0o644. The
// plugins directory is created if it is missing.
func Apply(plan InstallPlan) error {
	if err := os.MkdirAll(plan.PluginsDir, 0o755); err != nil {
		return fmt.Errorf("installer: create plugins dir %q: %w", plan.PluginsDir, err)
	}
	for _, f := range plan.Files {
		dest := filepath.Join(plan.PluginsDir, f.Base)
		if err := copyFile(f.Path, dest, 0o644); err != nil {
			return fmt.Errorf("installer: copy %s -> %s: %w", f.Path, dest, err)
		}
	}
	return nil
}

// copyFile writes the contents of src to dst with the given mode,
// truncating dst if it exists. Source and destination are assumed to
// be regular files. The mode is enforced via os.Chmod because
// O_CREATE only applies the mode on file creation — pre-existing
// destinations would otherwise keep their old mode.
//
// The source's own permission bits are OR-ed in when the source is
// executable: plugin binaries (bin/openboss-EYE.js) are executed
// DIRECTLY by host hook runners, so a redeploy that strips the exec
// bit silently breaks every hook with "permission denied" (exit 126).
func copyFile(src, dst string, mode os.FileMode) error {
	if info, err := os.Stat(src); err == nil && info.Mode().Perm()&0o111 != 0 {
		mode |= info.Mode().Perm() & 0o111
	}
	in, err := os.Open(src) // #nosec G304 -- paths are validated by the caller
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode) // #nosec G304
	if err != nil {
		return err
	}

	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Chmod(dst, mode)
}

// RestartOpenCode is the best-effort, idempotent restart procedure for
// the opencode process. It is a no-op when opencode is not running. When
// opencode is running, every live PID receives SIGTERM, the routine
// waits up to 3 seconds, SIGKILLs anything still alive, and finally
// spawns a fresh opencode — provided the binary is on PATH. If it is
// not on PATH, the logger receives a manual-restart instruction and
// the function returns nil.
//
// The supplied Runner encapsulates all process operations so the logic
// can be exercised end-to-end in tests. The logger must not be nil; pass
// log.New(io.Discard, "", 0) in tests that do not care about output.
func RestartOpenCode(r Runner, logger *log.Logger) error {
	if logger == nil {
		return errors.New("installer: RestartOpenCode requires a non-nil logger")
	}

	pids, err := r.FindPIDs("opencode")
	if err != nil {
		return fmt.Errorf("installer: detect opencode: %w", err)
	}
	if len(pids) == 0 {
		return nil
	}

	for _, pid := range pids {
		if err := r.Terminate(pid); err != nil {
			logger.Printf("installer: send SIGTERM to pid %d: %v", pid, err)
		}
	}

	for _, pid := range pids {
		alive, err := r.WaitTerminated(pid, defaultGrace)
		if err != nil {
			return fmt.Errorf("installer: wait for pid %d: %w", pid, err)
		}
		if alive {
			if err := r.Kill(pid); err != nil {
				logger.Printf("installer: send SIGKILL to pid %d: %v", pid, err)
			}
		}
	}

	if !r.OnPath("opencode") {
		logger.Printf("installer: opencode is not on PATH; please restart it manually")
		return nil
	}
	if err := r.Spawn("opencode"); err != nil {
		return fmt.Errorf("installer: spawn opencode: %w", err)
	}
	return nil
}

// RestartDeclared restarts the process named by a manifest's restart spec.
// Supported names: "opencode" and "openclaw". Unknown names are an error so
// a manifest typo fails loudly instead of silently skipping the restart.
func RestartDeclared(r Runner, logger *log.Logger, process string) error {
	switch process {
	case "opencode":
		return RestartOpenCode(r, logger)
	case "openclaw":
		return RestartOpenClaw(r, logger)
	default:
		return fmt.Errorf("installer: unsupported restart process %q", process)
	}
}

// openclawGatewayPattern matches the OpenClaw gateway process command line:
// both the `node .../openclaw/dist/index.js gateway ...` and the on-PATH
// `openclaw gateway ...` forms.
const openclawGatewayPattern = "openclaw.*gateway"

// respawnWait is how long RestartOpenClaw waits for a supervisor (e.g.
// launchd KeepAlive) to bring the gateway back before giving up.
var respawnWait = 15 * time.Second

// RestartOpenClaw is the best-effort restart procedure for the OpenClaw
// gateway. It is a no-op when no gateway is running. Every live gateway PID
// receives SIGTERM, survivors are SIGKILLed after defaultGrace, and then the
// routine waits up to respawnWait for a supervisor to relaunch the gateway.
// If nothing comes back, the logger receives a manual-restart instruction
// and the function returns nil. The gateway is not spawned directly: its
// launch command (port, env wrapper) lives in the user's launchd agent or
// launcher, and spawning a second gateway would double-run sessions.
func RestartOpenClaw(r Runner, logger *log.Logger) error {
	if logger == nil {
		return errors.New("installer: RestartOpenClaw requires a non-nil logger")
	}

	pids, err := r.FindPIDsByPattern(openclawGatewayPattern)
	if err != nil {
		return fmt.Errorf("installer: detect openclaw gateway: %w", err)
	}
	if len(pids) == 0 {
		return nil
	}

	for _, pid := range pids {
		if err := r.Terminate(pid); err != nil {
			logger.Printf("installer: send SIGTERM to openclaw gateway pid %d: %v", pid, err)
		}
	}
	for _, pid := range pids {
		alive, err := r.WaitTerminated(pid, defaultGrace)
		if err != nil {
			return fmt.Errorf("installer: wait for openclaw gateway pid %d: %w", pid, err)
		}
		if alive {
			if err := r.Kill(pid); err != nil {
				logger.Printf("installer: send SIGKILL to openclaw gateway pid %d: %v", pid, err)
			}
		}
	}

	deadline := time.Now().Add(respawnWait)
	for time.Now().Before(deadline) {
		again, err := r.FindPIDsByPattern(openclawGatewayPattern)
		if err != nil {
			return fmt.Errorf("installer: detect openclaw gateway respawn: %w", err)
		}
		if len(again) > 0 {
			logger.Printf("installer: openclaw gateway restarted (pid %v)", again)
			return nil
		}
		time.Sleep(500 * time.Millisecond)
	}
	logger.Printf("installer: openclaw gateway did not respawn; please start it manually (launchctl kickstart ai.openclaw.gateway or run `openclaw gateway`)")
	return nil
}

// envLookup returns the value of key in a process-style "KEY=VALUE" env
// slice, or "" if the key is not present.
func envLookup(env []string, key string) string {
	prefix := key + "="
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			return entry[len(prefix):]
		}
	}
	return ""
}
