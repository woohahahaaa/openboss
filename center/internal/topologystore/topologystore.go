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
	"net/url"
	"os"
	"path/filepath"
	"strings"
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

	// Stale-canvas safeguard bookkeeping (see stale.go), set by LoadFrom.
	staleNotes []string
	staleErr   error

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
	// Stale-canvas safeguard: a canvas saved before the current build's
	// lifecycle branches must not keep running silently (see stale.go).
	s.rebuildStaleCanvasesLocked(raw)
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
// /api/ui/topology/versions and /api/ui/topology/default-flow. GET returns the
// stored raw JSON document (200 with the literal body, or 204 when nothing is
// stored — except default-flow, which resolves to the built-in factory canvas
// when the user slot is empty; see defaultFlowOrBuiltin). PUT replaces it with
// the request body (empty body clears it) and returns the stored value.
// The two canvas slots (flow / default-flow) additionally enforce link
// integrity on save (see handleCanvasDoc): a hard error (circular expose) is
// rejected with its reason, warning-level issues ride a response header. They
// also refuse to persist a canvas lacking the required feature markers
// (stale.go): such a save is rejected with 422 and the missing modules named —
// the same marker the load path checks — so no machine can install a canvas
// that the Go engine no longer maintains a fallback for.
func Handler(s *Store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ui/topology/flow", func(w http.ResponseWriter, r *http.Request) {
		if s == nil {
			http.Error(w, "topologystore unavailable", http.StatusInternalServerError)
			return
		}
		handleCanvasDoc(w, r, func() []byte { return s.Flow() }, s.SetFlow)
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
		handleCanvasDoc(w, r, func() []byte { return defaultFlowOrBuiltin(s) }, s.SetDefaultFlow)
	})
	return mux
}

// defaultFlowOrBuiltin resolves the default-flow slot the way the node engine
// resolves its canvas: the user's saved「设为默认拓扑」snapshot when one exists,
// otherwise the factory canvas embedded in the binary. A browser with no
// saved/valid live canvas therefore rebuilds from the server's current default
// instead of a stale frontend snapshot (the web canvas falls back to its
// built-in layout graph only when this fetch fails).
func defaultFlowOrBuiltin(s *Store) []byte {
	if d := s.DefaultFlow(); len(d) > 0 {
		return d
	}
	return BuiltinDefaultFlow()
}

// canvasLinkWarningHeader carries the warning-level link-integrity issues of a
// canvas document (dangling expose id / type mismatch), joined by "；" and
// percent-encoded (HTTP header values must be ASCII). Hard errors (circular
// expose) never ride this header — the save is rejected outright instead.
const canvasLinkWarningHeader = "X-Canvas-Link-Warnings"

// handleCanvasDoc is handleDoc for the canvas slots: before storing, the
// document runs through ValidateFlow (same rules as the frontend's
// link-check.ts) and the feature-marker check (stale.go) —
//   - hard errors (circular promotion) reject the save with 422 and the
//     readable reason; the previously stored canvas stays untouched;
//   - a document missing any required feature marker is rejected with 422 as
//     well, naming the missing modules. It is NOT backed up and NOT rewritten
//     (the canvas serverside cannot know the client's graph carries the new
//     branches), and the prior canvas stays untouched — the old tab keeps its
//     in-memory graph, but no save installs a canvas the engine cannot run;
//   - warning-level issues (dangling / type mismatch) never block the save:
//     the canvas keeps running (dangling links fall back to the declared
//     default) and the issues ride canvasLinkWarningHeader on the response;
//   - GET attaches the same warning header so a caller can surface problems
//     of an already-stored canvas.
//
// An empty body clears the slot and is not validated.
func handleCanvasDoc(w http.ResponseWriter, r *http.Request, get func() []byte, set func([]byte)) {
	w.Header().Set("Content-Type", "application/json")
	switch r.Method {
	case http.MethodGet:
		data := get()
		if len(data) == 0 {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		setLinkWarningHeader(w, data)
		_, _ = w.Write(data)
	case http.MethodPut:
		body, err := readAll(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if len(body) > 0 {
			// Validation first: an invalid canvas gets its own reason (e.g.
			// circular expose), not the missing-feature message.
			if err := ValidateFlow(body); err != nil {
				http.Error(w, err.Error(), http.StatusUnprocessableEntity)
				return
			}
			if missing := missingCanvasFeatures(string(body)); len(missing) > 0 {
				http.Error(w, canvasFeaturesSaveReason(missing), http.StatusUnprocessableEntity)
				return
			}
			setLinkWarningHeader(w, body)
		}
		set(body)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// setLinkWarningHeader writes the document's warning-level link issues into
// canvasLinkWarningHeader. Unparseable documents and clean ones write nothing
// (GET must not fail on a canvas this code cannot read).
func setLinkWarningHeader(w http.ResponseWriter, flow []byte) {
	issues, err := LinkIssues(flow)
	if err != nil || len(issues) == 0 {
		return
	}
	w.Header().Set(canvasLinkWarningHeader, url.QueryEscape(strings.Join(issues, "；")))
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
