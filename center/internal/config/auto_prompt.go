// Package config — auto-prompt storage.
//
// The three prompts Center injects into quiet sessions and into each agent's
// AGENTS.md (ReminderText, ProgressReportText, AgentMdText) ship as Markdown
// files under auto-prompt/ and are compiled into the binary via go:embed. On
// startup Center copies them to ~/.openboss/auto-prompt/ so the user can edit
// them in place without rebuilding; Defaults() then reads from disk, falling
// back to the embedded copy if a file is missing or unreadable. The on-disk
// file is the source of truth at runtime — edits there show up on the next
// restart, no recompile needed.
package config

import (
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

//go:embed auto-prompt/reminder.md
var embeddedReminder string

//go:embed auto-prompt/progress.md
var embeddedProgress string

//go:embed auto-prompt/agentmd.md
var embeddedAgentmd string

//go:embed auto-prompt/toolguide.md
var embeddedToolGuide string

// autoPromptName maps the Config field to the on-disk filename. Keeping the
// filename separate from the field name (no naming-coupling) means the disk
// layout can change without touching the Config schema.
var autoPromptName = map[string]string{
	"ReminderText":       "reminder.md",
	"ProgressReportText": "progress.md",
	"AgentMdText":        "agentmd.md",
	"ToolGuideText":      "toolguide.md",
}

var embeddedByField = map[string]string{
	"ReminderText":       embeddedReminder,
	"ProgressReportText": embeddedProgress,
	"AgentMdText":        embeddedAgentmd,
	"ToolGuideText":      embeddedToolGuide,
}

// autoPromptDir returns the path of the on-disk auto-prompt directory under
// the given state directory. The state directory is `~/.openboss/` in
// production (see statepath.DirName) and a temp dir in tests; the auto-prompt
// folder is always a sibling of config.json so a single argument — the state
// directory — drives both reads and writes.
func autoPromptDir(stateDir string) string {
	return filepath.Join(stateDir, "auto-prompt")
}

// StateDir returns the OpenBoss state directory for the current user
// (~/.openboss). Exposed so Defaults() and EnsureAutoPromptOnDisk() can
// resolve the same path without each pulling os.UserHomeDir().
func StateDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("auto-prompt: locate home dir: %w", err)
	}
	return filepath.Join(home, ".openboss"), nil
}

// EnsureAutoPromptOnDisk writes any missing auto-prompt files under stateDir,
// copying the embedded Markdown when the on-disk file is absent. Existing
// files are never overwritten — the user's edits win. Returns the directory
// path used so callers can log it.
func EnsureAutoPromptOnDisk(stateDir string) (string, error) {
	dir := autoPromptDir(stateDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("auto-prompt: create dir %q: %w", dir, err)
	}
	for field, body := range embeddedByField {
		name, ok := autoPromptName[field]
		if !ok {
			return "", fmt.Errorf("auto-prompt: missing filename mapping for %q", field)
		}
		path := filepath.Join(dir, name)
		if _, err := os.Stat(path); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("auto-prompt: stat %q: %w", path, err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			return "", fmt.Errorf("auto-prompt: seed %q: %w", path, err)
		}
	}
	return dir, nil
}

// EmbeddedReminderText returns the reminder body as compiled into the
// binary, ignoring any on-disk overrides. Use it as a last-resort fallback
// when the caller has no config-loaded template handy.
func EmbeddedReminderText() string { return embeddedReminder }

// EmbeddedProgressReportText returns the progress-report body as compiled
// into the binary, ignoring any on-disk overrides.
func EmbeddedProgressReportText() string { return embeddedProgress }

// EmbeddedAgentMdText returns the agent-md body as compiled into the
// binary, ignoring any on-disk overrides. The installer uses this as a
// fallback when no user-customised block is available.
func EmbeddedAgentMdText() string { return embeddedAgentmd }

// EmbeddedToolGuideText returns the unified boss-tool description as compiled
// into the binary. The installer deploys it next to each plugin entry
// (tool-guide.md) and it is the default body for the ToolGuideText setting.
func EmbeddedToolGuideText() string { return embeddedToolGuide }

// loadAutoPrompt returns the three prompt bodies for stateDir, keyed by
// Config field name. Each body is read from the on-disk file if present
// and non-empty; otherwise the embedded copy is used. A missing auto-prompt
// directory is treated like every file being missing.
func loadAutoPrompt(stateDir string) map[string]string {
	out := make(map[string]string, len(autoPromptName))
	for field := range autoPromptName {
		out[field] = embeddedByField[field]
	}
	dir := autoPromptDir(stateDir)
	for field, name := range autoPromptName {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || len(raw) == 0 {
			continue
		}
		out[field] = string(raw)
	}
	return out
}
