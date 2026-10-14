// Config-reset endpoint: POST /api/config/reset restores a subset of the
// configuration to the documented defaults and answers {"ok":true}. The scope
// selects what is reset — "fields" (all numeric settings), "prompt" / the
// other prompt scopes, or "all" — backing the "恢复默认" buttons in the
// settings UI.
//
// Prompt scopes restore the RELEASE default: they delete the optional
// ~/.openboss/auto-prompt/*.md override so the embedded (compiled-in) body
// takes over, and save the embedded body on the config so nothing pins the
// stale copy. The endpoint only rewrites the config file and removes those
// override files; no other state of the running process is touched and the
// /api/config GET/POST behavior is unchanged.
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
//	POST /api/config/reset {"scope":"fields"|"prompt"|"progress"|"merged"|"agentmd"|"toolguide"|"all"} -> 200 {"ok":true}
//	unknown scope or malformed body                                                                   -> 400 {"ok":false,"message":...}
//	load/save failure                                                                                 -> 500 {"ok":false,"message":...}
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
//	"" or "all":  the whole file becomes config.Defaults() with every prompt
//	              override removed; returns the reloaded Config
//	"fields":     every numeric field returns to its default; the prompt
//	              bodies keep their current values; returns the reloaded Config
//	"prompt":     ReminderText returns to the embedded release default (the
//	              auto-prompt override file is deleted); numeric fields keep
//	              their current values; returns the reloaded Config
//	"progress":   same idea for ProgressReportText
//	"merged":     same idea for MergedReminderText
//	"agentmd":    same idea for AgentMdText
//	"toolguide":  same idea for ToolGuideText
//	other:        errUnknownScope
//
// An empty path resolves to the default config location, matching
// config.Save.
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
	// stateDir is the dir holding config.json — same dir in production
	// (statepath.DirName) and in tests (a temp dir). It is where the optional
	// auto-prompt overrides live.
	stateDir := func() (string, error) {
		return stateDirFromConfigPath(path)
	}
	// removePrompt drops the on-disk auto-prompt override for one Config
	// field so the embedded (release) default takes over again. This is what
	// makes "恢复默认" restore the shipped body instead of whatever stale
	// copy an old install seeded.
	removePrompt := func(field string) error {
		dir, stateErr := stateDir()
		if stateErr != nil {
			return stateErr
		}
		return config.RemoveAutoPrompt(dir, field)
	}
	// defaults returns the documented defaults. The prompt bodies come from
	// the embedded Markdown unless an auto-prompt override exists on disk —
	// callers that want the release bodies drop the override first.
	defaults := func() (config.Config, error) {
		dir, stateErr := stateDir()
		if stateErr != nil {
			return config.Config{}, stateErr
		}
		return config.DefaultsFrom(dir)
	}
	// restorePrompt is the shared body of the prompt scopes: delete the
	// on-disk override, then pin the embedded body on the in-memory config.
	// save() omits a field that equals the default, so config.json does not
	// keep a stale override around.
	restorePrompt := func(field, embedded string) (config.Config, error) {
		if err := removePrompt(field); err != nil {
			return config.Config{}, err
		}
		cfg, err := load()
		if err != nil {
			return config.Config{}, err
		}
		switch field {
		case "ReminderText":
			cfg.ReminderText = embedded
		case "ProgressReportText":
			cfg.ProgressReportText = embedded
		case "MergedReminderText":
			cfg.MergedReminderText = embedded
		case "AgentMdText":
			cfg.AgentMdText = embedded
		case "ToolGuideText":
			cfg.ToolGuideText = embedded
		}
		if err := save(cfg); err != nil {
			return config.Config{}, err
		}
		return cfg, nil
	}
	switch scope {
	case "", "all":
		// Every prompt body returns to the embedded default: drop the
		// on-disk overrides first, then write the (now embedded) defaults.
		for _, field := range []string{"ReminderText", "ProgressReportText", "MergedReminderText", "AgentMdText", "ToolGuideText"} {
			if err := removePrompt(field); err != nil {
				return config.Config{}, err
			}
		}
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
		return restorePrompt("ReminderText", config.EmbeddedReminderText())
	case "progress":
		return restorePrompt("ProgressReportText", config.EmbeddedProgressReportText())
	case "merged":
		return restorePrompt("MergedReminderText", config.EmbeddedMergedReminderText())
	case "agentmd":
		return restorePrompt("AgentMdText", config.EmbeddedAgentMdText())
	case "toolguide":
		return restorePrompt("ToolGuideText", config.EmbeddedToolGuideText())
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
