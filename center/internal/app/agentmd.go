// Agent.MD fingerprint-block monitoring (set-agentMd): Center keeps, per
// connected agent, the last known state of the [openboss]:start..end block in
// that agent's AGENTS.md (facts reported by check.agent_md acks), periodically
// re-checks connected agents, and exposes apply/check endpoints the settings
// UI uses to inject or verify the block.
package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// AgentMdState is Center's view of one agent's AGENTS.md fingerprint block,
// derived from the most recent check.agent_md ack. It stores facts only: the
// eye reports missing/hash, Center decides whether the block drifted.
type AgentMdState struct {
	// CheckedAt is unix seconds of the last check ack (0 = never checked).
	CheckedAt int64
	// Missing is true when the eye reported the file or start fingerprint
	// absent.
	Missing bool
	// Hash is the block body hash the eye reported (absent when missing).
	Hash string
	// Path is the AGENTS.md path the eye reported.
	Path string
	// Content is the full AGENTS.md text the eye read (empty when missing
	// or when the read failed) — the preview source.
	Content string
}

// AgentMdView is the state advertised to the UI: Ok condenses the facts into
// "nothing to show" (checked, block present and matching the config text).
func (s *AgentMdState) view(expectedHash string) map[string]any {
	checked := s != nil && s.CheckedAt > 0
	ok := true
	if checked {
		ok = !s.Missing && (expectedHash == "" || s.Hash == expectedHash)
	}
	out := map[string]any{
		"checked":   checked,
		"ok":        ok,
		"missing":   checked && s.Missing,
		"mismatch":  checked && !s.Missing && expectedHash != "" && s.Hash != expectedHash,
		"checkedAt": int64(0),
	}
	if checked {
		out["checkedAt"] = s.CheckedAt
		out["path"] = s.Path
		if s.Content != "" {
			out["content"] = s.Content
		}
	}
	return out
}

// agentMdStore is the concurrency-safe per-agent state holder.
type agentMdStore struct {
	mu     sync.RWMutex
	states map[string]*AgentMdState
}

func newAgentMdStore() *agentMdStore {
	return &agentMdStore{states: make(map[string]*AgentMdState)}
}

func (s *agentMdStore) update(agent string, st *AgentMdState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.states[agent] = st
}

func (s *agentMdStore) get(agent string) *AgentMdState {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.states[agent]
}

// expectedAgentMdHash mirrors the eye's agents-md.ts agentMdHash: truncated
// SHA-256 over the trimmed prompt body. The eye reports the same hash for the
// on-disk body, so equality proves the block matches the configured text.
func expectedAgentMdHash(text string) string {
	body := strings.TrimSpace(text)
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])[:16]
}

// initAgentMdWiring attaches the agent.md ack callbacks to the server and
// starts the periodic re-check loop. intervalMin comes from
// config.DefaultAgentMdCheckIntervalMin; the loop is a slow ticker only, so a
// very small value would hammer every eye — center caps minimum at 1 minute.
func initAgentMdWiring(ws *wsserver.Server, amd *agentMdStore, intervalMin int, logf func(format string, args ...any)) {
	expected := func() string {
		cfg, err := config.Load()
		if err != nil {
			def, defErr := config.Defaults()
			if defErr != nil {
				logf("agentmd: defaults unavailable: %v", defErr)
				return ""
			}
			cfg = def
		}
		return expectedAgentMdHash(cfg.AgentMdText)
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	ws.SetAgentMdAcks(func(agent string, p protocol.AgentMdSetAckPayload) {
		if !p.Written {
			logf("agent.md.set: eye %s refused to write %s", p.EyeInstanceID, p.Path)
			return
		}
		logf("agent.md.set: eye %s wrote %s (replaced=%v)", p.EyeInstanceID, p.Path, p.Replaced)
		// A completed write is the strongest freshness signal: mark the state
		// as matching the configured text so the sidebar alert clears at once.
		amd.update(agent, &AgentMdState{CheckedAt: time.Now().Unix(), Missing: false, Hash: expected(), Path: p.Path})
	}, func(agent string, p protocol.AgentMdCheckAckPayload) {
		amd.update(agent, &AgentMdState{CheckedAt: time.Now().Unix(), Missing: p.Missing, Hash: p.Hash, Path: p.Path, Content: p.Content})
		logf("agent.md.check: agent=%s missing=%v path=%s", agent, p.Missing, p.Path)
	})

	if intervalMin <= 0 {
		intervalMin = config.DefaultAgentMdCheckIntervalMin
	}
	interval := time.Duration(intervalMin) * time.Minute
	go func() {
		// First pass shortly after boot so stale blocks surface early; then
		// the configured cadence.
		for {
			checkAllAgents(ws, amd, logf)
			time.Sleep(interval)
		}
	}()
}

// checkAllAgents sends a check.agent_md command to every connected agent.
// Each eye answers with its own AGENTS.md facts; acks update the store via
// the callbacks above.
func checkAllAgents(ws *wsserver.Server, amd *agentMdStore, logf func(format string, args ...any)) {
	for _, agent := range ws.Eyes() {
		if err := ws.SendToAgent(agent, protocol.FrameAgentMdCheck, struct{}{}); err != nil {
			logf("agent.md.check send to %s: %v", agent, err)
		}
	}
}

// registerAgentMdHandlers exposes the settings-UI endpoints: apply (inject the
// configured text into one agent's AGENTS.md through its eye) and check (force
// an immediate re-check of one agent).
func registerAgentMdHandlers(ws *wsserver.Server, amd *agentMdStore, logf func(format string, args ...any)) {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	ws.RegisterHandler("/api/agentmd/apply", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			Agent string `json:"agent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if req.Agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		cfg, err := config.Load()
		if err != nil {
			def, defErr := config.Defaults()
			if defErr != nil {
				writeJSONError(w, http.StatusInternalServerError, defErr.Error())
				return
			}
			cfg = def
		}
		taskID := fmt.Sprintf("agentmd-set-%d", time.Now().UnixNano())
		if err := ws.SendToAgent(req.Agent, protocol.FrameAgentMdSet, protocol.AgentMdSetPayload{
			Content: cfg.AgentMdText,
			TaskID:  taskID,
		}); err != nil {
			status := http.StatusBadGateway
			if err == wsserver.ErrNoPairedEye {
				status = http.StatusNotFound
			}
			writeJSONError(w, status, fmt.Sprintf("推送失败: %v", err))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "已推送"})
	})

	ws.RegisterHandler("/api/agentmd/check", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			Agent string `json:"agent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if req.Agent == "" {
			checkAllAgents(ws, amd, logf)
		} else if err := ws.SendToAgent(req.Agent, protocol.FrameAgentMdCheck, struct{}{}); err != nil {
			status := http.StatusBadGateway
			if err == wsserver.ErrNoPairedEye {
				status = http.StatusNotFound
			}
			writeJSONError(w, status, fmt.Sprintf("检查失败: %v", err))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
}
