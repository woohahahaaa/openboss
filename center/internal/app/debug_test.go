package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// TestDebugEndpoints_restContract pins the REST contract the debug console
// UI consumes: GET /api/debug/events returns {events} with the full
// DebugEvent field set; DELETE clears the backing store and returns {ok:true}.
// Capture is permanent: there is no enable/disable switch and the GET
// response no longer carries an "enabled" flag.
func TestDebugEndpoints_restContract(t *testing.T) {
	l := debuglog.New("")
	ws := wsserver.New(wsserver.Config{DebugLog: l})
	registerDebugHandlers(ws, l)
	srv := httptest.NewServer(ws.Handler())
	defer srv.Close()

	l.Append(debuglog.DebugEvent{
		TS: 123, Direction: "in", Kind: "frame",
		SessionID: "S1", EyeID: "b1", Agent: "opencode", Event: "event.active",
		Type: "session.active.tool",
	})
	l.AppendDecision("opencode", "S2", "remind_sent", "ok")

	res, err := http.Get(srv.URL + "/api/debug/events?limit=10")
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Events []debuglog.DebugEvent `json:"events"`
	}
	if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if len(got.Events) != 2 {
		t.Fatalf("events = %d, want 2", len(got.Events))
	}
	// Newest first: the watchdog decision came after the protocol frame.
	if got.Events[0].Class != debuglog.ClassWatchdog {
		t.Fatalf("newest event class = %q, want %q", got.Events[0].Class, debuglog.ClassWatchdog)
	}
	if got.Events[1].Class != debuglog.ClassProtocol ||
		got.Events[1].Direction != "in" ||
		got.Events[1].SessionID != "S1" ||
		got.Events[1].Type != "session.active.tool" {
		t.Fatalf("protocol event = %+v", got.Events[1])
	}

	// Filtering by class narrows the result set without touching the store.
	res, err = http.Get(srv.URL + "/api/debug/events?class=watchdog")
	if err != nil {
		t.Fatal(err)
	}
	var filt struct {
		Events []debuglog.DebugEvent `json:"events"`
	}
	if err := json.NewDecoder(res.Body).Decode(&filt); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if len(filt.Events) != 1 || filt.Events[0].Class != debuglog.ClassWatchdog {
		t.Fatalf("class=watchdog events = %+v, want one watchdog row", filt.Events)
	}

	// DELETE wipes both the in-memory ring and the on-disk file.
	req, err := http.NewRequest(http.MethodDelete, srv.URL+"/api/debug/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", res.StatusCode)
	}
	if events := l.List(0); len(events) != 0 {
		t.Fatalf("events after delete = %d, want 0", len(events))
	}
}

// TestDebugEndpoints_methodNotAllowed pins that only GET and DELETE are
// accepted on /api/debug/events.
func TestDebugEndpoints_methodNotAllowed(t *testing.T) {
	l := debuglog.New("")
	ws := wsserver.New(wsserver.Config{DebugLog: l})
	registerDebugHandlers(ws, l)
	srv := httptest.NewServer(ws.Handler())
	defer srv.Close()

	res, err := http.Post(srv.URL+"/api/debug/events", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", res.StatusCode)
	}
}

// TestDebugStream_pushesOneEventPerMessage pins the WebSocket stream: each
// pushed message is exactly one DebugEvent JSON object, and both protocol
// and watchdog events flow through the same channel.
func TestDebugStream_pushesOneEventPerMessage(t *testing.T) {
	l := debuglog.New("")
	ws := wsserver.New(wsserver.Config{DebugLog: l})
	registerDebugHandlers(ws, l)
	srv := httptest.NewServer(ws.Handler())
	defer srv.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/api/debug/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// Emit events on a ticker so delivery cannot race the handler's
	// subscribe; read until one protocol and one watchdog event arrive.
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		i := 0
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				i++
				if i%2 == 0 {
					l.AppendDecision("opencode", "S1", "remind_sent", "tick")
				} else {
					l.Append(debuglog.DebugEvent{TS: int64(i), Direction: "in", Kind: "frame", Event: "tick"})
				}
			}
		}
	}()
	seenProtocol, seenWatchdog := false, false
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && !(seenProtocol && seenWatchdog) {
		_ = conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		var ev debuglog.DebugEvent
		if err := conn.ReadJSON(&ev); err == nil {
			if ev.Class == debuglog.ClassProtocol && ev.Event == "tick" {
				seenProtocol = true
			}
			if ev.Class == debuglog.ClassWatchdog {
				seenWatchdog = true
			}
		}
	}
	if !seenProtocol || !seenWatchdog {
		t.Fatalf("seen protocol=%v watchdog=%v, want both true", seenProtocol, seenWatchdog)
	}
}
