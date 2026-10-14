// Package config — auto-prompt storage.
//
// The prompts Center injects (ReminderText, ProgressReportText,
// MergedReminderText, AgentMdText, ToolGuideText) ship as Markdown files under
// auto-prompt/ and are compiled into the binary via go:embed. The embedded
// copies ARE the defaults.
//
// ~/.openboss/auto-prompt/*.md exists only as an optional user override: a
// file that is present and non-empty wins over the embedded default, so hand
// edits show up on the next restart without a rebuild. Center never seeds the
// files — an install without overrides reads the embedded defaults directly,
// which is what lets unmodified installs follow new defaults across upgrades
// (and "restore defaults" simply deletes the override).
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

//go:embed auto-prompt/merged.md
var embeddedMerged string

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
	"MergedReminderText": "merged.md",
	"AgentMdText":        "agentmd.md",
	"ToolGuideText":      "toolguide.md",
}

var embeddedByField = map[string]string{
	"ReminderText":       embeddedReminder,
	"ProgressReportText": embeddedProgress,
	"MergedReminderText": embeddedMerged,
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

// EnsureAutoPromptOnDisk makes sure the auto-prompt directory exists and
// drops redundant on-disk overrides: a file whose body still equals the
// embedded default (or is empty) is not a user customization, so it is
// removed and the embedded copy takes over again — that is what lets
// unmodified installs follow new defaults after an upgrade. Files whose body
// differs from the embedded default are user edits and are never touched.
// Files are never created here. Returns the directory path so callers can
// log it.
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
		raw, err := os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("auto-prompt: read %q: %w", path, err)
		}
		if len(raw) > 0 && string(raw) != body {
			continue // user edit — keep it
		}
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("auto-prompt: remove redundant %q: %w", path, err)
		}
	}
	return dir, nil
}

// RemoveAutoPrompt deletes the on-disk override for one prompt body (Config
// field name), so the embedded default applies again. A missing file is not
// an error — the caller asked for the default, and there is nothing to undo.
func RemoveAutoPrompt(stateDir, field string) error {
	name, ok := autoPromptName[field]
	if !ok {
		return fmt.Errorf("auto-prompt: unknown field %q", field)
	}
	err := os.Remove(filepath.Join(autoPromptDir(stateDir), name))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("auto-prompt: remove %q: %w", name, err)
	}
	return nil
}

// EmbeddedReminderText returns the reminder body as compiled into the
// binary, ignoring any on-disk overrides. Use it as a last-resort fallback
// when the caller has no config-loaded template handy.
func EmbeddedReminderText() string { return embeddedReminder }

// EmbeddedProgressReportText returns the progress-report body as compiled
// into the binary, ignoring any on-disk overrides.
func EmbeddedProgressReportText() string { return embeddedProgress }

// EmbeddedMergedReminderText returns the merged quiet+progress body as
// compiled into the binary, ignoring any on-disk overrides.
func EmbeddedMergedReminderText() string { return embeddedMerged }

// EmbeddedAgentMdText returns the agent-md body as compiled into the
// binary, ignoring any on-disk overrides. The installer uses this as a
// fallback when no user-customised block is available.
func EmbeddedAgentMdText() string { return embeddedAgentmd }

// EmbeddedToolGuideText returns the unified boss-tool description as compiled
// into the binary. The installer deploys it next to each plugin entry
// (tool-guide.md) and it is the default body for the ToolGuideText setting.
func EmbeddedToolGuideText() string { return embeddedToolGuide }

// loadAutoPrompt returns the prompt bodies for stateDir, keyed by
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
