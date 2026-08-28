// Package agentregistry tracks which agents the user has "added" to the
// sidebar. Adding is the sole effect of a successful install (automatic, or
// manual install confirmed by the user); an agent that reports activity also
// becomes visible even without an install record. The registry persists to
// ~/.openboss/agents.json so the sidebar survives a central restart.
package agentregistry

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
)

// FileName is the registry filename inside the OpenBoss state directory.
const FileName = "agents.json"

// ErrNotFound is returned by Remove when the agent has no record.
var ErrNotFound = errors.New("agentregistry: agent not in registry")

// Registry is an in-memory set of added agents, persisted to disk on every
// mutation. All methods are safe for concurrent use.
type Registry struct {
	mu  sync.Mutex
	set map[string]struct{}
	// path is the on-disk location (see Load for the default).
	path string
}

// New returns an empty registry writing to path.
func New(path string) *Registry {
	return &Registry{set: map[string]struct{}{}, path: path}
}

// Load reads the registry from path. A missing file yields an empty registry;
// a corrupt file refuses to overwrite user data and is reported as an error.
func Load(path string) (*Registry, error) {
	r := New(path)
	raw, err := os.ReadFile(path) // #nosec G304 -- path is derived from the user home dir
	if err != nil {
		if os.IsNotExist(err) {
			return r, nil
		}
		return nil, fmt.Errorf("agentregistry: read %q: %w", path, err)
	}
	var doc struct {
		Agents []string `json:"agents"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("agentregistry: parse %q: %w", path, err)
	}
	for _, a := range doc.Agents {
		if a != "" {
			r.set[a] = struct{}{}
		}
	}
	return r, nil
}

// Add marks agent as added (idempotent) and persists the change.
func (r *Registry) Add(agent string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.set[agent]; ok {
		return nil
	}
	r.set[agent] = struct{}{}
	return r.saveLocked()
}

// Remove drops agent from the registry and persists the change. It returns
// ErrNotFound when the agent had no record.
func (r *Registry) Remove(agent string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.set[agent]; !ok {
		return ErrNotFound
	}
	delete(r.set, agent)
	return r.saveLocked()
}

// Has reports whether agent is in the registry.
func (r *Registry) Has(agent string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.set[agent]
	return ok
}

// List returns the added agents in sorted order.
func (r *Registry) List() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	agents := make([]string, 0, len(r.set))
	for a := range r.set {
		agents = append(agents, a)
	}
	sort.Strings(agents)
	return agents
}

// saveLocked persists the current set atomically. Callers hold r.mu.
func (r *Registry) saveLocked() error {
	agents := make([]string, 0, len(r.set))
	for a := range r.set {
		agents = append(agents, a)
	}
	sort.Strings(agents)
	data, err := json.MarshalIndent(map[string]any{"agents": agents}, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	dir := filepath.Dir(r.path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("agentregistry: mkdir %q: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, ".agents-*")
	if err != nil {
		return fmt.Errorf("agentregistry: temp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, r.path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("agentregistry: rename %q: %w", r.path, err)
	}
	return nil
}
