package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/central/internal/installer"
	"github.com/woohahahaaa/wogo/central/internal/overrides"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
	"github.com/woohahahaaa/wogo/central/internal/reminderstate"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

func TestStateAndSelectEndpointsExposeExactGroups(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	ws := wsserver.New(wsserver.Config{})
	registerStateHandler(ws, sh)
	registerSelectHandler(ws)
	httpServer := httptest.NewServer(ws.Handler())
	defer httpServer.Close()
	bridge, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/bridge", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()
	reg := protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", BridgeID: "bridge-a", BridgeInstanceID: "instance-a", BridgeProcessId: 321}
	payload, err := json.Marshal(reg)
	if err != nil {
		t.Fatal(err)
	}
	if err := bridge.WriteJSON(protocol.Envelope{Type: protocol.FrameRegister, TS: protocol.Now(), Payload: payload}); err != nil {
		t.Fatal(err)
	}
	var welcome protocol.Envelope
	if err := bridge.ReadJSON(&welcome); err != nil {
		t.Fatal(err)
	}
	localBridge, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/bridge", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer localBridge.Close()
	localPayload, err := json.Marshal(protocol.RegisterPayload{
		Agent: "opencode", HostID: "local", BridgeID: "local-stable", BridgeInstanceID: "local-connection",
		BridgeProcessId: 100,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := localBridge.WriteJSON(protocol.Envelope{Type: protocol.FrameRegister, TS: protocol.Now(), Payload: localPayload}); err != nil {
		t.Fatal(err)
	}
	if err := localBridge.ReadJSON(&welcome); err != nil {
		t.Fatal(err)
	}
	remoteBridge, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/bridge", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer remoteBridge.Close()
	remotePayload, err := json.Marshal(protocol.RegisterPayload{
		Agent: "opencode", HostID: "host-b", BridgeID: "remote-stable", BridgeInstanceID: "remote-connection",
		BridgeProcessId: 200,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := remoteBridge.WriteJSON(protocol.Envelope{Type: protocol.FrameRegister, TS: protocol.Now(), Payload: remotePayload}); err != nil {
		t.Fatal(err)
	}
	if err := remoteBridge.ReadJSON(&welcome); err != nil {
		t.Fatal(err)
	}
	res, err := http.Get(httpServer.URL + "/api/state")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var state struct {
		Agents map[string]struct {
			SelectedPID     int                            `json:"selectedPID"`
			SelectedBridges []wsserver.BridgeSummary       `json:"selectedBridges"`
			Bridges         []wsserver.BridgeSummary       `json:"bridges"`
			Groups          []wsserver.RuntimeGroupSummary `json:"groups"`
		} `json:"agents"`
	}
	if err := json.NewDecoder(res.Body).Decode(&state); err != nil {
		t.Fatal(err)
	}
	agent := state.Agents["chatgpt"]
	if agent.SelectedPID != 0 || len(agent.SelectedBridges) != 1 {
		t.Fatalf("state selection = %+v", agent)
	}
	if agent.SelectedBridges[0].GroupID != "host-a" || agent.Bridges[0].HostID != "host-a" || agent.Groups[0].GroupID != "host-a" {
		t.Fatalf("state identity = %+v", agent)
	}
	if agent.Bridges[0].BridgeID != "bridge-a" || agent.SelectedBridges[0].BridgeID != "bridge-a" {
		t.Fatalf("state bridge IDs = bridges:%+v selected:%+v, want stable bridge-a", agent.Bridges, agent.SelectedBridges)
	}
	opencode := state.Agents["opencode"]
	if opencode.SelectedPID != 100 || len(opencode.SelectedBridges) != 1 || opencode.SelectedBridges[0].GroupID != "local" || opencode.SelectedBridges[0].PID != 100 {
		t.Fatalf("opencode selected runtime = %+v, want deterministic local process 100", opencode)
	}
	selectRes, err := http.Post(httpServer.URL+"/api/select", "application/json", bytes.NewBufferString(`{"agent":"chatgpt","location":"lan","pid":321}`))
	if err != nil {
		t.Fatal(err)
	}
	selectRes.Body.Close()
	if selectRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("generic lan status = %d", selectRes.StatusCode)
	}
}

func TestSelectRouteIsRegisteredOnlyByCentralHandler(t *testing.T) {
	source, err := os.ReadFile("app.go")
	if err != nil {
		t.Fatal(err)
	}

	sourceText := string(source)
	if got := strings.Count(sourceText, `ws.RegisterHandler("/api/select"`); got != 1 {
		t.Fatalf("/api/select registrations = %d, want 1", got)
	}
}

func newTestSheet(t *testing.T) (*sheet.Sheet, *overrides.Store, chan string) {
	t.Helper()
	ov, err := overrides.New(filepath.Join(t.TempDir(), "quiet.json"))
	if err != nil {
		t.Fatalf("overrides.New: %v", err)
	}
	sh := sheet.New(5, ov)
	return sh, ov, make(chan string, 8)
}

// TestHandleCommandPauseAlias asserts `/wogo pause` and `/wogo p` pause the
// session instead of being parsed as minutes, and push no error.
func TestHandleCommandPauseAlias(t *testing.T) {
	for _, args := range []string{"pause", "p"} {
		sh, ov, errCh := newTestSheet(t)
		sh.UpsertActive("S1", nil, protocol.Now())

		handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: args}, sh, ov, 300, errCh)

		n, ok := sh.Find("S1")
		if !ok {
			t.Fatalf("args %q: session missing from sheet", args)
		}
		if n.PausedAt == 0 {
			t.Fatalf("args %q: session not paused", args)
		}
		select {
		case msg := <-errCh:
			t.Fatalf("args %q: unexpected error %q", args, msg)
		default:
		}
	}
}

// TestHandleCommandNumericMinutes asserts a numeric /wogo argument sets the
// quiet override and pauses the session (pause-style abort: threshold applied,
// monitoring paused until the next user message revives it).
func TestHandleCommandNumericMinutes(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "30"}, sh, ov, 300, errCh)

	if secs, ok := ov.Lookup("S1"); !ok || secs != 1800 {
		t.Fatalf("override = %d, %v; want 1800, true", secs, ok)
	}
	n, ok := sh.Find("S1")
	if !ok || n.QuietSeconds != 1800 {
		t.Fatalf("QuietSeconds = %d, ok=%v; want 1800, true", n.QuietSeconds, ok)
	}
	if n.PausedAt == 0 {
		t.Fatal("numeric /wogo must pause (pause-style abort)")
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}

