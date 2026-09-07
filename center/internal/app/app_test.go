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
	"github.com/woohahahaaa/wogo/center/internal/agentregistry"
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/installer"
	"github.com/woohahahaaa/wogo/center/internal/overrides"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/reminderstate"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

func TestStateAndSelectEndpointsExposeExactGroups(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	ws := wsserver.New(wsserver.Config{})
	registerStateHandler(ws, sh, 1_700_000_000_000, newAgentMdStore(), agentregistry.New(filepath.Join(t.TempDir(), "agents.json")))
	registerSelectHandler(ws)
	httpServer := httptest.NewServer(ws.Handler())
	defer httpServer.Close()
	eye, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/eye", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer eye.Close()
	reg := protocol.RegisterDetail{EyeID: "eye-a", EyeInstanceID: "instance-a", EyeProcessId: 321}
	payload, err := json.Marshal(reg)
	if err != nil {
		t.Fatal(err)
	}
	if err := eye.WriteJSON(protocol.EventEnvelope{
		Time: time.Now().UnixMilli(), Host: "host-a", AgentType: "chatgpt",
		Event: protocol.Event{Type: protocol.EventRegister, Detail: payload},
	}); err != nil {
		t.Fatal(err)
	}
	var welcome protocol.Envelope
	if err := eye.ReadJSON(&welcome); err != nil {
		t.Fatal(err)
	}
	localEye, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/eye", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer localEye.Close()
	localPayload, err := json.Marshal(protocol.RegisterDetail{
		GroupingMode: protocol.GroupingModeByProcess, EyeID: "local-stable", EyeInstanceID: "local-connection",
		EyeProcessId: 100,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := localEye.WriteJSON(protocol.EventEnvelope{
		Time: time.Now().UnixMilli(), Host: "local", AgentType: "opencode",
		Event: protocol.Event{Type: protocol.EventRegister, Detail: localPayload},
	}); err != nil {
		t.Fatal(err)
	}
	if err := localEye.ReadJSON(&welcome); err != nil {
		t.Fatal(err)
	}
	remoteEye, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/eye", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer remoteEye.Close()
	remotePayload, err := json.Marshal(protocol.RegisterDetail{
		GroupingMode: protocol.GroupingModeByProcess, EyeID: "remote-stable", EyeInstanceID: "remote-connection",
		EyeProcessId: 200,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := remoteEye.WriteJSON(protocol.EventEnvelope{
		Time: time.Now().UnixMilli(), Host: "host-b", AgentType: "opencode",
		Event: protocol.Event{Type: protocol.EventRegister, Detail: remotePayload},
	}); err != nil {
		t.Fatal(err)
	}
	if err := remoteEye.ReadJSON(&welcome); err != nil {
		t.Fatal(err)
	}
	res, err := http.Get(httpServer.URL + "/api/state")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var state struct {
		Agents map[string]struct {
			SelectedPID  int                            `json:"selectedPID"`
			SelectedEyes []wsserver.EyeSummary          `json:"selectedEyes"`
			Eyes         []wsserver.EyeSummary          `json:"eyes"`
			Groups       []wsserver.RuntimeGroupSummary `json:"groups"`
		} `json:"agents"`
	}
	if err := json.NewDecoder(res.Body).Decode(&state); err != nil {
		t.Fatal(err)
	}
	agent := state.Agents["chatgpt"]
	if agent.SelectedPID != 0 || len(agent.SelectedEyes) != 1 {
		t.Fatalf("state selection = %+v", agent)
	}
	if agent.SelectedEyes[0].GroupID != "host-a" || agent.Eyes[0].HostID != "host-a" || agent.Groups[0].GroupID != "host-a" {
		t.Fatalf("state identity = %+v", agent)
	}
	if agent.Eyes[0].EyeID != "eye-a" || agent.SelectedEyes[0].EyeID != "eye-a" {
		t.Fatalf("state eye IDs = eyes:%+v selected:%+v, want stable eye-a", agent.Eyes, agent.SelectedEyes)
	}
	opencode := state.Agents["opencode"]
	if opencode.SelectedPID != 100 || len(opencode.SelectedEyes) != 1 || opencode.SelectedEyes[0].GroupID != "local" || opencode.SelectedEyes[0].PID != 100 {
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

func TestSelectRouteIsRegisteredOnlyByCenterHandler(t *testing.T) {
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

// TestHandleCommandStopAlias asserts `/wogo stop` and `/wogo p` stop the
// session instead of being parsed as minutes, and push no error.
func TestHandleCommandStopAlias(t *testing.T) {
	for _, args := range []string{"stop", "p"} {
		sh, ov, errCh := newTestSheet(t)
		sh.UpsertActive("S1", nil, protocol.Now())

		handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: args}, sh, ov, 300, errCh)

		n, ok := sh.Find("S1")
		if !ok {
			t.Fatalf("args %q: session missing from sheet", args)
		}
		if n.StoppedAt == 0 {
			t.Fatalf("args %q: session not stopped", args)
		}
		select {
		case msg := <-errCh:
			t.Fatalf("args %q: unexpected error %q", args, msg)
		default:
		}
	}
}

// TestHandleCommandNumericMinutes asserts a numeric /wogo argument sets the
// quiet override and stops the session (stop-style abort: threshold applied,
// monitoring stopped until the next user message revives it).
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
	if n.StoppedAt == 0 {
		t.Fatal("numeric /wogo must stop (stop-style abort)")
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}

func TestHandleCommandNumericStopsOrKeepsSickAndResetsReminderEpisode(t *testing.T) {
	cases := []struct {
		name  string
		state string
		want  string
	}{
		// A stopped session stays stopped (stop-style abort re-stops).
		{name: "stopped stays stopped", state: sheet.StateStopped, want: sheet.StateStopped},
		// An errored session is stopped by the command.
		{name: "error becomes stopped", state: sheet.StateError, want: sheet.StateStopped},
		// A sick session must NOT be downgraded to a normal stopped state: sheet
		// protects sick nodes (abnormal stop) from being promoted to stop.
		{name: "sick stays sick", state: sheet.StateSick, want: sheet.StateSick},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sh, ov, errCh := newTestSheet(t)
			sh.UpsertActive("S1", nil, 1000)
			switch tc.state {
			case sheet.StateStopped:
				sh.Stop("S1", 1100)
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
	if !ok || n.StoppedAt != 0 {
		t.Fatal("invalid /wogo argument must not stop")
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

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: "stop"}, sh, ov, 300, errCh)

	n, ok := sh.Find("S1")
	if !ok || n.StoppedAt != 0 {
		t.Fatal("non-wogo command must not stop")
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}

// TestHandleCommandReturnsAppliedFlag asserts the /wogo command result tells
// the caller whether an abort should be sent to the model: stop/p and numeric
// overrides apply (true), invalid parses and non-wogo commands do not (false).
func TestHandleCommandReturnsAppliedFlag(t *testing.T) {
	cases := []struct {
		name string
		cmd  string
		args string
		want bool
	}{
		{name: "stop alias", cmd: "boss", args: "stop", want: true},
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

func TestHandleActiveKeepsStoppedSessionStoppedForRepeatedAssistantEvents(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Stop("S1", 2000)
	log := NewEventLog()

	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, log, nil, "")
	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, log, nil, "")

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after assistant activity")
	}
	if n.StoppedAt != 2000 {
		t.Fatalf("StoppedAt = %d, want 2000 after repeated assistant activity", n.StoppedAt)
	}
}

func TestHandleActiveRevivesStoppedSessionForUserActivity(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Stop("S1", 2000)

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog(), nil, "")

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after user activity")
	}
	if n.StoppedAt != 0 {
		t.Fatalf("StoppedAt = %d, want 0 after user activity", n.StoppedAt)
	}
}

func TestHandleActiveUserMessageResetsReminderCount(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.IncReminderedCount("S1")

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog(), nil, "")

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

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "openclaw", sh, NewEventLog(), nil, "")
	restoreReminderFromStore(sh, rs)("S1")

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after user activity")
	}
	if n.State != sheet.StateRunning || n.ReminderedCount != 0 {
		t.Fatalf("state=%q reminderCount=%d, want running/0", n.State, n.ReminderedCount)
	}
}

func TestHandleActiveToolCallRevivesAndResetsReminder(t *testing.T) {
	for _, name := range []string{"read_file", "mcp__openboss_eyeshell", "mcp__other__boss"} {
		sh, _, _ := newTestSheet(t)
		sh.UpsertActive("S1", nil, 1000)
		sh.Stop("S1", 2000)
		sh.IncReminderedCount("S1")

		handleActive(protocol.ActivePayload{SessionID: "S1", Tool: true, ToolName: name}, "opencode", sh, NewEventLog(), nil, "")

		n, ok := sh.Find("S1")
		if !ok {
			t.Fatalf("%s: session missing after tool call", name)
		}
		// A real (non-boss) tool call proves the agent resumed work: it
		// resets the reminder episode and revives the stopped session.
		// `mcp__openboss_eyeshell` shares our namespace prefix but the bare
		// tool name is not in the boss family, so it must still revive — this
		// guards against over-stripping the prefix.
		// `mcp__other__boss` is a foreign namespace; it must NOT be treated as
		// our boss tool, so it also revives.
		if n.ReminderedCount != 0 {
			t.Fatalf("%s: ReminderedCount = %d, want 0 after tool call", name, n.ReminderedCount)
		}
		if n.StoppedAt != 0 || n.State != sheet.StateRunning {
			t.Fatalf("%s: tool call must revive stopped session, state=%q stoppedAt=%d", name, n.State, n.StoppedAt)
		}
	}
}

func TestHandleActiveBossToolDoesNotRevive(t *testing.T) {
	for _, name := range []string{
		"boss", "boss_stop", "boss_progress",
		// Codex/ChatGPT reports the unified boss tool as namespace + name
		// concatenated ("mcp__openboss_eye" + "boss"); other MCP hosts may use
		// the "__" separator form. Both must be recognized as the OpenBoss
		// boss tool so its own Pre/PostToolUse hooks never revive the stop.
		"mcp__openboss_eyeboss",
		"mcp__openboss_eyeboss_stop",
		"mcp__openboss_eyeboss_progress",
		"mcp__openboss_eye__boss",
		"mcp__openboss_eye__boss_stop",
		"mcp__openboss_eye__boss_progress",
		// WorkBuddy's MCP server is named "openboss-EYE" (SERVER_INFO.name),
		// so its SDK qualifies tool calls as "mcp__openboss-EYE__boss".
		"mcp__openboss-EYE__boss",
		"mcp__openboss-EYE__boss_stop",
		"mcp__openboss-EYE__boss_progress",
	} {
		sh, _, _ := newTestSheet(t)
		sh.UpsertActive("S1", nil, 1000)
		sh.Stop("S1", 2000)
		sh.IncReminderedCount("S1")

		handleActive(protocol.ActivePayload{SessionID: "S1", Tool: true, ToolName: name}, "opencode", sh, NewEventLog(), nil, "")

		n, _ := sh.Find("S1")
		// An OpenBoss tool reports on the monitoring itself, not on resumed
		// work: the stopped session stays stopped, only the reminder episode
		// is reset.
		if n.ReminderedCount != 0 {
			t.Fatalf("%s: ReminderedCount = %d, want 0", name, n.ReminderedCount)
		}
		if n.StoppedAt == 0 || n.State == sheet.StateRunning {
			t.Fatalf("%s: boss tool must not revive, state=%q stoppedAt=%d", name, n.State, n.StoppedAt)
		}
	}
}

func TestHandleActivePlainTextTouchesNeither(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Stop("S1", 2000)
	sh.IncReminderedCount("S1")

	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, NewEventLog(), nil, "")

	n, _ := sh.Find("S1")
	if n.StoppedAt != 2000 || n.ReminderedCount != 1 {
		t.Fatalf("plain text state = stopped:%d reminders:%d, want stopped:2000 reminders:1",
			n.StoppedAt, n.ReminderedCount)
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

func TestHandleActiveUserMessageRecordsActivityResetElapsed(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	dl := debuglog.New("")
	sh.UpsertActive("S1", nil, protocol.Now())
	sh.SetLastActivityAt("S1", time.Now().Unix()-133)

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog(), dl, "")

	var reset *debuglog.DebugEvent
	for _, e := range dl.List(0) {
		ee := e
		if e.Type == debuglog.TypeActivityReset {
			reset = &ee
			break
		}
	}
	if reset == nil {
		t.Fatal("no activity_reset decision recorded")
	}
	if !strings.Contains(reset.Detail, "2分13秒") {
		t.Fatalf("reset detail = %q, want the pre-reset elapsed 2分13秒", reset.Detail)
	}
	if reset.SessionID != "S1" || reset.Agent != "opencode" {
		t.Fatalf("reset attribution = %+v, want S1/opencode", reset)
	}
}

func TestHandleActiveFirstMessageSkipsActivityReset(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	dl := debuglog.New("")

	// First user message: no pre-existing clock to reset from.
	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog(), dl, "")

	for _, e := range dl.List(0) {
		if e.Type == debuglog.TypeActivityReset {
			t.Fatalf("unexpected activity_reset on first message: %+v", e)
		}
	}
}
