package app

import (
	"encoding/json"
	"net/http"

	"github.com/woohahahaaa/wogo/center/internal/agentregistry"
	"github.com/woohahahaaa/wogo/center/internal/eyeconnect"
	"github.com/woohahahaaa/wogo/center/internal/installer"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// registerAgentRegistryHandlers wires the added-agent registry endpoints:
//
//	GET  /api/agent/registry         → list of added agent names
//	POST /api/agent/registry/add     → {"agent": "opencode"} (idempotent)
//	POST /api/agent/registry/remove  → {"agent": "opencode"} → error when absent
//	GET  /api/agent/catalog          → installable agents from the EYE bundle
//
// The catalog scans the EYE directory's agent packages (installer's
// SupportedAgents) so the install wizard can list what is installable; a
// versioned package additionally reports its version subfolders with the
// range hint and installed marker.
func registerAgentRegistryHandlers(ws *wsserver.Server, reg *agentregistry.Registry) {
	ws.RegisterHandler("/api/agent/catalog", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			_ = json.NewEncoder(w).Encode(map[string]any{"agents": []any{}, "error": pluginErrorText(inErr)})
			return
		}
		names, err := installer.SupportedAgents(in)
		if err != nil {
			_ = json.NewEncoder(w).Encode(map[string]any{"agents": []any{}, "error": pluginErrorText(err)})
			return
		}
		entries := make([]map[string]any, 0, len(names))
		for _, name := range names {
			entry := map[string]any{
				"agent":            name,
				"pairingSupported": eyeconnect.SupportsPairing(name),
			}
			pkg, pkgErr := installer.ResolvePackage(in, name)
			if pkgErr != nil {
				entries = append(entries, entry)
				continue
			}
			if !pkg.Versioned {
				entry["version"] = pkg.Manifest.Version
				entries = append(entries, entry)
				continue
			}
			// Versioned package: list the selectable versions. Probe the
			// installed agent software once and mark every interval it falls
			// into as "适合本机" (a soft hint; the choice stays manual).
			probeVersion := ""
			prober := in.VersionProber
			if prober == nil {
				prober = installer.DefaultVersionProber()
			}
			if got, probeErr := prober(name); probeErr == nil && got.Found {
				probeVersion = got.Version
			}
			versions := make([]map[string]any, 0, len(pkg.Versions))
			for _, v := range pkg.Versions {
				item := map[string]any{
					"label":   v.Label,
					"version": v.Manifest.Version,
				}
				if probeVersion != "" && v.Range != nil && v.Range.Contains(probeVersion) {
					item["hint"] = true
				}
				if inst, instErr := installer.CheckInstalled(in, name, v.Label); instErr == nil && inst.Found {
					item["installed"] = true
				}
				versions = append(versions, item)
			}
			entry["versions"] = versions
			entries = append(entries, entry)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"agents": entries})
	})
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
