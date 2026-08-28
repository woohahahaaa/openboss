package app

import (
	"encoding/json"
	"net/http"

	"github.com/woohahahaaa/wogo/central/internal/agentregistry"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// registerAgentRegistryHandlers wires the added-agent registry endpoints:
//
//	GET  /api/agent/registry        → list of added agent names
//	POST /api/agent/registry/add    → {"agent": "opencode"} (idempotent)
//	POST /api/agent/registry/remove → {"agent": "opencode"} → error when absent
func registerAgentRegistryHandlers(ws *wsserver.Server, reg *agentregistry.Registry) {
	ws.RegisterHandler("/api/agent/registry", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"agents": reg.List()})
	})

	ws.RegisterHandler("/api/agent/registry/add", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Agent string `json:"agent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		if err := reg.Add(req.Agent); err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	ws.RegisterHandler("/api/agent/registry/remove", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Agent string `json:"agent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		if err := reg.Remove(req.Agent); err != nil {
			if err == agentregistry.ErrNotFound {
				writeJSONError(w, http.StatusNotFound, "agent not in registry")
				return
			}
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
}
