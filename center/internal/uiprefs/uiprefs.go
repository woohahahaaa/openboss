// Package uiprefs persists lightweight per-view UI preferences (currently
// the debug console's resizable column widths) so they survive a center
// restart and are shared across every browser opening the UI. Mirrors the
// notifications store pattern: in-memory map mirrored to a JSON file.
package uiprefs

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"

	"github.com/woohahahaaa/wogo/center/internal/statepath"
)

// Store is a thread-safe, file-backed map of view → key/value prefs.
// Values are kept as raw JSON so the store does not need a schema; the UI
// decides the meaning of each key (e.g. column name → width).
type Store struct {
	mu   sync.RWMutex
	data map[string]map[string]json.RawMessage
	path string
}

// Path returns the on-disk location of the prefs file.
func Path() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("uiprefs: locate home dir: %w", err)
	}
	return statepath.Path(home, "uiprefs.json"), nil
}

// Load returns a Store rooted at the default path. Missing files are not an
// error; the store starts empty and is created on the first Set.
func Load() (*Store, error) {
	path, err := Path()
	if err != nil {
		return nil, err
	}
	return LoadFrom(path)
}

// LoadFrom is Load against an explicit path. Used by tests.
func LoadFrom(path string) (*Store, error) {
	s := &Store{data: make(map[string]map[string]json.RawMessage), path: path}
	raw, err := os.ReadFile(path) // #nosec G304 -- caller-controlled, tests
	if err != nil {
		if os.IsNotExist(err) {
			return s, nil
		}
		return nil, fmt.Errorf("uiprefs: read %q: %w", path, err)
	}
	if err := json.Unmarshal(raw, &s.data); err != nil {
		return nil, fmt.Errorf("uiprefs: parse %q: %w", path, err)
	}
	return s, nil
}

// View returns a snapshot of one view's raw prefs (empty when unknown).
func (s *Store) View(view string) map[string]json.RawMessage {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]json.RawMessage, len(s.data[view]))
	for k, v := range s.data[view] {
		out[k] = v
	}
	return out
}

// Set stores one key/value pair for a view and persists to disk. value may
// be nil to delete the key. Persistence failures are ignored (prefs are
// best-effort; never block the UI on a disk error).
func (s *Store) Set(view, key string, value json.RawMessage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data[view] == nil {
		s.data[view] = make(map[string]json.RawMessage)
	}
	if value == nil {
		delete(s.data[view], key)
	} else {
		s.data[view][key] = value
	}
	_ = s.persistLocked()
}

// persistLocked writes the current prefs to disk. Caller must hold s.mu.
func (s *Store) persistLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("uiprefs: mkdir: %w", err)
	}
	data, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return fmt.Errorf("uiprefs: encode: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), ".uiprefs-*.tmp")
	if err != nil {
		return fmt.Errorf("uiprefs: create tmp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return fmt.Errorf("uiprefs: write tmp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("uiprefs: close tmp: %w", err)
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("uiprefs: rename: %w", err)
	}
	return nil
}

// Handler returns the HTTP handler exposing /api/ui/prefs/{view}. The view
// path segment selects the store map; the body is the raw prefs object for
// that view. GET merges existing keys with the caller's (callers send only
// the keys they know), so one view can be shared by several components.
func Handler(s *Store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ui/prefs/", func(w http.ResponseWriter, r *http.Request) {
		if s == nil {
			http.Error(w, "uiprefs store unavailable", http.StatusInternalServerError)
			return
		}
		view := r.URL.Path[len("/api/ui/prefs/"):]
		if view == "" {
			http.Error(w, "view required", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Method {
		case http.MethodGet:
			_ = json.NewEncoder(w).Encode(s.View(view))
		case http.MethodPut:
			var patch map[string]json.RawMessage
			if r.Body == nil {
				http.Error(w, "body required", http.StatusBadRequest)
				return
			}
			if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
				http.Error(w, fmt.Sprintf("bad body: %v", err), http.StatusBadRequest)
				return
			}
			for k, v := range patch {
				s.Set(view, k, v)
			}
			_ = json.NewEncoder(w).Encode(s.View(view))
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	return mux
}