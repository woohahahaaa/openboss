// Package config loads, validates, and persists the WOGO Central settings
// stored at ~/.wogo/config.json. Missing or zero-valued fields are filled with
// the documented defaults and written back to disk so the file always shows the
// effective configuration.
package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/woohahahaaa/wogo/central/internal/port"
)

// Default values applied to any field that is missing or zero.
const (
	// DefaultQuietSec is the fallback idle threshold in seconds.
	DefaultQuietSec = 300
	// DefaultReminderLimit is the per-session reminder cap.
	DefaultReminderLimit = 10
	// DefaultPollIntervalSec is the seconds between two poll cycles.
	DefaultPollIntervalSec = 30
	// DefaultQueryFailureLimit is the consecutive failure count that prunes a node.
	DefaultQueryFailureLimit = 3
	// DefaultPauseGraceSec is how long a paused session stays on the sheet
	// before eviction, unless new activity revives it.
	DefaultPauseGraceSec = 300
	// DefaultPort is the preferred WebSocket listen port.
	DefaultPort = 18799
	// DefaultReminderText seeds the reminder template into a freshly created
	// config file. It is not a runtime fallback: the prompt is always read from
	// the on-disk config, which carries this value once the file exists.
	DefaultReminderText = `[WOGO]

The current task has made no real progress for %d minutes.

First, immediately assess the current state and take the matching action:
- Task is complete: verify the result, then call the wogo_pause tool to pause monitoring; it will automatically resume after the user's next instruction.
- Just waiting for user choice, confirmation, or additional info: call the wogo_pause tool to pause monitoring; it will automatically resume after the user's next reply.
- Task is stuck or still needs work: do NOT pause — review the live state and keep making progress.

If you cannot call the wogo_pause tool, reply with exactly one standalone line: WOGO_PAUSE (case-insensitive). Do not include the marker inside a normal explanation.

Inspect the current execution site first. The stall may be caused by the current task, a delegated sub-task, a tool call, or an interrupted upstream request. Diagnose the actual cause and keep moving.

Review existing messages, tool results, todos, error output, and workspace changes. Reuse valid prior work; only redo work after confirming it cannot be recovered.

This is reminder %d/%d. Sessions aborted in this round: %s.`
)

// Config is the on-disk WOGO Central configuration.
type Config struct {
	// QuietDefaultSec is the default idle threshold for sessions without an override.
	QuietDefaultSec int `json:"quietDefaultSec"`
	// ReminderLimit is the maximum reminders per session before abort.
	ReminderLimit int `json:"reminderLimit"`
	// PollIntervalSec is the wall-clock seconds between poll cycles.
	PollIntervalSec int `json:"pollIntervalSec"`
	// QueryFailureLimit is the consecutive poll failures tolerated before pruning.
	QueryFailureLimit int `json:"queryFailureLimit"`
	// PauseGraceSec is how long a paused session stays on the sheet before
	// eviction, unless new activity revives it.
	PauseGraceSec int `json:"pauseGraceSec"`
	// Port is the preferred WebSocket listen port; 0 means allocate dynamically.
	Port int `json:"port"`
	// ReminderText is the reminder body template sent to quiet sessions.
	// %d placeholders are minutes, current count and limit respectively.
	ReminderText string `json:"reminderText"`
}

// Defaults returns a Config populated with every documented default.
func Defaults() Config {
	return Config{
		QuietDefaultSec:   DefaultQuietSec,
		ReminderLimit:     DefaultReminderLimit,
		PollIntervalSec:   DefaultPollIntervalSec,
		QueryFailureLimit: DefaultQueryFailureLimit,
		PauseGraceSec:     DefaultPauseGraceSec,
		Port:              DefaultPort,
		ReminderText:      DefaultReminderText,
	}
}

// Path returns the absolute path of the config file (~/.wogo/config.json).
func Path() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("config: locate home dir: %w", err)
	}
	return filepath.Join(home, ".wogo", "config.json"), nil
}

// Load reads ~/.wogo/config.json. A missing file is created with the defaults;
// any zero-valued field is filled with its default and the result is persisted.
func Load() (Config, error) {
	path, err := Path()
	if err != nil {
		return Config{}, err
	}
	return LoadFrom(path)
}

