// Package topologystore persists the node-system canvas (flow graph) and its
// version-manager snapshots server-side instead of in browser localStorage,
// so manual edits survive git syncs and are shared across every machine/browser
// pointed at the same center. Mirrors the uiprefs pattern: in-memory map
// mirrored to a JSON file (~/.openboss/topology.json) with atomic rename.
package topologystore

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"

	"github.com/woohahahaaa/wogo/center/internal/statepath"
)

// Store holds the persisted topology data. flow is the raw canvas document
// (the exact JSON shape the browser writes); versions is the version-manager
// snapshot list. Both are kept as raw JSON so this package needs no schema —
// the browser defines the meaning.
// OnPersistError（app 注入）接收落盘失败：磁盘写失败不再静默吞掉。
type Store struct {
	mu          sync.RWMutex
	flow        string
	versions    string
	defaultFlow string
	path        string
	generation  uint64

	OnPersistError func(error)
}

// Generation returns a counter that increments on every write. Callers can
// cheaply detect "the canvas changed, rebuild my derived view".
func (s *Store) Generation() uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.generation
}

// Path returns the on-disk location of the topology file
// (~/.openboss/topology.json).
func Path() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("topologystore: locate home dir: %w", err)
	}
	return statepath.Path(home, "topology.json"), nil
}

type disk struct {
	Flow        string `json:"flow,omitempty"`
	Versions    string `json:"versions,omitempty"`
	DefaultFlow string `json:"defaultFlow,omitempty"`
}

// Load returns a Store rooted at the default path. Missing or unreadable
// files are not an error; the store starts empty and is created on the first
// write. A malformed file is reset to empty rather than failing hard, since
// the canvas would only lose its latest save.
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
	raw, err := os.ReadFile(path) // #nosec G304 -- caller-controlled, tests
	if err != nil {
		if os.IsNotExist(err) {
			return s, nil
		}
		return nil, fmt.Errorf("topologystore: read %q: %w", path, err)
	}
	var d disk
	if err := json.Unmarshal(raw, &d); err == nil {
		s.flow = d.Flow
		s.versions = d.Versions
		s.defaultFlow = d.DefaultFlow
	}
	return s, nil
}

// Flow returns the raw flow document (empty when none saved yet).
func (s *Store) Flow() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return []byte(s.flow)
}

// SetFlow stores the flow document and persists to disk. nil clears it.
func (s *Store) SetFlow(data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.flow = string(data)
	s.generation++
	s.reportPersistError(s.persistLocked())
}

// Versions returns the raw version-manager snapshot list (empty when none).
func (s *Store) Versions() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return []byte(s.versions)
}

// SetVersions stores the version list and persists to disk. nil clears it.
func (s *Store) SetVersions(data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.versions = string(data)
	s.generation++
	s.reportPersistError(s.persistLocked())
}

// DefaultFlow returns the raw default-topology document (empty when none).
// 默认拓扑：用户在画布上「设为默认拓扑」后覆盖保存的整份画布；画布重建时
// 优先以它为准（没有则回落到内置默认图）。
func (s *Store) DefaultFlow() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return []byte(s.defaultFlow)
}

// SetDefaultFlow stores the default-topology document and persists to disk.
// nil clears it（清空后回落到内置默认图）。
func (s *Store) SetDefaultFlow(data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.defaultFlow = string(data)
	s.generation++
	s.reportPersistError(s.persistLocked())
}

// reportPersistError 把落盘失败交给注入的回调（调用方持有 s.mu 也无妨：
// 回调只做通知，不再回到 Store）。
func (s *Store) reportPersistError(err error) {
	if err != nil && s.OnPersistError != nil {
		s.OnPersistError(err)
	}
}

func (s *Store) persistLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("topologystore: mkdir: %w", err)
	}
	d := disk{}
	d.Flow = s.flow
	d.Versions = s.versions
	d.DefaultFlow = s.defaultFlow
	data, err := json.MarshalIndent(d, "", "  ")
	if err != nil {
		return fmt.Errorf("topologystore: encode: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), ".topology-*.tmp")
	if err != nil {
		return fmt.Errorf("topologystore: create tmp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return fmt.Errorf("topologystore: write tmp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("topologystore: close tmp: %w", err)
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("topologystore: rename: %w", err)
	}
	return nil
}

// Handler returns the HTTP handler exposing /api/ui/topology/flow,
// /api/ui/topology/versions and /api/ui/topology/default-flow. GET returns the stored raw JSON document (200
// with the literal body, or 204 when nothing is stored). PUT replaces it with
// the request body (empty body clears it) and returns the stored value.
func Handler(s *Store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ui/topology/flow", func(w http.ResponseWriter, r *http.Request) {
		if s == nil {
			http.Error(w, "topologystore unavailable", http.StatusInternalServerError)
			return
		}
		handleDoc(w, r, func() []byte { return s.Flow() }, s.SetFlow)
	})
	mux.HandleFunc("/api/ui/topology/versions", func(w http.ResponseWriter, r *http.Request) {
		if s == nil {
			http.Error(w, "topologystore unavailable", http.StatusInternalServerError)
			return
		}
		handleDoc(w, r, func() []byte { return s.Versions() }, s.SetVersions)
	})
	mux.HandleFunc("/api/ui/topology/default-flow", func(w http.ResponseWriter, r *http.Request) {
		if s == nil {
			http.Error(w, "topologystore unavailable", http.StatusInternalServerError)
			return
		}
		handleDoc(w, r, func() []byte { return s.DefaultFlow() }, s.SetDefaultFlow)
	})
	return mux
}

// handleDoc implements GET/PUT for one raw-JSON document slot.
func handleDoc(w http.ResponseWriter, r *http.Request, get func() []byte, set func([]byte)) {
	w.Header().Set("Content-Type", "application/json")
	switch r.Method {
	case http.MethodGet:
		data := get()
		if len(data) == 0 {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_, _ = w.Write(data)
	case http.MethodPut:
		body, err := readAll(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		set(body)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func readAll(r *http.Request) ([]byte, error) {
	if r.Body == nil {
		return nil, nil
	}
	defer r.Body.Close()
	return io.ReadAll(r.Body)
}