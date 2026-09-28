// Command install-eye installs every supported agent's openboss-EYE plugin by
// scanning EYE/<agent>/manifest.json and executing the declared operations.
// It is invoked as `go run ./cmd/install-eye` (see the install-eye
// Makefile target) and is also runnable as a standalone `boss-install-eye`
// binary if Center is built as a multi-call.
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

	"github.com/woohahahaaa/wogo/center/internal/codexhooks"
	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/installer"
)

// envEyeDir is the env var name the installer reads to locate the
// eye source root. --eye-dir overrides it for one-off invocations.
const envEyeDir = "OPENBOSS_EYE_DIR"

// exitCode is the process exit code returned on failure. main owns the
// os.Exit call; the installer package never exits the process itself.
const exitCode = 1

// args holds the parsed flag values. Using a struct keeps the parsing
// site small and makes the values explicit at the use site.
type args struct {
	dryRun                bool
	eyeDir                string
	noRestart             bool
	agent                 string
	authorizeChatGPTHooks bool
}

// stderrLogger returns a *log.Logger that writes exclusively to stderr
// so the command stays usable in headless / non-tty contexts.
func stderrLogger() *log.Logger {
	return log.New(os.Stderr, "[boss install-eye] ", log.LstdFlags)
}

// run is the testable inner entry point. It scans the supported agents,
// builds each install plan, applies it, and best-effort restarts the
// manifest-declared process. --agent restricts the run to one agent.
func run(ctx context.Context, argv []string, stdout, stderr io.Writer) int {
	parsed, err := parseFlags(argv)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		fmt.Fprintln(stderr, err)
		return exitCode
	}

	logger := log.New(stderr, "[boss install-eye] ", log.LstdFlags)

	in, err := gatherInputs(parsed.eyeDir)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitCode
	}

	agents, err := installer.SupportedAgents(in)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitCode
	}
	if parsed.agent != "" {
		matched := false
		for _, a := range agents {
			if a == parsed.agent {
				matched = true
				break
			}
		}
		if !matched {
			fmt.Fprintf(stderr, "agent %q is not supported (no EYE/%s/manifest.json)\n", parsed.agent, parsed.agent)
			return exitCode
		}
		agents = []string{parsed.agent}
	}
	if len(agents) == 0 {
		fmt.Fprintln(stdout, "No supported agents found (no EYE/*/manifest.json).")
		return 0
	}

	allOK := true
	for _, agent := range agents {
		// Version gate: refuse the install when the agent software is missing
		// or its installed version falls outside the manifest's declared
		// agentCompatible range.
		if err := installer.CheckAgentCompatible(in, agent); err != nil {
			fmt.Fprintf(stderr, "%s: %v\n", agent, err)
			allOK = false
			continue
		}
		plan, err := installer.BuildPlan(in, agent)
		if err != nil {
			fmt.Fprintf(stderr, "%s: %v\n", agent, err)
			allOK = false
			continue
		}
		printPlan(stdout, plan)
		if parsed.dryRun {
			continue
		}
		plan.Fetcher = func(_ string) (string, error) {
			cfg, err := config.Load()
			if err != nil {
				return "", err
			}
			if cfg.AgentMdText != "" {
				return cfg.AgentMdText, nil
			}
			return config.EmbeddedAgentMdText(), nil
		}
		// toolGuide ops deploy the current ToolGuideText next to the plugin
		// entry (tool-guide.md) — the plugins read it at startup as their
		// tool description. Same live-config rationale as plan.Fetcher;
		// without it every install-eye run fails at the toolGuide step.
		plan.GuideFetcher = func() (string, error) {
			cfg, err := config.Load()
			if err != nil {
				return "", err
			}
			body := cfg.ToolGuideText
			if body == "" {
				body = config.EmbeddedToolGuideText()
			}
			return body, nil
		}
		if err := installer.ApplyManifest(plan); err != nil {
			fmt.Fprintf(stderr, "%s: install failed: %v\n", agent, err)
			allOK = false
			continue
		}
		// Hosts whose manifest declares RequireCodexHooks (ChatGPT/Codex):
		// plugin files alone do not enable session reporting — the host's
		// hook execution permission lives in its own config and must be
		// re-authorized whenever the payload changes. Re-sync the host
		// cache, inspect the actually-loaded hooks, and either authorize
		// (--authorize-chatgpt-hooks) or report what remains untrusted.
		if plan.Manifest.RequireCodexHooks {
			client, clientErr := codexhooks.New()
			if clientErr != nil {
				fmt.Fprintf(stderr, "%s: Codex cache was not refreshed: %v\n", agent, clientErr)
				allOK = false
				continue
			}
			if err := client.SyncPlugin(ctx); err != nil {
				fmt.Fprintf(stderr, "%s: Codex cache refresh failed: %v\n", agent, err)
				allOK = false
				continue
			}
			inspection, err := client.Inspect(ctx, "")
			if err != nil {
				fmt.Fprintf(stderr, "%s: hook inspection failed: %v\n", agent, err)
				allOK = false
				continue
			}
			printHookInspection(stdout, inspection)
			if parsed.authorizeChatGPTHooks {
				keys := make([]string, 0, len(inspection.Hooks))
				for _, hook := range inspection.Hooks {
					keys = append(keys, hook.Key)
				}
				inspection, err = client.Authorize(ctx, "", keys)
				if err != nil {
					fmt.Fprintf(stderr, "%s: hook authorization failed: %v\n", agent, err)
					allOK = false
					continue
				}
				printHookInspection(stdout, inspection)
			} else if !inspection.AllTrusted {
				fmt.Fprintf(stdout, "%s: plugin is installed but hooks remain untrusted. Review commands in Center UI, or rerun with --authorize-chatgpt-hooks after reviewing this output.\n", agent)
			}
		}
		fmt.Fprintf(stdout, "%s: installed (%d operation(s))\n", agent, len(plan.Ops))
		if parsed.noRestart {
			fmt.Fprintln(stdout, agent+": restart skipped (--no-restart).")
			continue
		}
		if plan.Manifest.Restart != nil && plan.Manifest.Restart.Process != "" {
			runner := installer.DefaultRunner()
			if err := installer.RestartDeclared(runner, logger, plan.Manifest.Restart.Process); err != nil {
				fmt.Fprintf(stderr, "%s: restart signal: %v\n", agent, err)
				allOK = false
			} else {
				fmt.Fprintf(stdout, "%s: %s restart signal handled.\n", agent, plan.Manifest.Restart.Process)
			}
		}
	}

	if parsed.dryRun {
		fmt.Fprintln(stdout, "Dry run: no files were copied and no process was restarted.")
	}
	if !allOK {
		return exitCode
	}
	return 0
}

