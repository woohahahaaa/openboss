// Debug-window endpoints (EYE/Debug.md): always-on, bounded, sanitized
// capture of EYE↔Center protocol traffic and Center watchdog decisions,
// exposed as REST plus a live WebSocket stream for the debug console UI.
// Capture is permanent; there is no enable/disable switch. Filtering is
// purely a read-side concern so the same store serves the live console,
// a watchdog-only view, and a per-session drilldown without any extra
// configuration.
package app

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// registerDebugHandlers wires the debug-window endpoints onto the center
// server's mux:
//
//	GET  /api/debug/events?limit=N&class=...&agent=...&sessionID=... -> {"events":[...]}
//	GET  /api/debug/history?before=N&limit=M                         -> {"events":[...],"hasMore":bool}
//	DELETE /api/debug/events                                         -> {"ok":true}
//	WS    /api/debug/stream                                          -> one DebugEvent JSON per message
func registerDebugHandlers(ws *wsserver.Server, l *debuglog.Log) {
	ws.RegisterHandler("/api/debug/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method {
		case http.MethodGet:
			limit := 0
			if raw := r.URL.Query().Get("limit"); raw != "" {
				if n, err := strconv.Atoi(raw); err == nil && n > 0 {
					limit = n
				}
			}
			filt := debuglog.Filter{
				Class:     r.URL.Query().Get("class"),
				Agent:     r.URL.Query().Get("agent"),
				SessionID: r.URL.Query().Get("sessionID"),
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"events": l.ListFiltered(filt, limit),
			})
		case http.MethodDelete:
			l.Clear()
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	// history pages the persisted JSONL file directly (newest first,
	// id < before, exclusive) so the console can lazy-load beyond the
	// in-memory ring's newest-3000 window.
	ws.RegisterHandler("/api/debug/history", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		limit := 200
		if raw := r.URL.Query().Get("limit"); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n > 0 {
				limit = n
			}
		}
		if limit > maxHistoryPage {
			limit = maxHistoryPage
		}
		var before int64
		if raw := r.URL.Query().Get("before"); raw != "" {
			if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 {
				before = n
			}
		}
		events, hasMore := l.PageFromDisk(before, limit)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"events":  events,
			"hasMore": hasMore,
		})
	})
	ws.RegisterHandler("/api/debug/stream", debugStreamHandler(l))
}

// maxHistoryPage caps one /api/debug/history response.
const maxHistoryPage = 1000

// debugStreamHandler upgrades /api/debug/stream to a WebSocket that pushes
// one DebugEvent JSON object per message. Capture is permanent, so the
// stream is live from the moment the client connects.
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