func TestHandleCommandNumericPausesOrKeepsSickAndResetsReminderEpisode(t *testing.T) {
	cases := []struct {
		name  string
		state string
		want  string
	}{
		// A paused session stays paused (pause-style abort re-pauses).
		{name: "paused stays paused", state: sheet.StatePaused, want: sheet.StatePaused},
		// An errored session is paused by the command.
		{name: "error becomes paused", state: sheet.StateError, want: sheet.StatePaused},
		// A sick session must NOT be downgraded to a normal paused state: sheet
		// protects sick nodes (abnormal stop) from being promoted to pause.
		{name: "sick stays sick", state: sheet.StateSick, want: sheet.StateSick},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sh, ov, errCh := newTestSheet(t)
			sh.UpsertActive("S1", nil, 1000)
			switch tc.state {
			case sheet.StatePaused:
				sh.Pause("S1", 1100)
			case sheet.StateError:
				sh.MarkInactivityError("S1")
			case sheet.StateSick:
				sh.MarkSick("S1", 1100)
			}
			sh.IncReminderedCount("S1")

			handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "30"}, sh, ov, 300, errCh)

			n, _ := sh.Find("S1")
			if n.State != tc.want {
				t.Fatalf("state=%q, want %q", n.State, tc.want)
			}
			if n.ReminderedCount != 0 {
				t.Fatalf("ReminderedCount=%d, want 0", n.ReminderedCount)
			}
		})
	}
}

// TestHandleCommandDefaultClearsOverride asserts that setting a session's quiet
// threshold equal to the system default removes its override entry instead of
// writing a redundant one, so the session inherits the default.
func TestHandleCommandDefaultClearsOverride(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "30"}, sh, ov, 300, errCh)
	if _, ok := ov.Lookup("S1"); !ok {
		t.Fatal("expected seeded override to exist")
	}

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "5"}, sh, ov, 300, errCh)
	if _, ok := ov.Lookup("S1"); ok {
		t.Fatal("override equal to default must be removed")
	}
	if n, ok := sh.Find("S1"); !ok || n.QuietSeconds != 300 {
		t.Fatalf("QuietSeconds = %d, ok=%v; want 300, true", n.QuietSeconds, ok)
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}
func TestHandleCommandInvalidMinutes(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "abc"}, sh, ov, 300, errCh)

	n, ok := sh.Find("S1")
	if !ok || n.PausedAt != 0 {
		t.Fatal("invalid /wogo argument must not pause")
	}
	select {
	case <-errCh:
	default:
		t.Fatal("invalid /wogo argument must push an error")
	}
}

