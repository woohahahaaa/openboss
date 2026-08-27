// Package monitor implements the global monitoring on/off switch.
//
// "Global monitoring" is the Central-side quiet-window machinery: the poller
// cycle, deadline-triggered evaluation and the reminder queue. When the
// switch is off, Central stops polling sessions and stops dispatching
// reminders, but keeps everything else running — EYE/Bridge connections,
// event ingestion, the activity sheet (Table) and manual session-test sends
// are all unaffected.
//
// The state is persisted as {"enabled": bool} in a small JSON file so a
// running instance and a restart agree on the current switch position. The
// default is ON: a missing or unreadable file means monitoring is enabled.
package monitor

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

// Switch is a concurrency-safe monitoring on/off flag with file persistence.
// The zero value is not usable; use New.
type Switch struct {
	mu      sync.Mutex
	enabled bool
	path    string
}

// New loads the persisted state from path (a missing or corrupt file falls
// back to enabled=true, the default), or starts enabled when path is empty
// (in-memory only).
func New(path string) *Switch {
	s := &Switch{enabled: true, path: path}
	if path != "" {
		if data, err := os.ReadFile(path); err == nil {
			var rec struct {
				Enabled bool `json:"enabled"`
			}
			if json.Unmarshal(data, &rec) == nil {
				s.enabled = rec.Enabled
			}
		}
	}
	return s
}

// Enabled reports whether global monitoring is currently on.
func (s *Switch) Enabled() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.enabled
}

// Set flips the switch and persists the new state. A persistence failure is
// reported but the in-memory value is still applied, so a read-only state
// directory degrades to a session-scoped switch instead of blocking the UI.
func (s *Switch) Set(enabled bool) error {
	s.mu.Lock()
	s.enabled = enabled
	s.mu.Unlock()
	if s.path == "" {
		return nil
	}
	data, err := json.Marshal(map[string]bool{"enabled": enabled})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}