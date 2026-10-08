// Package config loads, validates, and persists the WOGO Center settings
// stored at ~/.openboss/config.json. Missing or zero-valued fields are filled with
// the documented defaults and written back to disk so the file always shows the
// effective configuration. Numeric defaults live as constants in this file;
// the prompt bodies ship as Markdown compiled into the binary (see
// auto_prompt.go) — the embedded copies are the defaults, and the optional
// ~/.openboss/auto-prompt/*.md overrides win only when present.
package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"github.com/woohahahaaa/wogo/center/internal/port"
	"github.com/woohahahaaa/wogo/center/internal/statepath"
)

// Default values applied to any field that is missing or zero.
const (
	// DefaultQuietMin is the fallback idle threshold in minutes. The poller
	// advances its per-second counter and reminds once it reaches this many
	// minutes of inactivity.
	DefaultQuietMin = 5
	// DefaultReminderLimit is the internal per-session reminder cap when no
	// other source provides one (no longer a configurable global).
	DefaultReminderLimit = 10
	// DefaultReminderFailSickCount is the internal threshold for how many
	// consecutive reminder-send failures (spaced 10 seconds apart) put the
	// session into the failed-in-reminding state (a stopped substate: exempt
	// from reminders, evicted after the stop grace period, revived by a new
	// user message). Failed sessions stop the reminder loop and are no
	// longer counted as a live child by their parent (no longer a
	// configurable global).
	DefaultReminderFailSickCount = 3
	// DefaultPollIntervalSec is the internal fallback seconds between two
	// poll cycles when no node-provided interval is available (no longer a
	// configurable global).
	DefaultPollIntervalSec = 30
	// DefaultStopGraceMin is how long any non-working session (stopped,
	// missing, archived) stays on the sheet before eviction, unless new
	// activity revives it.
	DefaultStopGraceMin = 5
	// DefaultSessionEyePairTimeoutSec is how long Center waits for a session's
	// paired eye to respond before considering the pairing expired.
	DefaultSessionEyePairTimeoutSec = 60
	// DefaultEyeDisplayRetentionSec is how long a disconnected eye remains
	// visible in the display.
	DefaultEyeDisplayRetentionSec = 60
	// DefaultAgentMdCheckIntervalMin is the internal cadence for how often
	// Center asks connected eyes to verify their AGENTS.md fingerprint block
	// (set-agentMd monitoring) (no longer a configurable global).
	DefaultAgentMdCheckIntervalMin = 30
	// DefaultPort is the preferred WebSocket listen port.
	DefaultPort = 18799
	// DefaultProgressReportRemindMin is the interval in minutes after which a
	// working main session with no fresh progress report is reminded to
	// report progress via boss_progress.
	DefaultProgressReportRemindMin = 10
)

// BuildPort, when non-empty and valid, overrides DefaultPort. Build tooling
// sets it via -ldflags "-X .../config.BuildPort=NNNNN" so a custom-port build
// ships the requested default without a config file. Empty keeps DefaultPort
// — the source-of-truth default for every normal build.
var BuildPort = ""

// defaultPort resolves the effective compiled-in default: BuildPort when the
// build set a valid one, otherwise the DefaultPort constant.
func defaultPort() int {
	if BuildPort != "" {
		if n, err := strconv.Atoi(BuildPort); err == nil && n >= 1024 && n <= 65535 {
			return n
		}
	}
	return DefaultPort
}