// LoadFrom is Load against an explicit path. Exposed for tests and tooling.
func LoadFrom(path string) (Config, error) {
	cfg := Defaults()

	raw, err := os.ReadFile(path) // #nosec G304 -- path is derived from the user home dir
	if err != nil {
		if !os.IsNotExist(err) {
			return Config{}, fmt.Errorf("config: read %q: %w", path, err)
		}
		if writeErr := SaveTo(path, cfg); writeErr != nil {
			return Config{}, writeErr
		}
		return cfg, nil
	}

	var onDisk Config
	if err := json.Unmarshal(raw, &onDisk); err != nil {
		return Config{}, fmt.Errorf("config: parse %q: %w", path, err)
	}

	filled := applyDefaults(onDisk)
	if filled != onDisk {
		if err := SaveTo(path, filled); err != nil {
			return Config{}, err
		}
	}
	return filled, nil
}

// applyDefaults replaces every zero field of c with its default.
func applyDefaults(c Config) Config {
	d := Defaults()
	if c.QuietDefaultSec == 0 {
		c.QuietDefaultSec = d.QuietDefaultSec
	}
	if c.ReminderLimit == 0 {
		c.ReminderLimit = d.ReminderLimit
	}
	if c.PollIntervalSec == 0 {
		c.PollIntervalSec = d.PollIntervalSec
	}
	if c.QueryFailureLimit == 0 {
		c.QueryFailureLimit = d.QueryFailureLimit
	}
	if c.PauseGraceSec == 0 {
		c.PauseGraceSec = d.PauseGraceSec
	}
	if c.Port == 0 {
		c.Port = d.Port
	}
	if c.ReminderText == "" {
		c.ReminderText = d.ReminderText
	}
	return c
}

// Save writes c to ~/.wogo/config.json atomically.
func Save(c Config) error {
	path, err := Path()
	if err != nil {
		return err
	}
	return SaveTo(path, c)
}

// SaveTo writes c to an explicit path using a temp file plus rename.
func SaveTo(path string, c Config) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("config: create dir for %q: %w", path, err)
	}
	data, err := json.MarshalIndent(c, "", "  ")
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
			Key:   "quietDefaultSec",
			Label: "默认静默阈值（秒）",
			Help:  "会话无活动超过该秒数后即视为静默，可被计入提醒与失败统计",
			Min:   1,
			Max:   86400,
			Get:   func(c Config) int { return c.QuietDefaultSec },
			Set:   func(c *Config, v int) { c.QuietDefaultSec = v },
		},
		{
			Key:   "reminderLimit",
			Label: "每会话最大提醒次数",
			Help:  "单个会话静默后连续提醒达到该次数即中止该会话",
			Min:   1,
			Max:   100,
			Get:   func(c Config) int { return c.ReminderLimit },
			Set:   func(c *Config, v int) { c.ReminderLimit = v },
		},
		{
			Key:   "pollIntervalSec",
			Label: "轮询间隔（秒）",
			Help:  "每两轮会话活动检查之间的等待秒数",
			Min:   1,
			Max:   3600,
			Get:   func(c Config) int { return c.PollIntervalSec },
			Set:   func(c *Config, v int) { c.PollIntervalSec = v },
		},
		{
			Key:   "queryFailureLimit",
			Label: "连续查询失败上限",
			Help:  "节点连续查询失败达到该次数后将被移出活动表",
			Min:   1,
			Max:   100,
			Get:   func(c Config) int { return c.QueryFailureLimit },
			Set:   func(c *Config, v int) { c.QueryFailureLimit = v },
		},
		{
			Key:   "pauseGraceSec",
			Label: "暂停会话保留时长（秒）",
			Help:  "已暂停的会话在活动表上的保留秒数，超时后被移除",
			Min:   0,
			Max:   86400,
			Get:   func(c Config) int { return c.PauseGraceSec },
			Set:   func(c *Config, v int) { c.PauseGraceSec = v },
		},
		{
			Key:   "port",
			Label: "中央服务端口",
			Help:  "WebSocket 监听端口；为 0 时自动分配空闲端口",
			Min:   1024,
			Max:   65535,
			Get:   func(c Config) int { return c.Port },
			Set:   func(c *Config, v int) { c.Port = v },
		},
	}
}

// ResolvePort returns the port Central should listen on. The configured port is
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
