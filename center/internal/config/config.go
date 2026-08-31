// Package config loads, validates, and persists the WOGO Center settings
// stored at ~/.openboss/config.json. Missing or zero-valued fields are filled with
// the documented defaults and written back to disk so the file always shows the
// effective configuration.
package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/woohahahaaa/wogo/center/internal/port"
	"github.com/woohahahaaa/wogo/center/internal/statepath"
)

// Default values applied to any field that is missing or zero.
const (
	// DefaultQuietMin is the fallback idle threshold in minutes. The poller
	// advances its per-second counter and reminds once it reaches this many
	// minutes of inactivity.
	DefaultQuietMin = 5
	// DefaultReminderLimit is the per-session reminder cap.
	DefaultReminderLimit = 10
	// DefaultReminderFailSickCount is how many consecutive reminder-send
	// failures (spaced 10 seconds apart) put the session into the
	// failed-in-reminding state (a stopped substate: exempt from reminders,
	// evicted after the stop grace period, revived by a new user message).
	// Failed sessions stop the reminder loop and are no longer counted as a
	// live child by their parent.
	DefaultReminderFailSickCount = 3
	// DefaultPollIntervalSec is the seconds between two poll cycles. Kept in
	// seconds because the value is small and ticks too fast to be useful in
	// minutes.
	DefaultPollIntervalSec = 30
	// DefaultPollConcurrency is how many session queries one poll batch fires
	// at once. With the batch-pacing model it is a batch size, not a hard cap
	// on in-flight requests.
	DefaultPollConcurrency = 40
	// DefaultPollBatchIntervalMs is the wall-clock stop between two poll
	// batches once the previous batch reached the concurrency limit. Pacing by
	// clock instead of by completion keeps throughput deterministic even when
	// the agent answers slowly.
	DefaultPollBatchIntervalMs = 500
	// DefaultStopGraceMin is how long any non-running session (stopped,
	// missing, archived) stays on the sheet before eviction, unless new
	// activity revives it.
	DefaultStopGraceMin = 5
	// DefaultSessionEyePairTimeoutSec is how long Center waits for a session's
	// paired eye to respond before considering the pairing expired.
	DefaultSessionEyePairTimeoutSec = 60
	// DefaultEyeDisplayRetentionSec is how long a disconnected eye remains
	// visible in the display.
	DefaultEyeDisplayRetentionSec = 60
	// DefaultAgentMdCheckIntervalMin is how often Center asks connected eyes
	// to verify their AGENTS.md fingerprint block (set-agentMd monitoring).
	DefaultAgentMdCheckIntervalMin = 30
	// DefaultPort is the preferred WebSocket listen port.
	DefaultPort = 18799
	// DefaultReminderText seeds the reminder template into a freshly created
	// config file. It is not a runtime fallback: the prompt is always read from
	// the on-disk config, which carries this value once the file exists.
	DefaultReminderText = `[openboss]

The current task has made no real progress for %min minutes.

First, immediately assess the current state and take the matching action:
- Task is complete: verify the result, then call the boss_stop tool to stop monitoring; it will automatically resume after the user's next instruction.
- Just waiting for user choice, confirmation, or additional info: call the boss_stop tool to stop monitoring; it will automatically resume after the user's next reply.
- Task is stuck or still needs work: do NOT stop — review the live state and keep making progress.

If you cannot call the boss_stop tool, reply with exactly one standalone line: boss_stop (case-insensitive). Do not include any other text.

Inspect the current execution site first. The stall may be caused by the current task, a delegated sub-task, a tool call, or an interrupted upstream request. Diagnose the actual cause and keep moving.

Review existing messages, tool results, todos, error output, and workspace changes. Reuse valid prior work; only redo work after confirming it cannot be recovered.

This is reminder %cnt/%max. Sessions aborted in this round: %abort.`
	// DefaultProgressReportRemindMin is the interval in minutes after which a
	// running main session with no fresh progress report is reminded to
	// report progress via boss_progress.
	DefaultProgressReportRemindMin = 10
	// DefaultProgressReportText seeds the progress-report prompt into a freshly
	// created config file. Rendered with ReminderText placeholders (%min is the
	// remind interval in minutes) and sent to the main session's eye whenever
	// the remind interval elapses without a new boss_progress report.
	DefaultProgressReportText = `[openboss]

This is a progress-report check-in. It is NOT a task interruption: keep
working on your main task and simply report your progress as a side note.

You have not reported progress for %min minutes.

Last report: %last_pct% at %last_at. It is now %now.

After reporting, immediately resume your actual work in the very next turn
— never stop, summarize, or wait just because you sent a progress update.

Report your current status now with the boss_progress tool:
- progressPercent: your honest estimate of task completion (0-100).
- remainingSeconds: your estimate of remaining time in seconds.
- Report 100% / remaining 0 when the task is fully done.
- Keep estimates conservative; never inflate progress.
- Quick/simple projects: if no progress tracking is needed, call
  boss_progress with noProgress: true instead — nothing is displayed and
  you will simply be asked again in %min minutes whether an update is
  needed (answer noProgress: true again to keep it skipped).

Only the main session reports progress — subagents do not report.

This is a periodic check-in; it repeats every %min minutes until you report.`
	// DefaultAgentMdText seeds the injected AGENTS.md fingerprint block
	// (set-agentMd). It is written to each agent's AGENTS.md by the installer
	// (manifest fetchAgentMd op) and by the set.agent_md capability, so every
	// new session of a managed agent knows what OpenBoss is from the start.
	// Single source of truth: the plugin package's bundled md file is just a
	// thin wrapper; changing this constant changes every install.
	DefaultAgentMdText = `[openboss] OpenBoss is supervising this session

This session is supervised by OpenBoss Center. You collaborate with it via these tools:
- boss_stop: stop the current quiet-watch window. Call it when the task is done or you are waiting on the user; the next user activity resumes supervision.
- boss_progress: report real task progress (completion percent + remaining seconds). Call it periodically for multi-step work.
- boss: view or adjust the quiet-watch threshold.

OpenBoss will send a reminder when the session goes idle for too long; follow the reminder text's contract when one arrives.
This block is auto-maintained by OpenBoss. It sits between the [openboss]:start / [openboss]:end fingerprints — do not edit by hand.`
)