// Config is the on-disk WOGO Center configuration.
type Config struct {
	// QuietDefaultMin is the default idle threshold in minutes for sessions
	// without an override. Stored as minutes so the user input and the value
	// on disk match; the poller compares against a per-second counter.
	QuietDefaultMin int `json:"quietDefaultMin"`
	// StopGraceMin is how long any non-working session (stopped, missing,
	// archived) stays on the sheet before eviction, unless new activity
	// revives it. Stored as minutes to match the user-facing unit.
	StopGraceMin int `json:"stopGraceMin"`
	// Port is the preferred WebSocket listen port; 0 means allocate dynamically.
	Port int `json:"port"`
	// BindHost is the address Center listens on. Empty means "0.0.0.0" (the
	// default: reachable from the LAN and from a user-managed reverse proxy);
	// "127.0.0.1" restricts Center to this machine, and a concrete IP binds
	// just that address.
	BindHost string `json:"bindHost,omitempty"`
	// ScanRoot is the project root used by the topology scanner's automatic
	// mode (a scan request without ?dir=): the cwd walk fails when Center was
	// launched from the GUI (macOS cwd=/, Windows cwd=the exe folder), so a
	// packaged build points this at the repo checkout to keep auto-scanning.
	// Empty keeps the historical cwd behavior.
	ScanRoot string `json:"scanRoot,omitempty"`
	// ReminderText is the reminder body template sent to quiet sessions.
	// Placeholders: %quietSeconds (alias %min, minutes), %reminderedCount
	// (alias %cnt) and %reminderLimit (alias %max).
	ReminderText string `json:"reminderText"`
	// ProgressReportText is the progress-report prompt sent to the main
	// session's eye when the remind interval elapses without a new report.
	// Placeholders: %progressReportRemindMin (alias %min), %progressPercent
	// (alias %last_pct), %progressReportedAt (alias %last_at) and
	// %currentTime (alias %now).
	ProgressReportText string `json:"progressReportText"`
	// ProgressReportRemindMin is the interval in minutes after which a working
	// main session with no fresh progress report is reminded.
	ProgressReportRemindMin int `json:"progressReportRemindMin"`
	// AgentMdText is the body injected into each agent's AGENTS.md between the
	// [openboss]:start / [openboss]:end fingerprints (set-agentMd).
	AgentMdText string `json:"agentMdText"`
	// ToolGuideText is the agent-facing description of the unified boss tool.
	// Center deploys it next to each installed plugin (tool-guide.md) at
	// install time; the plugins read it at startup for their tool description.
	ToolGuideText string `json:"toolGuideText"`
	// SessionEyePairTimeoutSec is the timeout for a session's paired eye.
	SessionEyePairTimeoutSec int `json:"sessionEyePairTimeoutSec"`
	// EyeDisplayRetentionSec is how long a disconnected eye remains visible.
	EyeDisplayRetentionSec int `json:"eyeDisplayRetentionSec"`
	// PairingEnabled is the per-agent pair-mode switch. Pairing is OFF by
	// default: Center routes commands by the session's attributed agent and
	// hides session↔eye pairing details in the UI. Agents that support
	// observation-based pairing (opencode/openclaw/workbuddy) may be enabled
	// here; host that cannot pair (chatgpt) ignore the flag.
	PairingEnabled map[string]bool `json:"pairingEnabled,omitempty"`
}

// Overrides is the user-customized subset of Config that gets persisted to
// ~/.openboss/config.json. Defaults live in this package's source constants
// (Defaults()); the on-disk file only carries values the user changed. Every
// field is omitempty so SaveTo drops zero values, and load re-fills them from
// Defaults(). Source updates to Defaults() therefore propagate automatically
// the next time Center starts — provided the user has not customized that
// field. To pull a fresh source default for a field the user once edited, use
// the /api/config/reset endpoint (or delete ~/.openboss/config.json).
type Overrides struct {
	QuietDefaultMin          int             `json:"quietDefaultMin,omitempty"`
	StopGraceMin             int             `json:"stopGraceMin,omitempty"`
	Port                     int             `json:"port,omitempty"`
	BindHost                 string          `json:"bindHost,omitempty"`
	ScanRoot                 string          `json:"scanRoot,omitempty"`
	ReminderText             string          `json:"reminderText,omitempty"`
	ProgressReportText       string          `json:"progressReportText,omitempty"`
	ProgressReportRemindMin  int             `json:"progressReportRemindMin,omitempty"`
	AgentMdText              string          `json:"agentMdText,omitempty"`
	ToolGuideText            string          `json:"toolGuideText,omitempty"`
	SessionEyePairTimeoutSec int             `json:"sessionEyePairTimeoutSec,omitempty"`
	EyeDisplayRetentionSec   int             `json:"eyeDisplayRetentionSec,omitempty"`
	PairingEnabled           map[string]bool `json:"pairingEnabled,omitempty"`
}

// Defaults returns a Config populated with every documented default. The
// prompt bodies (ReminderText, ProgressReportText, AgentMdText, ToolGuideText)
// come from the embedded Markdown, overridden by a state-directory
// auto-prompt/ file only when one exists — see auto_prompt.go.
func Defaults() (Config, error) {
	stateDir, err := StateDir()
	if err != nil {
		return Config{}, err
	}
	return DefaultsFrom(stateDir)
}

