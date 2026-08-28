package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/central/internal/debuglog"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// TestDebugEndpoints_restContract pins the exact REST contract the debug
// window UI consumes: GET /api/debug/events returns {enabled, events} with the
// full DebugEvent field set, and POST enable/disable return {enabled:true} /
// {enabled:false}.
func TestDebugEndpoints_restContract(t *testing.T) {
	l := debuglog.New()
	ws := wsserver.New(wsserver.Config{DebugLog: l})
	registerDebugHandlers(ws, l)
	srv := httptest.NewServer(ws.Handler())
	defer srv.Close()

	res, err := http.Get(srv.URL + "/api/debug/events")
	if err != nil {
		t.Fatal(err)
	}
	var initial struct {
		Enabled bool                  `json:"enabled"`
		Events  []debuglog.DebugEvent `json:"events"`
	}
	if err := json.NewDecoder(res.Body).Decode(&initial); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if initial.Enabled || len(initial.Events) != 0 {
		t.Fatalf("initial = %+v, want disabled + empty", initial)
	}

	res, err = http.Post(srv.URL+"/api/debug/enable", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var en struct{ Enabled bool }
	if err := json.NewDecoder(res.Body).Decode(&en); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if !en.Enabled {
		t.Fatal("enable response must report enabled:true")
	}

	l.Append(debuglog.DebugEvent{
		TS: 123, Direction: "in", Kind: "frame",
		SessionID: "S1", EyeID: "b1", Agent: "opencode", Event: "event.active",
		Type: "session.active.tool",
	})
	res, err = http.Get(srv.URL + "/api/debug/events?limit=5")
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Enabled bool                  `json:"enabled"`
		Events  []debuglog.DebugEvent `json:"events"`
	}
	if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if !got.Enabled || len(got.Events) != 1 {
		t.Fatalf("got = %+v", got)
	}
	ev := got.Events[0]
	if ev.Direction != "in" || ev.Kind != "frame" || ev.SessionID != "S1" ||
		ev.EyeID != "b1" || ev.Agent != "opencode" || ev.Event != "event.active" ||
		ev.Type != "session.active.tool" || ev.Result != "" {
		t.Fatalf("ev = %+v", ev)
	}

	res, err = http.Post(srv.URL+"/api/debug/disable", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var dis struct{ Enabled bool }
	if err := json.NewDecoder(res.Body).Decode(&dis); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if dis.Enabled {
		t.Fatal("disable response must report enabled:false")
	}
	if l.Enabled() {
		t.Fatal("log must be disabled after POST /api/debug/disable")
	}
}

// TestDebugStream_pushesOneEventPerMessage pins the WebSocket stream: each
// pushed message is exactly one DebugEvent JSON object.
func TestDebugStream_pushesOneEventPerMessage(t *testing.T) {
	l := debuglog.New()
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
	// subscribe; read until a frame event arrives.
	l.Enable()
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
				l.Append(debuglog.DebugEvent{TS: int64(i), Direction: "in", Kind: "frame", Event: "tick"})
			}
		}
	}()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		var ev debuglog.DebugEvent
		if err := conn.ReadJSON(&ev); err == nil {
			if ev.Kind != "frame" || ev.Event != "tick" || ev.Direction != "in" {
				t.Fatalf("stream event = %+v", ev)
			}
			return
		}
	}
	t.Fatal("no stream event received")
}