// Config is the on-disk WOGO Center configuration.
type Config struct {
	// QuietDefaultMin is the default idle threshold in minutes for sessions
	// without an override. Stored as minutes so the user input and the value
	// on disk match; the poller compares against a per-second counter.
	QuietDefaultMin int `json:"quietDefaultMin"`
	// ReminderLimit is the maximum reminders per session before abort.
	ReminderLimit int `json:"reminderLimit"`
	// ReminderFailSickCount is how many consecutive reminder-send failures
	// (spaced 10 seconds apart) put the session into the failed-in-reminding
	// state. 0 uses the default.
	ReminderFailSickCount int `json:"reminderFailSickCount"`
	// PollIntervalSec is the wall-clock seconds between poll cycles.
	PollIntervalSec int `json:"pollIntervalSec"`
	// StopGraceMin is how long any non-running session (stopped, missing,
	// archived) stays on the sheet before eviction, unless new activity
	// revives it. Stored as minutes to match the user-facing unit.
	StopGraceMin int `json:"stopGraceMin"`
	// Port is the preferred WebSocket listen port; 0 means allocate dynamically.
	Port int `json:"port"`
	// ReminderText is the reminder body template sent to quiet sessions.
	// %d placeholders are minutes, current count and limit respectively.
	ReminderText string `json:"reminderText"`
	// ProgressReportText is the progress-report prompt sent to the main
	// session's eye when the remind interval elapses without a new report.
	ProgressReportText string `json:"progressReportText"`
	// ProgressReportRemindMin is the interval in minutes after which a running
	// main session with no fresh progress report is reminded.
	ProgressReportRemindMin int `json:"progressReportRemindMin"`
	// AgentMdText is the body injected into each agent's AGENTS.md between the
	// [openboss]:start / [openboss]:end fingerprints (set-agentMd).
	AgentMdText string `json:"agentMdText"`
	// AgentMdCheckIntervalMin is how often Center asks connected eyes to
	// verify their AGENTS.md fingerprint block.
	AgentMdCheckIntervalMin int `json:"agentMdCheckIntervalMin"`
	// PollConcurrency is how many session queries one poll batch fires at
	// once. With the batch-pacing model it is a batch size, not a hard cap on
	// in-flight requests.
	PollConcurrency int `json:"pollConcurrency"`
	// PollBatchIntervalMs is the wall-clock stop between two poll batches
	// once the previous batch reached the concurrency limit.
	PollBatchIntervalMs int `json:"pollBatchIntervalMs"`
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
	ReminderLimit            int             `json:"reminderLimit,omitempty"`
	ReminderFailSickCount    int             `json:"reminderFailSickCount,omitempty"`
	PollIntervalSec          int             `json:"pollIntervalSec,omitempty"`
	StopGraceMin             int             `json:"stopGraceMin,omitempty"`
	Port                     int             `json:"port,omitempty"`
	ReminderText             string          `json:"reminderText,omitempty"`
	ProgressReportText       string          `json:"progressReportText,omitempty"`
	ProgressReportRemindMin  int             `json:"progressReportRemindMin,omitempty"`
	AgentMdText              string          `json:"agentMdText,omitempty"`
	AgentMdCheckIntervalMin  int             `json:"agentMdCheckIntervalMin,omitempty"`
	PollConcurrency          int             `json:"pollConcurrency,omitempty"`
	PollBatchIntervalMs      int             `json:"pollBatchIntervalMs,omitempty"`
	SessionEyePairTimeoutSec int             `json:"sessionEyePairTimeoutSec,omitempty"`
	EyeDisplayRetentionSec   int             `json:"eyeDisplayRetentionSec,omitempty"`
	PairingEnabled           map[string]bool `json:"pairingEnabled,omitempty"`
}