// parseFlags parses argv with flag.ContinueOnError so a --help request
// is observable via flag.ErrHelp. --dry-run, --no-restart, --eye-dir,
// and --agent are all optional.
func parseFlags(argv []string) (args, error) {
	fs := flag.NewFlagSet("boss install-eye", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)

	var parsed args
	fs.BoolVar(&parsed.dryRun, "dry-run", false,
		"print the install plan and exit without copying or restarting")
	fs.StringVar(&parsed.eyeDir, "eye-dir", "",
		"override OPENBOSS_EYE_DIR for this invocation (testing/development)")
	fs.BoolVar(&parsed.noRestart, "no-restart", false,
		"skip the process restart step after installation")
	fs.StringVar(&parsed.agent, "agent", "",
		"install only this agent (default: all supported agents)")
	fs.BoolVar(&parsed.authorizeChatGPTHooks, "authorize-chatgpt-hooks", false,
		"explicitly trust every currently loaded OpenBoss ChatGPT hook after displaying its command")

	if err := fs.Parse(argv); err != nil {
		return args{}, err
	}
	return parsed, nil
}

func printHookInspection(w io.Writer, inspection codexhooks.Inspection) {
	fmt.Fprintln(w, "chatgpt: Codex hook inspection:")
	for _, hook := range inspection.Hooks {
		fmt.Fprintf(w, "  - %s [%s] %s\n", hook.EventName, hook.TrustStatus, hook.Command)
	}
	for _, event := range inspection.UnloadedEvents {
		fmt.Fprintf(w, "  - %s [not loaded by this Codex version]\n", event)
	}
	for _, warning := range inspection.Warnings {
		fmt.Fprintf(w, "  - warning: %s\n", warning)
	}
}

// gatherInputs assembles the DetectInput from the current process state,
// applying the --eye-dir override on top of the inherited environment.
func gatherInputs(eyeOverride string) (installer.DetectInput, error) {
	exePath, err := os.Executable()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-eye: locate self: %w", err)
	}
	exeDir, err := filepath.Abs(filepath.Dir(exePath))
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-eye: resolve exe dir: %w", err)
	}
	wd, err := os.Getwd()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-eye: get working dir: %w", err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("install-eye: get home dir: %w", err)
	}

	env := os.Environ()
	if eyeOverride != "" {
		env = upsertEnv(env, envEyeDir, eyeOverride)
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
func printPlan(w io.Writer, plan *installer.Plan) {
	fmt.Fprintf(w, "Agent:     %s\n", plan.Agent)
	fmt.Fprintf(w, "Manifest:  %s\n", filepath.Join(plan.ManifestDir, installer.ManifestFile))
	fmt.Fprintln(w, "Operations:")
	for _, op := range plan.Ops {
		switch op.Op {
		case "copy":
			fmt.Fprintf(w, "  - copy    %s  ->  %s\n", op.SrcAbs, op.DstAbs)
		case "copyDir":
			fmt.Fprintf(w, "  - copyDir %s  ->  %s\n", op.SrcAbs, op.DstAbs)
		case "remove":
			fmt.Fprintf(w, "  - remove  %s\n", op.PathAbs)
		case "modify":
			fmt.Fprintf(w, "  - modify  %s  (%q -> %q)\n", op.PathAbs, op.From, op.To)
		case "append":
			fmt.Fprintf(w, "  - append  %s  (marker %q)\n", op.PathAbs, op.Marker)
		}
	}
}

func main() {
	code := run(context.Background(), os.Args[1:], os.Stdout, os.Stderr)
	if code != 0 {
		os.Exit(code)
	}
}
