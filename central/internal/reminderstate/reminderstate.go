// Package reminderstate persists the reminder cooldown bookkeeping that must
// survive a central restart. The activity sheet is in-memory only, so without
// this a restart would forget which sessions were just reminded and how many
// times, causing a burst of re-reminders as each session re-qualifies as
// quiet.
//
// Shape mirrors the overrides store: a map keyed by sessionID written to disk
// atomically, with capacity + staleness cleanup so the file cannot grow
// without bound.
package reminderstate

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/statepath"
)

// FileName is the basename of the persisted reminder-state file.
const FileName = "reminder-state.json"

// Capacity triggers cleanup when the store grows past this count.
const Capacity = 2000

// StaleAfter is the age above which an entry may be evicted during cleanup.
const StaleAfter = 7 * 24 * time.Hour

// Now returns the current unix-seconds timestamp. Tests override this to pin
// time deterministically.
var Now = func() int64 { return time.Now().Unix() }

// Entry is the persisted cooldown for one session.
type Entry struct {
	SessionID       string `json:"sessionID"`
	LastRemindedAt  int64  `json:"lastRemindedAt"`
	ReminderedCount int    `json:"reminderedCount"`
}

// Store wraps the reminder-state file with a RWMutex and an in-memory map.
type Store struct {
	mu   sync.RWMutex
	path string
	data map[string]Entry
}

// New reads the state file and returns a ready-to-use Store. A missing or
// empty file is treated as an empty store.
func New(path string) (*Store, error) {
	s := &Store{path: path, data: map[string]Entry{}}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("reminderstate: read %s: %w", path, err)
	}
	if len(data) == 0 {
		return s, nil
	}
	var raw struct {
		Entries []Entry `json:"entries"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("reminderstate: parse %s: %w", path, err)
	}
	for _, e := range raw.Entries {
		if e.SessionID == "" {
			continue
		}
		s.data[e.SessionID] = e
	}
	return s, nil
}

// Last returns the persisted cooldown for sessionID, or (0, 0, false) when
// none is recorded.
func (s *Store) Last(sessionID string) (lastRemindedAt int64, count int, ok bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	e, ok := s.data[sessionID]
	if !ok {
		return 0, 0, false
	}
	return e.LastRemindedAt, e.ReminderedCount, true
}

// Set upserts the cooldown for sessionID and triggers cleanup if the store
// has grown past Capacity. lastRemindedAt is the cooldown anchor in unix
// seconds; count is the reminder count of the episode.
func (s *Store) Set(sessionID string, lastRemindedAt int64, count int) error {
	if sessionID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data[sessionID] = Entry{
		SessionID:       sessionID,
		LastRemindedAt:  lastRemindedAt,
		ReminderedCount: count,
	}
	return s.persistLocked()
}

// Delete removes the cooldown for sessionID, if any. Missing entries are a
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

// Snapshot returns a deterministic copy of every entry.
func (s *Store) Snapshot() []Entry {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Entry, 0, len(s.data))
	for _, e := range s.data {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].SessionID < out[j].SessionID })
	return out
}

// Path returns the file path backing the store.
func (s *Store) Path() string {
	return s.path
}

// persistLocked writes the current store to disk atomically and prunes stale
// entries. Caller must hold s.mu.
func (s *Store) persistLocked() error {
	all := make([]Entry, 0, len(s.data))
	for _, e := range s.data {
		all = append(all, e)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].LastRemindedAt > all[j].LastRemindedAt })

	if len(all) > Capacity {
		cutoff := Now() - int64(StaleAfter/time.Second)
		pruned := all[:0]
		for _, e := range all {
			if len(pruned) < Capacity || e.LastRemindedAt >= cutoff {
				pruned = append(pruned, e)
			}
		}
		all = pruned
	}

	kept := make(map[string]Entry, len(all))
	for _, e := range all {
		kept[e.SessionID] = e
	}
	s.data = kept

	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("reminderstate: mkdir: %w", err)
	}
	body, err := json.MarshalIndent(struct {
		Entries []Entry `json:"entries"`
	}{Entries: all}, "", "  ")
	if err != nil {
		return fmt.Errorf("reminderstate: marshal: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), "."+FileName+".tmp")
	if err != nil {
		return fmt.Errorf("reminderstate: create tmp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(body); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return fmt.Errorf("reminderstate: write tmp: %w", err)
	}
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return fmt.Errorf("reminderstate: chmod tmp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("reminderstate: close tmp: %w", err)
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("reminderstate: rename: %w", err)
	}
	return nil
}

// Path returns the default on-disk location.
func DefaultPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("reminderstate: locate home dir: %w", err)
	}
	return statepath.Path(home, FileName), nil
}