// TestHandleCommandRejectsLegacyWogo asserts legacy /wogo commands are
// ignored entirely.
func TestHandleCommandRejectsLegacyWogo(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: "pause"}, sh, ov, 300, errCh)

	n, ok := sh.Find("S1")
	if !ok || n.PausedAt != 0 {
		t.Fatal("non-wogo command must not pause")
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}

// TestHandleCommandReturnsAppliedFlag asserts the /wogo command result tells
// the caller whether an abort should be sent to the model: pause/p and numeric
// overrides apply (true), invalid parses and non-wogo commands do not (false).
func TestHandleCommandReturnsAppliedFlag(t *testing.T) {
	cases := []struct {
		name string
		cmd  string
		args string
		want bool
	}{
		{name: "pause alias", cmd: "boss", args: "pause", want: true},
		{name: "p alias", cmd: "boss", args: "p", want: true},
		{name: "numeric", cmd: "boss", args: "30", want: true},
		{name: "invalid", cmd: "boss", args: "abc", want: false},
		{name: "non-wogo", cmd: "other", args: "30", want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sh, ov, errCh := newTestSheet(t)
			sh.UpsertActive("S1", nil, protocol.Now())
			got := handleCommand(protocol.CommandPayload{SessionID: "S1", Command: tc.cmd, Args: tc.args}, sh, ov, 300, errCh)
			if got != tc.want {
				t.Fatalf("handleCommand(%s, %q) = %v, want %v", tc.cmd, tc.args, got, tc.want)
			}
		})
	}
}

func TestHandleActiveKeepsPausedSessionPausedForRepeatedAssistantEvents(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Pause("S1", 2000)
	log := NewEventLog()

	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, log)
	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, log)

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after assistant activity")
	}
	if n.PausedAt != 2000 {
		t.Fatalf("PausedAt = %d, want 2000 after repeated assistant activity", n.PausedAt)
	}
}

func TestHandleActiveRevivesPausedSessionForUserActivity(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Pause("S1", 2000)

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog())

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after user activity")
	}
	if n.PausedAt != 0 {
		t.Fatalf("PausedAt = %d, want 0 after user activity", n.PausedAt)
	}
}

func TestHandleActiveUserMessageResetsReminderCount(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.IncReminderedCount("S1")

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog())

	n, _ := sh.Find("S1")
	if n.ReminderedCount != 0 {
		t.Fatalf("ReminderedCount = %d, want 0 after user message", n.ReminderedCount)
	}
}

func TestUserMessageWinsOverRestartReminderRestore(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	rs, err := reminderstate.New(filepath.Join(t.TempDir(), reminderstate.FileName))
	if err != nil {
		t.Fatalf("reminderstate.New: %v", err)
	}
	if err := rs.Set("S1", 1000, 2); err != nil {
		t.Fatalf("reminderstate.Set: %v", err)
	}
	sh.SetReminderSink(func(id string, lastRemindedAt int64, count int) {
		if err := rs.Set(id, lastRemindedAt, count); err != nil {
			t.Fatalf("reminderstate.Set from sink: %v", err)
		}
	})

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "openclaw", sh, NewEventLog())
	restoreReminderFromStore(sh, rs)("S1")

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after user activity")
	}
	if n.State != sheet.StateRunning || n.ReminderedCount != 0 {
		t.Fatalf("state=%q reminderCount=%d, want running/0", n.State, n.ReminderedCount)
	}
}

func TestHandleActiveToolCallResetsReminderButDoesNotRevive(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Pause("S1", 2000)
	sh.IncReminderedCount("S1")

	handleActive(protocol.ActivePayload{SessionID: "S1", Tool: true}, "opencode", sh, NewEventLog())

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after tool call")
	}
	// Tool call resets the reminder episode...
	if n.ReminderedCount != 0 {
		t.Fatalf("ReminderedCount = %d, want 0 after tool call", n.ReminderedCount)
	}
	// ...but must NOT revive a paused session: only user messages do.
	if n.PausedAt != 2000 {
		t.Fatalf("PausedAt = %d, want 2000 (tool call must not revive)", n.PausedAt)
	}
	if n.LastValidAt != 1000 {
		t.Fatalf("LastValidAt = %d, want 1000 (tool call must not reset inactivity)", n.LastValidAt)
	}
}

