// Agent-software version probing for the install-time version hint
// (versions.json intervals marked as "适合本机" in the install catalog; see
// versions.go). The probe is read-only: it never blocks an install.
//
// Probes (DefaultVersionProber):
//
//	opencode  → `opencode --version` (PATH)
//	chatgpt   → bundled ChatGPT.app codex binary or `codex` on PATH, `--version`
//	openclaw  → `openclaw --version` (PATH)
//	claude    → `claude --version` (~/.claude/local/claude, else PATH)
//	workbuddy → /Applications/WorkBuddy.app Contents/Info.plist, falling back
//	           to ~/.workbuddy/settings.json, then ~/.workbuddy presence
//
// Unknown agents report as not found (no error). Everything is injectable
// through DetectInput.VersionProber so the gate is testable without spawning
// real agent binaries.
package installer

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// AgentVersion is the result of probing one agent's installed software.
type AgentVersion struct {
	// Found reports whether the agent software was detected at all.
	Found bool
	// Version is the parsed numeric dotted version ("" when undeterminable).
	Version string
	// Raw is the raw probe output / read value, for diagnostics only.
	Raw string
}

// versionProbeOutputRe extracts the first purely numeric dotted version from
// probe output ("opencode v2.0.18", "codex-cli 0.153.1", "OpenClaw 2026.8.2
// (0965053)").
var versionProbeOutputRe = regexp.MustCompile(`[0-9]+(?:\.[0-9]+)*`)

// parseProbeOutput returns the first numeric dotted version in raw, or "".
func parseProbeOutput(raw string) string {
	m := versionProbeOutputRe.FindString(raw)
	if m == "" {
		return ""
	}
	if segs, ok := parseVersionSegments(m); !ok || len(segs) == 0 {
		return ""
	}
	return m
}

// probeTimeout guards every --version probe so a hung agent binary never
// blocks an install indefinitely.
var probeTimeout = 10 * time.Second

// DefaultVersionProber returns the production agent-version prober (see the
// package comment for the per-agent probes).
func DefaultVersionProber() VersionProber {
	return func(agent string) (AgentVersion, error) {
		switch agent {
		case "opencode", "opencode-v1", "opencode-v2":
			// One OpenCode probe serves the current package name and the two
			// legacy agent names older installed plugins still report.
			return probeCommand("opencode", []string{"--version"})
		case "chatgpt":
			bin := codexBin()
			if bin == "" {
				return AgentVersion{}, nil // Codex/ChatGPT not installed
			}
			return probeCommand(bin, []string{"--version"})
		case "openclaw":
			return probeCommand("openclaw", []string{"--version"})
		case "claude":
			bin := claudeBin()
			if bin == "" {
				return AgentVersion{}, nil // Claude Code not installed
			}
			return probeCommand(bin, []string{"--version"})
		case "workbuddy":
			return probeWorkBuddy()
		default:
			return AgentVersion{}, nil
		}
	}
}

// probeCommand resolves name on PATH and runs it with args, parsing the first
// numeric dotted version from its output. A missing binary reports not-found;
// a present binary whose --version fails still counts as found so the gate
// can surface "无法读取版本" instead of "未安装".
func probeCommand(name string, args []string) (AgentVersion, error) {
	bin, err := exec.LookPath(name)
	if err != nil {
		return AgentVersion{}, nil // not on PATH → not installed
	}
	ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, args...).CombinedOutput() // #nosec G204 -- resolved local binary, fixed caller args
	raw := strings.TrimSpace(string(out))
	if err != nil {
		return AgentVersion{Found: true, Raw: raw}, nil
	}
	return AgentVersion{Found: true, Version: parseProbeOutput(raw), Raw: raw}, nil
}

// codexBin resolves the Codex binary used to probe the ChatGPT agent, in the
// same order as the codexhooks client: $OPENBOSS_CODEX_BIN, the bundled
// ChatGPT.app binary, then `codex` on PATH. "" means Codex is not installed.
func codexBin() string {
	if bin := strings.TrimSpace(os.Getenv("OPENBOSS_CODEX_BIN")); bin != "" {
		return bin
	}
	bundled := "/Applications/ChatGPT.app/Contents/Resources/codex"
	if info, err := os.Stat(bundled); err == nil && !info.IsDir() {
		return bundled
	}
	if bin, err := exec.LookPath("codex"); err == nil {
		return bin
	}
	return ""
}

// claudeBin resolves the Claude Code CLI used to probe the claude agent:
// $OPENBOSS_CLAUDE_BIN, the local-install wrapper ~/.claude/local/claude,
// then `claude` on PATH. "" means Claude Code is not installed.
func claudeBin() string {
	if bin := strings.TrimSpace(os.Getenv("OPENBOSS_CLAUDE_BIN")); bin != "" {
		return bin
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		local := filepath.Join(home, ".claude", "local", "claude")
		if info, statErr := os.Stat(local); statErr == nil && !info.IsDir() {
			return local
		}
	}
	if bin, err := exec.LookPath("claude"); err == nil {
		return bin
	}
	return ""
}

// probeWorkBuddy detects the WorkBuddy desktop app and its version. The app
// has no CLI: the version comes from the macOS bundle's Info.plist
// (CFBundleShortVersionString), falling back to a version field in
// ~/.workbuddy/settings.json. A present ~/.workbuddy directory alone counts
// as installed (so the gate says "无法读取版本", not "未安装").
func probeWorkBuddy() (AgentVersion, error) {
	const plist = "/Applications/WorkBuddy.app/Contents/Info.plist"
	if info, err := os.Stat(plist); err == nil && !info.IsDir() {
		if ver := readPlistShortVersion(plist); ver != "" {
			return AgentVersion{Found: true, Version: parseProbeOutput(ver), Raw: ver}, nil
		}
	}
	home, _ := os.UserHomeDir()
	if home != "" {
		settings := filepath.Join(home, ".workbuddy", "settings.json")
		if data, err := os.ReadFile(settings); err == nil {
			var doc struct {
				Version string `json:"version"`
			}
			if json.Unmarshal(data, &doc) == nil && doc.Version != "" {
				return AgentVersion{Found: true, Version: parseProbeOutput(doc.Version), Raw: doc.Version}, nil
			}
		}
		if fi, statErr := os.Stat(filepath.Join(home, ".workbuddy")); statErr == nil && fi.IsDir() {
			return AgentVersion{Found: true, Raw: "~/.workbuddy present, version unknown"}, nil
		}
	}
	return AgentVersion{}, nil
}

// readPlistShortVersion reads CFBundleShortVersionString from a macOS bundle
// Info.plist via /usr/libexec/PlistBuddy (macOS only; "" on any failure).
func readPlistShortVersion(plist string) string {
	out, err := exec.Command("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", plist).CombinedOutput() // #nosec G204 -- fixed plist path
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