// Defaults returns a Config populated with every documented default.
func Defaults() Config {
	return Config{
		QuietDefaultMin:          DefaultQuietMin,
		ReminderLimit:            DefaultReminderLimit,
		ReminderFailSickCount:    DefaultReminderFailSickCount,
		PollIntervalSec:          DefaultPollIntervalSec,
		StopGraceMin:             DefaultStopGraceMin,
		Port:                     DefaultPort,
		ReminderText:             DefaultReminderText,
		ProgressReportText:       DefaultProgressReportText,
		ProgressReportRemindMin:  DefaultProgressReportRemindMin,
		AgentMdText:              DefaultAgentMdText,
		AgentMdCheckIntervalMin:  DefaultAgentMdCheckIntervalMin,
		PollConcurrency:          DefaultPollConcurrency,
		PollBatchIntervalMs:      DefaultPollBatchIntervalMs,
		SessionEyePairTimeoutSec: DefaultSessionEyePairTimeoutSec,
		EyeDisplayRetentionSec:   DefaultEyeDisplayRetentionSec,
	}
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
			return Defaults(), nil
		}
		return Config{}, fmt.Errorf("config: read %q: %w", path, err)
	}

	var o Overrides
	if err := json.Unmarshal(raw, &o); err != nil {
		return Config{}, fmt.Errorf("config: parse %q: %w", path, err)
	}

	cfg := applyOverrides(o)
	return cfg, nil
}

