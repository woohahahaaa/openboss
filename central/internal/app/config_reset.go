// Config-reset endpoint: POST /api/config/reset restores a subset of the
// on-disk configuration to the documented defaults and answers {"ok":true}.
// The scope selects what is reset — "fields" (all numeric settings), "prompt"
// (the reminder template) or "all" — backing the "恢复默认" buttons in the
// settings UI. The endpoint only rewrites the config file; no other state of
// the running process is touched and the /api/config GET/POST behavior is
// unchanged.
package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/woohahahaaa/wogo/central/internal/config"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// errUnknownScope marks a reset request whose scope is not one of the known
// values, so the handler can answer 400 instead of 500.
var errUnknownScope = errors.New("unknown scope")

// registerConfigResetHandler wires POST /api/config/reset onto the central
// server's mux. path is the config file to rewrite; an empty path falls back
// to the usual ~/.openboss/config.json location (config.Save semantics).
//
//	POST /api/config/reset {"scope":"fields"|"prompt"|"all"} -> 200 {"ok":true}
//	unknown scope or malformed body                          -> 400 {"ok":false,"message":...}
//	load/save failure                                        -> 500 {"ok":false,"message":...}
func registerConfigResetHandler(ws *wsserver.Server, path string) {
	ws.RegisterHandler("/api/config/reset", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var req struct {
			Scope string `json:"scope"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if err := resetConfigTo(req.Scope, path); err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, errUnknownScope) {
				status = http.StatusBadRequest
			}
			writeJSONError(w, status, err.Error())
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
}

// resetConfigTo rewrites the config file at path according to scope:
//
//	"" or "all":  the whole file becomes config.Defaults()
//	"fields":     every numeric field returns to its default; ReminderText
//	              keeps its current value
//	"prompt":     ReminderText returns to config.Defaults().ReminderText;
//	              numeric fields keep their current values
//	other:        errUnknownScope
//
// The defaults come from config.Defaults() — an explicit reset to the
// documented defaults, not applyDefaults zero-filling. An empty path resolves
// to the default config location, matching config.Save.
func resetConfigTo(scope, path string) error {
	load := func() (config.Config, error) {
		if path == "" {
			return config.Load()
		}
		return config.LoadFrom(path)
	}
	save := func(c config.Config) error {
		if path == "" {
			return config.Save(c)
		}
		return config.SaveTo(path, c)
	}
	switch scope {
	case "", "all":
		return save(config.Defaults())
	case "fields":
		cfg, err := load()
		if err != nil {
			return err
		}
		d := config.Defaults()
		for _, f := range config.Fields() {
			f.Set(&cfg, f.Get(d))
		}
		return save(cfg)
	case "prompt":
		cfg, err := load()
		if err != nil {
			return err
		}
		cfg.ReminderText = config.Defaults().ReminderText
		return save(cfg)
	case "progress":
		cfg, err := load()
		if err != nil {
			return err
		}
		cfg.ProgressReportText = config.Defaults().ProgressReportText
		return save(cfg)
	case "agentmd":
		cfg, err := load()
		if err != nil {
			return err
		}
		cfg.AgentMdText = config.Defaults().AgentMdText
		return save(cfg)
	default:
		return fmt.Errorf("%w %q", errUnknownScope, scope)
	}
}