// DefaultsFrom returns a Config populated with every documented default,
// reading the three prompt bodies from stateDir/auto-prompt/. Exposed for
// tests that need to point at a temp directory.
func DefaultsFrom(stateDir string) (Config, error) {
	bodies := loadAutoPrompt(stateDir)
	return Config{
		QuietDefaultMin:          DefaultQuietMin,
		StopGraceMin:             DefaultStopGraceMin,
		Port:                     defaultPort(),
		ReminderText:             bodies["ReminderText"],
		ProgressReportText:       bodies["ProgressReportText"],
		ProgressReportRemindMin:  DefaultProgressReportRemindMin,
		AgentMdText:              bodies["AgentMdText"],
		ToolGuideText:            bodies["ToolGuideText"],
		SessionEyePairTimeoutSec: DefaultSessionEyePairTimeoutSec,
		EyeDisplayRetentionSec:   DefaultEyeDisplayRetentionSec,
	}, nil
}

// Path returns the absolute path of the config file (~/.openboss/config.json).
func Path() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("config: locate home dir: %w", err)
	}
	return statepath.Path(home, "config.json"), nil
}

// Load reads ~/.openboss/config.json. A missing file is treated as no user
// overrides (Defaults() apply); the file is not auto-created. Source-of-truth
// defaults live in Defaults(), so updates to the package's Default* constants
// reach every user on next start without touching the on-disk file.
func Load() (Config, error) {
	path, err := Path()
	if err != nil {
		return Config{}, err
	}
	return LoadFrom(path)
}

