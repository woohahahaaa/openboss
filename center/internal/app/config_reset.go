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
	"path/filepath"

	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// errUnknownScope marks a reset request whose scope is not one of the known
// values, so the handler can answer 400 instead of 500.
var errUnknownScope = errors.New("unknown scope")

// registerConfigResetHandler wires POST /api/config/reset onto the center
// server's mux. path is the config file to rewrite; an empty path falls back
// to the usual ~/.openboss/config.json location (config.Save semantics).
//
//	POST /api/config/reset {"scope":"fields"|"prompt"|"progress"|"agentmd"|"all"} -> 200 {"ok":true}
//	unknown scope or malformed body                                              -> 400 {"ok":false,"message":...}
//	load/save failure                                                            -> 500 {"ok":false,"message":...}
//
// onReset, when non-nil, is called with the freshly written Config so the
// running reminder queue can hot-reload its template without a restart.
func registerConfigResetHandler(ws *wsserver.Server, path string, onReset func(config.Config)) {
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
		cfg, err := resetConfigTo(req.Scope, path)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, errUnknownScope) {
				status = http.StatusBadRequest
			}
			writeJSONError(w, status, err.Error())
			return
		}
		if onReset != nil {
			onReset(cfg)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
}

// resetConfigTo rewrites the config file at path according to scope and
// returns the resulting effective Config:
//
//	"" or "all":  the whole file becomes config.Defaults(); returns Defaults()
//	"fields":     every numeric field returns to its default; ReminderText
//	              keeps its current value; returns the reloaded Config
//	"prompt":     ReminderText returns to config.Defaults().ReminderText;
//	              numeric fields keep their current values; returns the
//	              reloaded Config
//	"progress":   same idea for ProgressReportText
//	"agentmd":    same idea for AgentMdText
//	other:        errUnknownScope
//
// The defaults come from config.Defaults() — an explicit reset to the
// documented defaults. An empty path resolves to the default config
// location, matching config.Save.
func resetConfigTo(scope, path string) (config.Config, error) {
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
	// defaults returns the documented defaults: the three prompt bodies come
	// from {stateDir}/auto-prompt/ (or the embedded Markdown on disk-miss).
	// stateDir is the dir holding config.json — same dir in production
	// (statepath.DirName) and in tests (a temp dir).
	defaults := func() (config.Config, error) {
		stateDir, stateErr := stateDirFromConfigPath(path)
		if stateErr != nil {
			return config.Config{}, stateErr
		}
		return config.DefaultsFrom(stateDir)
	}
	switch scope {
	case "", "all":
		d, err := defaults()
		if err != nil {
			return config.Config{}, err
		}
		if err := save(d); err != nil {
			return config.Config{}, err
		}
		return d, nil
	case "fields":
		cfg, err := load()
		if err != nil {
			return config.Config{}, err
		}
		d, err := defaults()
		if err != nil {
			return config.Config{}, err
		}
		for _, f := range config.Fields() {
			f.Set(&cfg, f.Get(d))
		}
		if err := save(cfg); err != nil {
			return config.Config{}, err
		}
		return cfg, nil
	case "prompt":
		cfg, err := load()
		if err != nil {
			return config.Config{}, err
		}
		d, err := defaults()
		if err != nil {
			return config.Config{}, err
		}
		cfg.ReminderText = d.ReminderText
		if err := save(cfg); err != nil {
			return config.Config{}, err
		}
		return cfg, nil
	case "progress":
		cfg, err := load()
		if err != nil {
			return config.Config{}, err
		}
		d, err := defaults()
		if err != nil {
			return config.Config{}, err
		}
		cfg.ProgressReportText = d.ProgressReportText
		if err := save(cfg); err != nil {
			return config.Config{}, err
		}
		return cfg, nil
	case "agentmd":
		cfg, err := load()
		if err != nil {
			return config.Config{}, err
		}
		d, err := defaults()
		if err != nil {
			return config.Config{}, err
		}
		cfg.AgentMdText = d.AgentMdText
		if err := save(cfg); err != nil {
			return config.Config{}, err
		}
		return cfg, nil
	case "toolguide":
		cfg, err := load()
		if err != nil {
			return config.Config{}, err
		}
		d, err := defaults()
		if err != nil {
			return config.Config{}, err
		}
		cfg.ToolGuideText = d.ToolGuideText
		if err := save(cfg); err != nil {
			return config.Config{}, err
		}
		return cfg, nil
	default:
		return config.Config{}, fmt.Errorf("%w %q", errUnknownScope, scope)
	}
}

// stateDirFromConfigPath returns the dir that holds the config file at path,
// used to resolve the auto-prompt folder when resetConfigTo is pointed at
// an explicit config path (tests). Returns an error if path can't be made
// absolute.
func stateDirFromConfigPath(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", fmt.Errorf("config: resolve %q: %w", path, err)
	}
	return filepath.Dir(abs), nil
}
