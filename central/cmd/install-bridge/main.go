// Command install-bridge copies the compiled WOGO bridge bundle into
// <opencode-home>/plugins and best-effort restarts any running opencode
// process. It is invoked as `go run ./cmd/install-bridge` (see the
// install-bridge Makefile target) and is also runnable as a standalone
// `wogo-install-bridge` binary if Central is built as a multi-call.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"

	"github.com/woohahahaaa/wogo/central/internal/installer"
)


// envBridgeDir is the env var name the installer reads to locate the
// bridge bundle. --bridge-dir overrides it for one-off invocations.
const envBridgeDir = "WOGO_BRIDGE_DIR"

// exitCode is the process exit code returned on failure. main owns the
// os.Exit call; the installer package never exits the process itself.
const exitCode = 1

// args holds the parsed flag values. Using a struct keeps the parsing
// site small and makes the values explicit at the use site.
type args struct {
	dryRun    bool
	bridgeDir string
	noRestart bool
}

// stderrLogger returns a *log.Logger that writes exclusively to stderr
// so the command stays usable in headless / non-tty contexts.
func stderrLogger() *log.Logger {
	return log.New(os.Stderr, "[wogo install-bridge] ", log.LstdFlags)
}

// run is the testable inner entry point. It performs Detect → Apply →
// RestartOpenCode and returns the exit code. main is a thin wrapper
// that translates the returned error into a process exit code, so
// run's logic stays free of os.Exit calls.
func run(ctx context.Context, argv []string, stdout, stderr io.Writer) int {
	parsed, err := parseFlags(argv)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		fmt.Fprintln(stderr, err)
		return exitCode
	}

	logger := log.New(stderr, "[wogo install-bridge] ", log.LstdFlags)

	in, err := gatherInputs(parsed.bridgeDir)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitCode
	}

	plan, err := installer.Detect(ctx, in)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitCode
	}

	printPlan(stdout, plan)

	if parsed.dryRun {
		fmt.Fprintln(stdout, "Dry run: no files were copied and opencode was not restarted.")
		return 0
	}

	if err := installer.Apply(plan); err != nil {
		fmt.Fprintln(stderr, err)
		return exitCode
	}
	fmt.Fprintf(stdout, "Installed %d file(s) to %s\n", len(plan.Files), plan.PluginsDir)

	if parsed.noRestart {
		fmt.Fprintln(stdout, "Restart skipped (--no-restart).")
		return 0
	}

	runner := installer.DefaultRunner()
	if err := installer.RestartOpenCode(runner, logger); err != nil {
		fmt.Fprintln(stderr, err)
		return exitCode
	}
	fmt.Fprintln(stdout, "OpenCode restart signal handled.")
	return 0
}

// parseFlags parses argv with flag.ContinueOnError so a --help request
// is observable via flag.ErrHelp. --dry-run, --no-restart, and
// --bridge-dir are all optional.
func parseFlags(argv []string) (args, error) {
	fs := flag.NewFlagSet("wogo install-bridge", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)

	var parsed args
	fs.BoolVar(&parsed.dryRun, "dry-run", false,
		"print the install plan and exit without copying or restarting")
	fs.StringVar(&parsed.bridgeDir, "bridge-dir", "",
		"override WOGO_BRIDGE_DIR for this invocation (testing/development)")
	fs.BoolVar(&parsed.noRestart, "no-restart", false,
		"skip the opencode restart step after installation")

	if err := fs.Parse(argv); err != nil {
		return args{}, err
	}
	return parsed, nil
}

// gatherInputs assembles the DetectInput from the current process state,
// applying the --bridge-dir override on top of the inherited environment.
func gatherInputs(bridgeOverride string) (installer.DetectInput, error) {
	exePath, err := os.Executable()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-bridge: locate self: %w", err)
	}
	exeDir, err := filepath.Abs(filepath.Dir(exePath))
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-bridge: resolve exe dir: %w", err)
	}
	wd, err := os.Getwd()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-bridge: get working dir: %w", err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-bridge: get home dir: %w", err)
	}

	env := os.Environ()
	if bridgeOverride != "" {
		env = upsertEnv(env, envBridgeDir, bridgeOverride)
	}

	return installer.DetectInput{
		XDGConfigHome: os.Getenv("XDG_CONFIG_HOME"),
		HomeDir:       home,
		WorkingDir:    wd,
		ExeDir:        exeDir,
		Env:           env,
	}, nil
}

// upsertEnv returns a copy of env with the entry for key set to value,
// preserving all other entries. If key is already present, its existing
// value is replaced; otherwise the entry is appended.
func upsertEnv(env []string, key, value string) []string {
	prefix := key + "="
	for i, entry := range env {
		if hasPrefix(entry, prefix) {
			out := make([]string, len(env))
			copy(out, env)
			out[i] = prefix + value
			return out
		}
	}
	out := make([]string, len(env)+1)
	copy(out, env)
	out[len(env)] = prefix + value
	return out
}

// hasPrefix is a tiny, allocation-free strings.HasPrefix to keep the
// upsertEnv helper dependency-free for the call sites we control.
func hasPrefix(s, prefix string) bool {
	return len(s) >= len(prefix) && s[:len(prefix)] == prefix
}

// printPlan writes a human-readable view of plan to w. The format is
// stable enough to be machine-greppable while still being readable
// in a terminal.
func printPlan(w io.Writer, plan installer.InstallPlan) {
	fmt.Fprintf(w, "Action:    %s\n", plan.Action)
	fmt.Fprintf(w, "OpenCode:  %s\n", plan.OpenCodeDir)
	fmt.Fprintf(w, "Plugins:   %s\n", plan.PluginsDir)
	fmt.Fprintln(w, "Files:")
	if len(plan.Files) == 0 {
		fmt.Fprintln(w, "  (none)")
		return
	}
	for _, f := range plan.Files {
		fmt.Fprintf(w, "  - %s  ->  %s\n", f.Path, filepath.Join(plan.PluginsDir, f.Base))
	}
}

func main() {
	code := run(context.Background(), os.Args[1:], os.Stdout, os.Stderr)
	if code != 0 {
		os.Exit(code)
	}
}
