// Package overrides persists user-tuned quiet thresholds per session in
// ~/.wogo/quiet-overrides.json. The store survives pause-and-rebuild cycles
// so a user's /wogo 3 is remembered when the session reappears.
package overrides

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// FileName is the basename of the override file.
const FileName = "quiet-overrides.json"

// Capacity triggers cleanup when the store grows past this count.
const Capacity = 200

// StaleAfter is the age above which an entry may be evicted during cleanup.
const StaleAfter = 2 * 24 * time.Hour

// Override is a single user-tuned entry.
type Override struct {
	SessionID    string `json:"sessionID"`
	QuietSeconds int    `json:"quietSeconds"`
	UpdatedAt    int64  `json:"updatedAt"`
}

// Now returns the current unix-seconds timestamp. Tests override this to
// pin time deterministically.
var Now = func() int64 { return time.Now().Unix() }

// Store wraps the override file with a RWMutex and an in-memory map.
type Store struct {
	mu   sync.RWMutex
	path string
	data map[string]Override
}

// New reads the override file and returns a ready-to-use Store. A missing
// file is treated as an empty store.
func New(path string) (*Store, error) {
	s := &Store{path: path, data: map[string]Override{}}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("overrides: read %s: %w", path, err)
	}
	if len(data) == 0 {
		return s, nil
	}
	var raw struct {
		Overrides []Override `json:"overrides"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("overrides: parse %s: %w", path, err)
	}
	for _, o := range raw.Overrides {
		if o.SessionID == "" {
			continue
		}
		s.data[o.SessionID] = o
	}
	return s, nil
}

// Lookup returns the override for sessionID, or (0, false) when none exists.
func (s *Store) Lookup(sessionID string) (int, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	o, ok := s.data[sessionID]
	if !ok {
		return 0, false
	}
	return o.QuietSeconds, true
}

// Set upserts the override for sessionID at the given timestamp (unix sec)
// and triggers cleanup if the store has grown past Capacity.
func (s *Store) Set(sessionID string, quietSeconds int, ts int64) error {
	if ts == 0 {
		ts = Now()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data[sessionID] = Override{
		SessionID:    sessionID,
		QuietSeconds: quietSeconds,
		UpdatedAt:    ts,
	}
	return s.persistLocked()
}

// Delete removes the override for sessionID, if any. Missing entries are a
// no-op. It persists only when something was actually removed.
func (s *Store) Delete(sessionID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.data[sessionID]; !ok {
		return nil
	}
	delete(s.data, sessionID)
	return s.persistLocked()
}

// PruneByValue removes every override whose threshold equals defaultSec.
// A per-session value that matches the system default carries no meaning, so
// it should not shadow the default. Used at startup to clear stale entries and
// by tests.
func (s *Store) PruneByValue(defaultSec int) error {
	if defaultSec <= 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for id, o := range s.data {
		if o.QuietSeconds == defaultSec {
			delete(s.data, id)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return s.persistLocked()
}

// Snapshot returns a deterministic copy of every override.
func (s *Store) Snapshot() []Override {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Override, 0, len(s.data))
	for _, o := range s.data {
		out = append(out, o)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].SessionID < out[j].SessionID })
	return out
}

// Path returns the file path backing the store.
func (s *Store) Path() string {
	return s.path
}

// persistLocked writes the current store to disk atomically. Caller must
// hold s.mu.
func (s *Store) persistLocked() error {
	all := make([]Override, 0, len(s.data))
	for _, o := range s.data {
		all = append(all, o)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].UpdatedAt > all[j].UpdatedAt })

	if len(all) > Capacity {
		cutoff := Now() - int64(StaleAfter/time.Second)
		// Drop oldest entries that are older than the cutoff, but never
		// touch entries newer than 2 days even if count stays > Capacity.
		for len(all) > Capacity {
			oldest := all[len(all)-1]
			if oldest.UpdatedAt >= cutoff {
				break
			}
			all = all[:len(all)-1]
		}
	}

	kept := make(map[string]Override, len(all))
	for _, o := range all {
		kept[o.SessionID] = o
	}
	s.data = kept

	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("overrides: mkdir: %w", err)
	}
	body, err := json.MarshalIndent(struct {
		Overrides []Override `json:"overrides"`
	}{Overrides: all}, "", "  ")
	if err != nil {
		return fmt.Errorf("overrides: marshal: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, body, 0o644); err != nil {
		return fmt.Errorf("overrides: write tmp: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return fmt.Errorf("overrides: rename: %w", err)
	}
	return nil
}