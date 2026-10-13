package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/monitor"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// TestMonitorEndpoints_restContract pins the REST contract the settings UI
// consumes for the global monitoring switch: GET /api/monitor/state returns
// {enabled}, POST enable/disable flip it and report the new state.
func TestMonitorEndpoints_restContract(t *testing.T) {
	mon := monitor.New(filepath.Join(t.TempDir(), "monitor.json"))
	ws := wsserver.New(wsserver.Config{})
	sh, _, _ := newTestSheet(t)
	registerMonitorHandlers(ws, mon, sh)
	srv := httptest.NewServer(ws.Handler())
	defer srv.Close()

	// Default is on.
	res, err := http.Get(srv.URL + "/api/monitor/state")
	if err != nil {
		t.Fatal(err)
	}
	var st struct{ Enabled bool }
	if err := json.NewDecoder(res.Body).Decode(&st); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if !st.Enabled {
		t.Fatal("initial state must be enabled (default)")
	}

	res, err = http.Post(srv.URL+"/api/monitor/disable", "application/json", nil)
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
	if mon.Enabled() {
		t.Fatal("switch must be off after disable")
	}

	res, err = http.Post(srv.URL+"/api/monitor/enable", "application/json", nil)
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

	// Wrong methods are rejected.
	for _, m := range []string{http.MethodDelete, http.MethodPut} {
		req, _ := http.NewRequest(m, srv.URL+"/api/monitor/enable", nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("%s /api/monitor/enable = %d, want 405", m, resp.StatusCode)
		}
	}
}

// TestMonitorDisablePinsSheetClock pins the remaining freeze semantics: while
// the switch is off the sheet's own clock stops (timestamp helpers that
// default to it, e.g. Stop(id, 0), stamp the frozen instant); enabling
// resumes wall-clock ticking. Displayed idle ages are derived client-side
// from lastWorkingAt, so they are no longer part of the snapshot.
// TestMonitorDisablePinsSheetClock pins the sheet clock itself: while the
// global monitor is off the sheet's wall-clock source is frozen, so every
// timestamp the sheet stamps (here: the birth clock of a fresh row) stops
// moving and resumes after the switch is turned back on. Go writes no state,
// so the clock is observed through the one field Go still stamps at creation.
func TestMonitorDisablePinsSheetClock(t *testing.T) {
	mon := monitor.New(filepath.Join(t.TempDir(), "monitor.json"))
	ws := wsserver.New(wsserver.Config{})
	sh, _, _ := newTestSheet(t)
	registerMonitorHandlers(ws, mon, sh)
	srv := httptest.NewServer(ws.Handler())
	defer srv.Close()

	// Probe rows: a fresh EnsureNodeForHost stamps the sheet's current clock.
	probe := func(id string) int64 {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		n, ok := sh.Find(id)
		if !ok {
			t.Fatalf("probe row %s missing", id)
		}
		return n.LastValidAt
	}

	res, err := http.Post(srv.URL+"/api/monitor/disable", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	pinned := probe("probe-a")
	if pinned <= 0 {
		t.Fatal("stop did not stamp a timestamp")
	}

	time.Sleep(1100 * time.Millisecond)
	if again := probe("probe-b"); again != pinned {
		t.Fatalf("sheet clock moved while monitor off: %d -> %d, want pinned", pinned, again)
	}

	res, err = http.Post(srv.URL+"/api/monitor/enable", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	time.Sleep(1100 * time.Millisecond)
	if resumed := probe("probe-c"); resumed <= pinned {
		t.Fatalf("sheet clock did not resume after enable: %d -> %d", pinned, resumed)
	}
}