// applyOverrides merges user overrides on top of Defaults(). Only non-zero
// override fields take effect; everything else falls through to the source
// defaults.
func applyOverrides(o Overrides) Config {
	d := Defaults()
	c := d
	if o.QuietDefaultMin != 0 {
		c.QuietDefaultMin = o.QuietDefaultMin
	}
	if o.ReminderLimit != 0 {
		c.ReminderLimit = o.ReminderLimit
	}
	if o.ReminderFailSickCount != 0 {
		c.ReminderFailSickCount = o.ReminderFailSickCount
	}
	if o.PollIntervalSec != 0 {
		c.PollIntervalSec = o.PollIntervalSec
	}
	if o.StopGraceMin != 0 {
		c.StopGraceMin = o.StopGraceMin
	}
	if o.Port != 0 {
		c.Port = o.Port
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
	if o.AgentMdCheckIntervalMin != 0 {
		c.AgentMdCheckIntervalMin = o.AgentMdCheckIntervalMin
	}
	if o.PollConcurrency != 0 {
		c.PollConcurrency = o.PollConcurrency
	}
	if o.PollBatchIntervalMs != 0 {
		c.PollBatchIntervalMs = o.PollBatchIntervalMs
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
	return c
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
	data, err := json.MarshalIndent(overridesOf(c), "", "  ")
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
func overridesOf(c Config) Overrides {
	d := Defaults()
	o := Overrides{}
	if c.QuietDefaultMin != d.QuietDefaultMin {
		o.QuietDefaultMin = c.QuietDefaultMin
	}
	if c.ReminderLimit != d.ReminderLimit {
		o.ReminderLimit = c.ReminderLimit
	}
	if c.ReminderFailSickCount != d.ReminderFailSickCount {
		o.ReminderFailSickCount = c.ReminderFailSickCount
	}
	if c.PollIntervalSec != d.PollIntervalSec {
		o.PollIntervalSec = c.PollIntervalSec
	}
	if c.StopGraceMin != d.StopGraceMin {
		o.StopGraceMin = c.StopGraceMin
	}
	if c.Port != d.Port {
		o.Port = c.Port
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
	if c.AgentMdCheckIntervalMin != d.AgentMdCheckIntervalMin {
		o.AgentMdCheckIntervalMin = c.AgentMdCheckIntervalMin
	}
	if c.PollConcurrency != d.PollConcurrency {
		o.PollConcurrency = c.PollConcurrency
	}
	if c.PollBatchIntervalMs != d.PollBatchIntervalMs {
		o.PollBatchIntervalMs = c.PollBatchIntervalMs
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
	return o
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
			Key:   "quietDefaultMin",
			Label: "触发提醒的静默时长（分钟）",
			Help:  "Agent 静默这么久开始催",
			Min:   1,
			Max:   1440,
			Get:   func(c Config) int { return c.QuietDefaultMin },
			Set:   func(c *Config, v int) { c.QuietDefaultMin = v },
		},
		{
			Key:   "reminderLimit",
			Label: "每会话最大提醒次数",
			Help:  "催这么多次还没动静就强制停下",
			Min:   1,
			Max:   100,
			Get:   func(c Config) int { return c.ReminderLimit },
			Set:   func(c *Config, v int) { c.ReminderLimit = v },
		},
		{
			Key:   "reminderFailSickCount",
			Label: "发送失败连续多少次标记病态",
			Help:  "连续发不出去就停止提醒",
			Min:   1,
			Max:   20,
			Get:   func(c Config) int { return c.ReminderFailSickCount },
			Set:   func(c *Config, v int) { c.ReminderFailSickCount = v },
		},
		{
			Key:   "pollIntervalSec",
			Label: "主动轮询 session 状态间隔（秒）",
			Help:  "轮询所有 agent 状态的间隔",
			Min:   1,
			Max:   3600,
			Get:   func(c Config) int { return c.PollIntervalSec },
			Set:   func(c *Config, v int) { c.PollIntervalSec = v },
		},
		{
			Key:   "pollConcurrency",
			Label: "主动轮询 session 状态并发数（每批）",
			Help:  "每批同时轮询几个 agent",
			Min:   1,
			Max:   0,
			Get:   func(c Config) int { return c.PollConcurrency },
			Set:   func(c *Config, v int) { c.PollConcurrency = v },
		},
		{
			Key:   "pollBatchIntervalMs",
			Label: "主动轮询 session 状态批次间隔（毫秒）",
			Help:  "批次之间的间隔，避免瞬时压力",
			Min:   1,
			Max:   0,
			Get:   func(c Config) int { return c.PollBatchIntervalMs },
			Set:   func(c *Config, v int) { c.PollBatchIntervalMs = v },
		},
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
			Key:   "stopGraceMin",
			Label: "非运行会话保留时长（分钟）",
			Help:  "停掉的会话保留多久；期间再有活动会复活",
			Min:   0,
			Max:   1440,
			Get:   func(c Config) int { return c.StopGraceMin },
			Set:   func(c *Config, v int) { c.StopGraceMin = v },
		},
		{
			Key:   "progressReportRemindMin",
			Label: "进度汇报提醒间隔（分钟）",
			Help:  "主任务多久没汇报进度就催",
			Min:   1,
			Max:   1440,
			Get:   func(c Config) int { return c.ProgressReportRemindMin },
			Set:   func(c *Config, v int) { c.ProgressReportRemindMin = v },
		},
		{
			Key:   "agentMdCheckIntervalMin",
			Label: "Agent 认知提示语检查间隔（分钟）",
			Help:  "Agent 认知提示语的检查间隔",
			Min:   1,
			Max:   1440,
			Get:   func(c Config) int { return c.AgentMdCheckIntervalMin },
			Set:   func(c *Config, v int) { c.AgentMdCheckIntervalMin = v },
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
	chosen, err := port.Allocate(cfg.Port)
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
