// Package notifications stores the rolling system-notification history that
// the web UI surfaces in the "通知" modal. Items live in memory and are
// mirrored to ~/.wogo/notifications.json so they survive a center restart
// and are shared across every browser that opens the UI.
package notifications

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/woohahahaaa/wogo/center/internal/statepath"
	"sync"
)

// HistoryLimit caps how many items are kept. The oldest entries are dropped
// first once the cap is exceeded.
const HistoryLimit = 100

// Item is one row in the notification history. The fields are aligned with
// the SystemNotification shape the React side expects.
type Item struct {
	// ID is the add time in Unix nanoseconds (so ids sort in creation order);
	// the web UI derives the display date from it because Time is clock-only.
	ID   string `json:"id"`
	Text string `json:"text"`
	Kind string `json:"kind"` // "success" | "error"
	Time string `json:"time"` // HH:MM:SS, captured server-side at Add time
}

// Store is a thread-safe, file-backed history.
type Store struct {
	mu    sync.RWMutex
	items []Item
	path  string
}

// Path returns the on-disk location of the history file.
func Path() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("notifications: locate home dir: %w", err)
	}
	return statepath.Path(home, "notifications.json"), nil
}

// Load returns a Store rooted at the default path. Missing files are not an
// error; the store starts empty and will be created on the first Add.
func Load() (*Store, error) {
	path, err := Path()
	if err != nil {
		return nil, err
	}
	return LoadFrom(path)
}

// LoadFrom is Load against an explicit path. Used by tests.
func LoadFrom(path string) (*Store, error) {
	s := &Store{path: path}
	raw, err := os.ReadFile(path) // #nosec G304 -- path is caller-controlled and used by tests
	if err != nil {
		if os.IsNotExist(err) {
			return s, nil
		}
		return nil, fmt.Errorf("notifications: read %q: %w", path, err)
	}
	if err := json.Unmarshal(raw, &s.items); err != nil {
		return nil, fmt.Errorf("notifications: parse %q: %w", path, err)
	}
	if len(s.items) > HistoryLimit {
		s.items = s.items[len(s.items)-HistoryLimit:]
	}
	return s, nil
}

// List returns a snapshot of the current history (newest last).
func (s *Store) List() []Item {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Item, len(s.items))
	copy(out, s.items)
	return out
}

// Add appends a notification, drops the oldest if the cap is exceeded, and
// persists to disk. The caller supplies text + kind; id and time are stamped
// here so every notification has a server-issued timestamp.
func (s *Store) Add(text, kind string) Item {
	s.mu.Lock()
	defer s.mu.Unlock()
	item := Item{
		ID:   fmt.Sprintf("%d", nowUnixNano()),
		Text: text,
		Kind: kind,
		Time: nowClock(),
	}
	s.items = append(s.items, item)
	if len(s.items) > HistoryLimit {
		s.items = s.items[len(s.items)-HistoryLimit:]
	}
	_ = s.persistLocked()
	return item
}

// persistLocked writes the current items to disk. Caller must hold s.mu.
func (s *Store) persistLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("notifications: mkdir: %w", err)
	}
	data, err := json.MarshalIndent(s.items, "", "  ")
	if err != nil {
		return fmt.Errorf("notifications: encode: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), ".notifications-*.tmp")
	if err != nil {
		return fmt.Errorf("notifications: create tmp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return fmt.Errorf("notifications: write tmp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("notifications: close tmp: %w", err)
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("notifications: rename: %w", err)
	}
	return nil
}
