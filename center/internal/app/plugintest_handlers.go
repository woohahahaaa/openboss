package app

import (
	"encoding/json"
	"net/http"

	"github.com/woohahahaaa/wogo/center/internal/installer"
	"github.com/woohahahaaa/wogo/center/internal/plugintest"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// registerPluginTestHandlers wires the 功能测试记录 (feature test records)
// endpoints used by the settings dialog and its detail window:
//
//	GET  /api/plugin-test/records          → {"records":[...]}  (drafts included)
//	POST /api/plugin-test/records/create   → {"record":{...}}   (new unsaved draft)
//	GET  /api/plugin-test/records/get?id=  → {"record":{...}}   (404 when unknown)
//	POST /api/plugin-test/records/save     → {"record":{...}}   (persists + stamps 测试时间)
//	POST /api/plugin-test/records/delete   → {"ok":true}        (body {"id":...})
//	GET  /api/agent/software-version?agent= → {"found","version","raw"}
//
// The software-version probe reuses installer.DefaultVersionProber — the same
// per-agent --version probe the install-time compatibility gate uses — so the
// detail window can seed the Agent 版本 field with the real installed version.
func registerPluginTestHandlers(ws *wsserver.Server, st *plugintest.Store, logf func(string, ...interface{})) {
	ws.RegisterHandler("/api/plugin-test/records", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"records": st.List()})
	})

	ws.RegisterHandler("/api/plugin-test/records/create", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		rec, err := st.Create(plugintest.NowMs())
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"record": rec})
	})

	ws.RegisterHandler("/api/plugin-test/records/get", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id := r.URL.Query().Get("id")
		if id == "" {
			writeJSONError(w, http.StatusBadRequest, "id required")
			return
		}
		rec, ok := st.Get(id)
		if !ok {
			writeJSONError(w, http.StatusNotFound, "record not found")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"record": rec})
	})

	ws.RegisterHandler("/api/plugin-test/records/save", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var in plugintest.SaveInput
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.ID == "" {
			writeJSONError(w, http.StatusBadRequest, "id required")
			return
		}
		rec, err := st.Save(in, plugintest.NowMs())
		if err != nil {
			if err == plugintest.ErrNotFound {
				writeJSONError(w, http.StatusNotFound, "record not found")
				return
			}
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"record": rec})
	})

	ws.RegisterHandler("/api/plugin-test/records/delete", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ID == "" {
			writeJSONError(w, http.StatusBadRequest, "id required")
			return
		}
		if err := st.Delete(req.ID); err != nil {
			if err == plugintest.ErrNotFound {
				writeJSONError(w, http.StatusNotFound, "record not found")
				return
			}
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	ws.RegisterHandler("/api/agent/software-version", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		agent := r.URL.Query().Get("agent")
		if agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		got, err := installer.DefaultVersionProber()(agent)
		if err != nil {
			logf("plugin-test: probe %s: %v", agent, err)
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"found":   got.Found,
			"version": got.Version,
			"raw":     got.Raw,
		})
	})
}
