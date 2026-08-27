// Debug-window endpoints (EYE/Debug.md): opt-in, bounded, sanitized capture of
// inbound EYE/Bridge frames and Central command/result decisions, exposed as
// REST plus a live WebSocket stream for the debug window UI. Everything is
// observational: capture is disabled by default and enabling it never changes
// business handling.
package app

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/central/internal/debuglog"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// registerDebugHandlers wires the debug-window endpoints onto the central
// server's mux:
//
//	GET  /api/debug/events?limit=N -> {"enabled":bool,"events":[...DebugEvent]}
//	POST /api/debug/enable         -> {"enabled":true}
//	POST /api/debug/disable        -> {"enabled":false}
//	WS   /api/debug/stream         -> one DebugEvent JSON object per message
func registerDebugHandlers(ws *wsserver.Server, l *debuglog.Log) {
	ws.RegisterHandler("/api/debug/events", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		limit := 0
		if raw := r.URL.Query().Get("limit"); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n > 0 {
				limit = n
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"enabled": l.Enabled(),
			"events":  l.List(limit),
		})
	})
	ws.RegisterHandler("/api/debug/enable", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		l.Enable()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"enabled":true}`))
	})
	ws.RegisterHandler("/api/debug/disable", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		l.Disable()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"enabled":false}`))
	})
	ws.RegisterHandler("/api/debug/stream", debugStreamHandler(l))
}

// debugStreamHandler upgrades /api/debug/stream to a WebSocket that pushes one
// DebugEvent JSON object per message (subscribe at connect, matching the
// opt-in capture: only events appended while capture is enabled are pushed).
func debugStreamHandler(l *debuglog.Log) http.HandlerFunc {
	upgrader := websocket.Upgrader{
		CheckOrigin: func(*http.Request) bool { return true },
	}
	return func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return // Upgrade already wrote the HTTP error response.
		}
		defer conn.Close()
		ch, unsub := l.Subscribe()
		if ch == nil {
			_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "too many debug subscribers"))
			return
		}
		defer unsub()
		// A background read loop detects client disconnect (and drains any
		// inbound control frames) so the handler exits and releases its
		// subscriber slot even when no further events arrive.
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}()
		for {
			select {
			case ev, ok := <-ch:
				if !ok {
					return
				}
				if err := conn.WriteJSON(ev); err != nil {
					return
				}
			case <-done:
				return
			case <-r.Context().Done():
				return
			}
		}
	}
}