// LoadFrom is Load against an explicit path. Exposed for tests and tooling.
func LoadFrom(path string) (Config, error) {
	raw, err := os.ReadFile(path) // #nosec G304 -- path is derived from the user home dir
	if err != nil {
		if os.IsNotExist(err) {
			d, derr := Defaults()
			if derr != nil {
				return Config{}, derr
			}
			return d, nil
		}
		return Config{}, fmt.Errorf("config: read %q: %w", path, err)
	}

	var o Overrides
	if err := json.Unmarshal(raw, &o); err != nil {
		return Config{}, fmt.Errorf("config: parse %q: %w", path, err)
	}

	cfg, err := applyOverrides(o)
	if err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// applyOverrides merges user overrides on top of Defaults(). Only non-zero
// override fields take effect; everything else falls through to the source
// defaults.
func applyOverrides(o Overrides) (Config, error) {
	d, err := Defaults()
	if err != nil {
		return Config{}, err
	}
	c := d
	if o.QuietDefaultMin != 0 {
		c.QuietDefaultMin = o.QuietDefaultMin
	}
	if o.StopGraceMin != 0 {
		c.StopGraceMin = o.StopGraceMin
	}
	if o.Port != 0 {
		c.Port = o.Port
	}
	if o.BindHost != "" {
		c.BindHost = o.BindHost
	}
	if o.ScanRoot != "" {
		c.ScanRoot = o.ScanRoot
	}
	if o.ReminderText != "" {
		c.ReminderText = o.ReminderText
	}
	if o.ProgressReportText != "" {
		c.ProgressReportText = o.ProgressReportText
	}
	if o.ProgressReportRemindMin != 0 {
		c.ProgressReportRemindMin = o.ProgressReportRemindMin
	}
	if o.AgentMdText != "" {
		c.AgentMdText = o.AgentMdText
	}
	if o.ToolGuideText != "" {
		c.ToolGuideText = o.ToolGuideText
	}
	if o.SessionEyePairTimeoutSec != 0 {
		c.SessionEyePairTimeoutSec = o.SessionEyePairTimeoutSec
	}
	if o.EyeDisplayRetentionSec != 0 {
		c.EyeDisplayRetentionSec = o.EyeDisplayRetentionSec
	}
	if o.PairingEnabled != nil {
		c.PairingEnabled = o.PairingEnabled
	}
	return c, nil
}

// Save writes the user-customized subset of c to ~/.openboss/config.json
// atomically. Fields that equal Defaults() are omitted so the on-disk file
// stays a record of overrides only — source-of-truth defaults live in code.
func Save(c Config) error {
	path, err := Path()
	if err != nil {
		return err
	}
	return SaveTo(path, c)
}

// SaveTo writes the user-customized subset of c to an explicit path using a
// temp file plus rename.
func SaveTo(path string, c Config) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("config: create dir for %q: %w", path, err)
	}
	ov, oerr := overridesOf(c)
	if oerr != nil {
		return oerr
	}
	data, err := json.MarshalIndent(ov, "", "  ")
	if err != nil {
		return fmt.Errorf("config: encode: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".config-*.tmp")
	if err != nil {
		return fmt.Errorf("config: create temp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("config: write temp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("config: close temp: %w", err)
	}
	if err := os.Chmod(tmpName, 0o600); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("config: chmod temp: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("config: rename temp into %q: %w", path, err)
	}
	return nil
}

// overridesOf returns the smallest Overrides struct that reproduces c when
// merged with Defaults(). Fields equal to the source default are left at
// their zero value so json.MarshalIndent drops them via omitempty. The
// schema version is always written so LoadFrom can recognise legacy files.
func overridesOf(c Config) (Overrides, error) {
	d, err := Defaults()
	if err != nil {
		return Overrides{}, err
	}
	o := Overrides{}
	if c.QuietDefaultMin != d.QuietDefaultMin {
		o.QuietDefaultMin = c.QuietDefaultMin
	}
	if c.StopGraceMin != d.StopGraceMin {
		o.StopGraceMin = c.StopGraceMin
	}
	if c.Port != d.Port {
		o.Port = c.Port
	}
	if c.BindHost != d.BindHost {
		o.BindHost = c.BindHost
	}
	if c.ScanRoot != d.ScanRoot {
		o.ScanRoot = c.ScanRoot
	}
	if c.ReminderText != d.ReminderText {
		o.ReminderText = c.ReminderText
	}
	if c.ProgressReportText != d.ProgressReportText {
		o.ProgressReportText = c.ProgressReportText
	}
	if c.ProgressReportRemindMin != d.ProgressReportRemindMin {
		o.ProgressReportRemindMin = c.ProgressReportRemindMin
	}
	if c.AgentMdText != d.AgentMdText {
		o.AgentMdText = c.AgentMdText
	}
	if c.ToolGuideText != d.ToolGuideText {
		o.ToolGuideText = c.ToolGuideText
	}
	if c.SessionEyePairTimeoutSec != d.SessionEyePairTimeoutSec {
		o.SessionEyePairTimeoutSec = c.SessionEyePairTimeoutSec
	}
	if c.EyeDisplayRetentionSec != d.EyeDisplayRetentionSec {
		o.EyeDisplayRetentionSec = c.EyeDisplayRetentionSec
	}
	if len(c.PairingEnabled) > 0 {
		o.PairingEnabled = c.PairingEnabled
	}
	return o, nil
}

// Field describes one editable global-config entry for the settings UI.
type Field struct {
	Key   string // JSON key, e.g. "quietDefaultSec"
	Label string // human-readable label shown in the UI, e.g. "默认静默阈值（秒）"
	Help  string // one-line explanation shown under the label
	Min   int    // inclusive minimum; 0 means no minimum
	Max   int    // inclusive maximum; 0 means no maximum
	Get   func(c Config) int
	Set   func(c *Config, v int)
}

// Fields returns the editable global-config entries in display order.
func Fields() []Field {
	return []Field{
		{
			Key:   "sessionEyePairTimeoutSec",
			Label: "Session 专属 Eye 配对超时（秒）",
			Help:  "Eye 配对超时；超过就视为未接上",
			Min:   1,
			Max:   3600,
			Get:   func(c Config) int { return c.SessionEyePairTimeoutSec },
			Set:   func(c *Config, v int) { c.SessionEyePairTimeoutSec = v },
		},
		{
			Key:   "eyeDisplayRetentionSec",
			Label: "Eye 断开后显示保留时长（秒）",
			Help:  "Eye 掉线后在界面保留多久",
			Min:   1,
			Max:   86400,
			Get:   func(c Config) int { return c.EyeDisplayRetentionSec },
			Set:   func(c *Config, v int) { c.EyeDisplayRetentionSec = v },
		},
		{
			Key:   "port",
			Label: "中央服务端口",
			Help:  "Center Web 服务的端口；占用了就换一个",
			Min:   1024,
			Max:   65535,
			Get:   func(c Config) int { return c.Port },
			Set:   func(c *Config, v int) { c.Port = v },
		},
	}
}

// ResolvePort returns the port Center should listen on. The configured port is
// preferred; if it is zero or already taken, a free port is allocated and the
// new value is persisted back into the config file.
func ResolvePort(cfg Config) (int, error) {
	chosen, err := port.Allocate(cfg.BindHost, cfg.Port)
	if err != nil {
		return 0, err
	}
	if chosen != cfg.Port {
		cfg.Port = chosen
		if err := Save(cfg); err != nil {
			return 0, err
		}
	}
	return chosen, nil
}

// PairingEnabledFor reports whether session↔eye pairing is enabled for an
// agent. Empty config and unknown agents are treated as "off" (default:
// pairing is the optional mode). Hosts that cannot pair at all (chatgpt) are
// handled by the caller via the pairing-supported classification, not here.
func (c Config) PairingEnabledFor(agent string) bool {
	if c.PairingEnabled == nil {
		return false
	}
	return c.PairingEnabled[agent]
}