func TestHandleActivePlainTextTouchesNeither(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Pause("S1", 2000)
	sh.IncReminderedCount("S1")

	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, NewEventLog())

	n, _ := sh.Find("S1")
	if n.PausedAt != 2000 || n.ReminderedCount != 1 {
		t.Fatalf("plain text state = paused:%d reminders:%d, want paused:2000 reminders:1",
			n.PausedAt, n.ReminderedCount)
	}
	if n.LastValidAt != 1000 {
		t.Fatalf("LastValidAt = %d, want 1000 (plain text must not reset inactivity)", n.LastValidAt)
	}
}

// fakeProcessRunner records terminate/wait/kill/spawn calls and returns
// canned results, so the controlProcess kill/restart flows can be asserted
// without touching real processes.
type fakeProcessRunner struct {
	terminated     []int
	killed         []int
	spawned        [][]string
	aliveAfterWait bool
	termErr        error
	killErr        error
	spawnErr       error
}

func (f *fakeProcessRunner) build() installer.Runner {
	return installer.Runner{
		Terminate: func(pid int) error {
			f.terminated = append(f.terminated, pid)
			return f.termErr
		},
		WaitTerminated: func(pid int, _ time.Duration) (bool, error) {
			return f.aliveAfterWait, nil
		},
		Kill: func(pid int) error {
			f.killed = append(f.killed, pid)
			return f.killErr
		},
		Spawn: func(name string, args ...string) error {
			f.spawned = append(f.spawned, append([]string{name}, args...))
			return f.spawnErr
		},
	}
}

// TestControlProcessRejectsForeignPID asserts a PID not owned by the agent is
// rejected without touching the runner.
func TestControlProcessRejectsForeignPID(t *testing.T) {
	f := &fakeProcessRunner{}
	out := controlProcess(
		[]wsserver.ProcessSummary{{PID: 1001}},
		9999, "kill", f.build(),
		func(int) (string, error) { return "", nil },
	)
	if out.Status != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", out.Status)
	}
	if len(f.terminated) != 0 {
		t.Fatalf("Terminate called for foreign pid: %v", f.terminated)
	}
}

// TestControlProcessKill asserts kill terminates and does not escalate to
// SIGKILL when the process dies within the grace window.
func TestControlProcessKill(t *testing.T) {
	f := &fakeProcessRunner{aliveAfterWait: false}
	out := controlProcess(
		[]wsserver.ProcessSummary{{PID: 1001}},
		1001, "kill", f.build(),
		func(int) (string, error) { return "", nil },
	)
	if out.Status != http.StatusOK || !out.OK {
		t.Fatalf("kill outcome = %+v, want ok", out)
	}
	if len(f.terminated) != 1 || f.terminated[0] != 1001 {
		t.Fatalf("terminated = %v, want [1001]", f.terminated)
	}
	if len(f.killed) != 0 {
		t.Fatalf("killed = %v, want none (exited within grace)", f.killed)
	}
}

// TestControlProcessKillEscalates asserts kill escalates to SIGKILL when the
// process is still alive after the grace window.
func TestControlProcessKillEscalates(t *testing.T) {
	f := &fakeProcessRunner{aliveAfterWait: true}
	out := controlProcess(
		[]wsserver.ProcessSummary{{PID: 1001}},
		1001, "kill", f.build(),
		func(int) (string, error) { return "", nil },
	)
	if out.Status != http.StatusOK || !out.OK {
		t.Fatalf("kill outcome = %+v, want ok", out)
	}
	if len(f.killed) != 1 || f.killed[0] != 1001 {
		t.Fatalf("killed = %v, want [1001] after grace escalation", f.killed)
	}
}

// TestControlProcessRestart asserts restart terminates and respawns the
// original command line.
func TestControlProcessRestart(t *testing.T) {
	f := &fakeProcessRunner{aliveAfterWait: false}
	out := controlProcess(
		[]wsserver.ProcessSummary{{PID: 1001}},
		1001, "restart", f.build(),
		func(int) (string, error) { return "/usr/local/bin/opencode serve --port 61451", nil },
	)
	if out.Status != http.StatusOK || !out.OK {
		t.Fatalf("restart outcome = %+v, want ok", out)
	}
	if len(f.spawned) != 1 {
		t.Fatalf("spawned = %v, want one respawn", f.spawned)
	}
	want := []string{"/usr/local/bin/opencode", "serve", "--port", "61451"}
	if len(f.spawned[0]) != len(want) {
		t.Fatalf("spawn args = %v, want %v", f.spawned[0], want)
	}
	for i := range want {
		if f.spawned[0][i] != want[i] {
			t.Fatalf("spawn args = %v, want %v", f.spawned[0], want)
		}
	}
}
