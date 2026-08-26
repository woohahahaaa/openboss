// Package runtime stores a rolling, file-backed history of every system
// decision the watchdog makes (poll outcomes, evictions, reminder
// enqueues/sends/aborts). It is written to ~/.wogo/runtime.log.json so the
// history survives a central restart and every browser that opens the UI
// sees the same log. "Clearing" deletes the backing file, which is a real
// backend clear rather than a frontend-only no-op.
package runtime

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/statepath"
)

// HistoryLimit caps how many entries are kept. The oldest are dropped first.
// The web UI shows at most this many rows, so keeping exactly this many on
// disk means the newest entries the user can see are never pruned early.
const HistoryLimit = 2000

// Entry is one recorded system decision.
type Entry struct {
	ID    int64  `json:"id"`
	TS    int64  `json:"ts"`
	Agent string `json:"agent,omitempty"`
	SID   string `json:"sessionID,omitempty"`
	Kind  string `json:"kind"`
	Text  string `json:"text"`
}

// Path returns the on-disk location of the runtime log file. Kept flat under
// ~/.wogo/ like the other store files (notifications.json, quiet-overrides.json).
func Path() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("runtime: locate home dir: %w", err)
	}
	return statepath.Path(home, "runtime.log.json"), nil
}

// Store is a thread-safe, file-backed rolling log. A missing file is an
// empty store; the file is created on the first Add.
type Store struct {
	mu      sync.Mutex
	path    string
	nextID  int64
	entries []Entry
}

// New loads the file at path (when present) and returns a ready-to-use store.
// A missing or unreadable file yields an empty store, never an error, so the
// central process always boots even if the log file is corrupt.
func New(path string) *Store {
	s := &Store{path: path}
	raw, err := os.ReadFile(path)
	if err != nil {
		return s
	}
	var disk struct {
		NextID  int64   `json:"nextID"`
		Entries []Entry `json:"entries"`
	}
	if json.Unmarshal(raw, &disk) != nil {
		return s
	}
	s.nextID = disk.NextID
	if len(disk.Entries) > HistoryLimit {
		disk.Entries = disk.Entries[len(disk.Entries)-HistoryLimit:]
	}
	s.entries = disk.Entries
	return s
}

// Add appends a decision, drops the oldest beyond the cap, and persists.
func (s *Store) Add(agent, sessionID, kind, text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextID++
	now := time.Now().Unix()
	e := Entry{ID: s.nextID, TS: now, Agent: agent, SID: sessionID, Kind: kind, Text: text}
	s.entries = append(s.entries, e)
	if len(s.entries) > HistoryLimit {
		s.entries = append([]Entry(nil), s.entries[len(s.entries)-HistoryLimit:]...)
	}
	_ = s.persistLocked()
}

// List returns a snapshot of the history, newest first (the most recent
// decision is index 0, matching how the UI presents a log). The returned
// slice is never nil so the JSON shape stays `entries: []` when empty.
func (s *Store) List() []Entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Entry, len(s.entries))
	for i, e := range s.entries {
		out[len(s.entries)-1-i] = e
	}
	return out
}

// Clear truncates the log and deletes the backing file, so a later
// List returns empty even across restarts.
func (s *Store) Clear() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.entries = nil
	_ = os.Remove(s.path)
}

// persistLocked writes the current entries atomically. Caller must hold s.mu.
func (s *Store) persistLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("runtime: mkdir: %w", err)
	}
	body, err := json.MarshalIndent(struct {
		NextID  int64   `json:"nextID"`
		Entries []Entry `json:"entries"`
	}{NextID: s.nextID, Entries: s.entries}, "", "  ")
	if err != nil {
		return fmt.Errorf("runtime: encode: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, body, 0o644); err != nil {
		return fmt.Errorf("runtime: write tmp: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("runtime: rename: %w", err)
	}
	return nil
}
