// Global monitoring switch endpoints: GET the current on/off state, POST to
// flip it. Backed by the monitor package (persisted at ~/.wogo/monitor.json).
// Flipping the switch only affects Central's quiet-window machinery (poller
// cycle + reminders); EYE connections, event ingestion, the sheet and
// manual session-test sends are unaffected. While the switch is off the
// sheet's activity clock is FROZEN so every displayed age/grace value stops
// moving (the UI keeps polling but the numbers stay put).
package app

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/monitor"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// registerMonitorHandlers wires the global-monitoring endpoints onto the
// central server's mux:
//
//	GET  /api/monitor/state   -> {"enabled":bool}
//	POST /api/monitor/enable  -> {"enabled":true}
//	POST /api/monitor/disable -> {"enabled":false}
func registerMonitorHandlers(ws *wsserver.Server, mon *monitor.Switch, sh *sheet.Sheet) {
	ws.RegisterHandler("/api/monitor/state", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"enabled": mon.Enabled()})
	})
	flip := func(enabled bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			if err := mon.Set(enabled); err != nil {
				http.Error(w, "persist monitor state: "+err.Error(), http.StatusInternalServerError)
				return
			}
			applySheetFreeze(sh, enabled)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"enabled": enabled})
		}
	}
	ws.RegisterHandler("/api/monitor/enable", flip(true))
	ws.RegisterHandler("/api/monitor/disable", flip(false))
}

// applySheetFreeze freezes (disable) or unfreezes (enable) the sheet's
// activity clock so every lastActivityAgo / grace value either stops moving
// or resumes ticking with wall clock.
func applySheetFreeze(sh *sheet.Sheet, enabled bool) {
	if enabled {
		sh.SetNowFn(func() int64 { return time.Now().Unix() })
		return
	}
	frozenAt := time.Now().Unix()
	sh.SetNowFn(func() int64 { return frozenAt })
}
