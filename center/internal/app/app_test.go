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
	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/agentregistry"
	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/installer"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/overrides"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/reminderstate"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

func TestStateAndSelectEndpointsExposeExactGroups(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	ws := wsserver.New(wsserver.Config{})
	registerStateHandler(ws, sh, 1_700_000_000_000, newAgentMdStore(), agentregistry.New(filepath.Join(t.TempDir(), "agents.json")), "", func() (string, string) {
		return config.DefaultProgressDisplayStates, config.DefaultQuietCountdownHiddenStates
	}, func(string, ...interface{}) {})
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

// seedActive replaced the deleted activity writer in fixtures: it wires the
// node chain through the live state-neutral observer and stamps the activity
// clock (the observer itself never moves it).
func seedActive(sh *sheet.Sheet, id string, ancestors []string, now int64) *sheet.Node {
	return seedActiveFor(sh, "", id, ancestors, now)
}

// seedActiveFor is seedActive with the reporting agent recorded.
func seedActiveFor(sh *sheet.Sheet, agent, id string, ancestors []string, now int64) *sheet.Node {
	n := sh.EnsureNodeForHost(agent, "", id, ancestors)
	if n == nil {
		return nil
	}
	sh.SetLastActivityAt(id, now)
	for _, a := range ancestors {
		if a == "" || a == id {
			break
		}
		sh.SetLastActivityAt(a, now)
	}
	return n
}

// stampCanvasState stamps a canvas-written lifecycle tuple on a row: the state
// label and its colour belong to the drawn flow, so a fixture that wants a
// labelled row applies the same fields a canvas write node would (Go declares
// no state name and writes none; the row carries no class).
func stampCanvasState(sh *sheet.Sheet, id, state, color string) {
	n, ok := sh.Find(id)
	if !ok {
		return
	}
	n.State = state
	n.StateColor = color
}

// stopRowCanvasWrite stamps the canvas 停止写入值 fields on a row: state
// "stopped" + its colour + the EndAt anchor + the freezing countdown.
func stopRowCanvasWrite(sh *sheet.Sheet, id string, endAt int64) {
	n, ok := sh.Find(id)
	if !ok {
		return
	}
	stampCanvasState(sh, id, "stopped", "#f07900")
	n.EndAt = endAt
	n.Freezing = 5
}

// bossStopViaSheet is the minimal stopSession stub for handleCommand plumbing
// tests: it stands in for the drawn canvas's boss-stop write — Go itself never
// writes a lifecycle field any more (the real write is the canvas's 停止写入值,
// covered end-to-end by the builtin-flow tests in internal/topologystore). Here
// the dispatch only has to land something the plumbing assertion can see.
func bossStopViaSheet(sh *sheet.Sheet) func(string) {
	return func(id string) {
		stopRowCanvasWrite(sh, id, protocol.Now())
	}
}

// TestHandleCommandStopAlias asserts `/wogo stop` and `/wogo p` stop the
// session instead of being parsed as minutes, and push no error.
func TestHandleCommandStopAlias(t *testing.T) {
	for _, args := range []string{"stop", "p"} {
		sh, ov, errCh := newTestSheet(t)
		seedActive(sh, "S1", nil, protocol.Now())

		handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: args}, sh, ov, 300, errCh, bossStopViaSheet(sh))

		n, ok := sh.Find("S1")
		if !ok {
			t.Fatalf("args %q: session missing from sheet", args)
		}
		if n.EndAt == 0 {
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
	seedActive(sh, "S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "30"}, sh, ov, 300, errCh, bossStopViaSheet(sh))

	if secs, ok := ov.Lookup("S1"); !ok || secs != 1800 {
		t.Fatalf("override = %d, %v; want 1800, true", secs, ok)
	}
	n, ok := sh.Find("S1")
	if !ok || n.QuietSeconds != 1800 {
		t.Fatalf("QuietSeconds = %d, ok=%v; want 1800, true", n.QuietSeconds, ok)
	}
	if n.EndAt == 0 {
		t.Fatal("numeric /wogo must stop (stop-style abort)")
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}

// TestHandleCommandNumericRunsCanvasBossStopAndResetsReminderEpisode: a
// numeric /boss argument dispatches the canvas boss-stop event, so the drawn
// flow's stop policy decides (a sick session keeps its abnormal reason; a
// stopped or errored one is normalized to stopped), and Center's own
// bookkeeping (reminder-episode reset) still runs.
func TestHandleCommandNumericRunsCanvasBossStopAndResetsReminderEpisode(t *testing.T) {
	cases := []struct {
		name  string
		state string
		want  string
	}{
		// A stopped session stays stopped (stop-style abort re-stops).
		{name: "stopped stays stopped", state: "stopped", want: "stopped"},
		// An errored session is stopped by the command.
		{name: "error becomes stopped", state: "system_error", want: "stopped"},
		// A sick session must NOT be downgraded to a normal stopped state:
		// the canvas boss-stop branch gates it (abnormal stop).
		{name: "sick stays sick", state: "sick", want: "sick"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sh, ov, errCh := newTestSheet(t)
			seedActive(sh, "S1", nil, 1000)
			switch tc.state {
			case "stopped":
				// The canvas owns the stop write; seed the stopped row the
				// same way the canvas 停止写入值 would.
				stopRowCanvasWrite(sh, "S1", 1100)
			case "system_error":
				// The canvas owns the error transition now; seed the row
				// directly for this fixture.
				if n, ok := sh.Find("S1"); ok {
					n.State = "system_error"
				}
			case "sick":
				// The canvas owns the sick transition now; seed the row
				// directly for this fixture (state-only sick contract).
				if n, ok := sh.Find("S1"); ok {
					n.State = "sick"
					n.StateColor = "#f07900"
					n.EndAt = 1100
				}
			}
			sh.IncReminderedCount("S1")

			eng, err := base.NewEngine(topologystore.BuiltinDefaultFlow(), nodelogic.NodeRunner)
			if err != nil {
				t.Fatalf("NewEngine(builtin): %v", err)
			}
			base.SetRuntime(&base.Runtime{Sheet: sh, RemoveSession: sh.Remove})
			t.Cleanup(func() { base.SetRuntime(nil) })

			var dispatched []string
			handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "30"}, sh, ov, 300, errCh,
				func(id string) {
					dispatched = append(dispatched, id)
					if err := eng.Run(map[string]any{"sessionID": id, "eventType": "boss_stop"}); err != nil {
						t.Fatalf("canvas boss_stop: %v", err)
					}
				})

			if len(dispatched) != 1 || dispatched[0] != "S1" {
				t.Fatalf("dispatched = %v, want exactly [S1]", dispatched)
			}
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
	seedActive(sh, "S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "30"}, sh, ov, 300, errCh, bossStopViaSheet(sh))
	if _, ok := ov.Lookup("S1"); !ok {
		t.Fatal("expected seeded override to exist")
	}

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "5"}, sh, ov, 300, errCh, bossStopViaSheet(sh))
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
	seedActive(sh, "S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "boss", Args: "abc"}, sh, ov, 300, errCh, bossStopViaSheet(sh))

	n, ok := sh.Find("S1")
	if !ok || n.EndAt != 0 {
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
	seedActive(sh, "S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: "stop"}, sh, ov, 300, errCh, bossStopViaSheet(sh))

	n, ok := sh.Find("S1")
	if !ok || n.EndAt != 0 {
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
			seedActive(sh, "S1", nil, protocol.Now())
			got := handleCommand(protocol.CommandPayload{SessionID: "S1", Command: tc.cmd, Args: tc.args}, sh, ov, 300, errCh, bossStopViaSheet(sh))
			if got != tc.want {
				t.Fatalf("handleCommand(%s, %q) = %v, want %v", tc.cmd, tc.args, got, tc.want)
			}
		})
	}
}

// observeActive 是老 handleActive 的被动观察者替代：只负责入表 + 记日志，
// 状态决策（复活/停住/置错/清提醒）全部交给画布节点。下面的测试只断言
// 观察者本身不改状态/时钟；复活等语义由 nodelogic 引擎测试覆盖。
func TestObserveActiveDoesNotTouchStateOrClock(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	seedActive(sh, "S1", nil, 1000)
	stopRowCanvasWrite(sh, "S1", 2000)
	sh.IncReminderedCount("S1")

	for _, p := range []protocol.ActivePayload{
		{SessionID: "S1"},                               // agent 输出文字
		{SessionID: "S1", User: true},                   // 用户输入
		{SessionID: "S1", Tool: true, ToolName: "bash"}, // 普通工具
		{SessionID: "S1", Tool: true, ToolName: "boss"}, // boss 工具
	} {
		observeActive(p, "opencode", sh, NewEventLog(), nil, "")
	}

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after observer")
	}
	if n.State != "stopped" || n.EndAt != 2000 {
		t.Fatalf("observer must not touch state: %q stoppedAt=%d", n.State, n.EndAt)
	}
	if n.ReminderedCount != 1 {
		t.Fatalf("ReminderedCount = %d, want 1 (canvas owns reminder reset)", n.ReminderedCount)
	}
	if n.LastValidAt != 1000 {
		t.Fatalf("observer must not touch clock: LastValidAt=%d", n.LastValidAt)
	}
}

func TestObserveActiveDoesNotCreateRows(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	observeActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, NewEventLog(), nil, "host-a")

	if _, ok := sh.Find("S1"); ok {
		t.Fatal("observer must not create a sheet row — row creation belongs to the canvas node flow")
	}
}

// TestObserveActiveDoesNotRefreshFacts 层级 / 名称 / 模型不再由观察者写表：
// 事件包携带 parentSessionID / sessionName / model，画布节点链负责写回
// （节点侧由 base 的字段 setter + Data 引用测试覆盖）。
func TestObserveActiveDoesNotRefreshFacts(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.EnsureNodeForHost("opencode", "h1", "C", nil)
	sh.UpdateSessionName("C", "旧标题")
	sh.UpdateSessionModel("C", "旧模型")

	observeActive(protocol.ActivePayload{
		SessionID:       "C",
		ParentSessionID: "P",
		SessionName:     "新标题",
		Model:           "新模型",
	}, "opencode", sh, NewEventLog(), nil, "host-a")

	child, ok := sh.Find("C")
	if !ok {
		t.Fatal("child row missing")
	}
	if child.Parent != nil || child.ParentSessionID != "" {
		t.Fatalf("observer must not write hierarchy: parent=%+v parentSessionID=%q", child.Parent, child.ParentSessionID)
	}
	if child.SessionName != "旧标题" || child.Model != "旧模型" {
		t.Fatalf("observer must not write facts: name=%q model=%q", child.SessionName, child.Model)
	}
}

func TestObserveActiveRecordsActivityLog(t *testing.T) {
	cases := []struct {
		p        protocol.ActivePayload
		wantAct  string
		wantPart string
	}{
		{protocol.ActivePayload{SessionID: "S1", User: true}, activitylog.ActionUserInputText, "用户输入"},
		{protocol.ActivePayload{SessionID: "S1", Tool: true, ToolName: "grep"}, activitylog.ActionAgentToolCall, "grep"},
		{protocol.ActivePayload{SessionID: "S1"}, activitylog.ActionAgentOutputText, "Agent 输出文字"},
		{protocol.ActivePayload{SessionID: "S1", System: true, Reason: "provider.internal", Message: "no provider"}, activitylog.ActionSystemInformation, "Agent 系统信息：provider.internal：no provider"},
	}
	for _, tc := range cases {
		sh, _, _ := newTestSheet(t)
		seedActive(sh, "S1", nil, 1000)
		log := NewEventLog()
		observeActive(tc.p, "opencode", sh, log, nil, "")

		recs := log.Entries("S1")
		found := false
		for _, r := range recs {
			if r.Action == tc.wantAct && strings.Contains(r.Detail, tc.wantPart) {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("p=%+v: no %q record (%s) in %+v", tc.p, tc.wantAct, tc.wantPart, recs)
		}
	}
}

func TestObserveActiveUserMessageRecordsActivityResetElapsed(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	dl := debuglog.New("")
	seedActive(sh, "S1", nil, protocol.Now())
	sh.SetLastActivityAt("S1", time.Now().Unix()-133)

	observeActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog(), dl, "")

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

func TestObserveActiveFirstMessageSkipsActivityReset(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	dl := debuglog.New("")

	// First user message: no pre-existing clock to reset from.
	observeActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog(), dl, "")

	for _, e := range dl.List(0) {
		if e.Type == debuglog.TypeActivityReset {
			t.Fatalf("unexpected activity_reset on first message: %+v", e)
		}
	}
}

// TestRestoreReminderOnlyWhenStoreNewer asserts the restart-guard contract:
// a stale reminder file must not overwrite a fresher in-memory episode.
func TestRestoreReminderOnlyWhenStoreNewer(t *testing.T) {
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
	// 内存里已有更新的一轮（1000 之后）：文件旧值不得回写覆盖。
	seedActive(sh, "S1", nil, 1000)
	sh.RestoreReminder("S1", 2000, 5)

	restoreReminderFromStore(sh, rs)("S1")

	lastAt, count := sh.ReminderState("S1")
	if lastAt != 2000 || count != 5 {
		t.Fatalf("ReminderState = %d/%d, want fresher in-memory 2000/5 kept", lastAt, count)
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

func TestStampReminderFingerprint(t *testing.T) {
	cases := []struct{ in, want string }{
		// Legacy head-only template: the square-bracket marker is normalised.
		{"[openboss]\n\nbody text", "<openboss>\n\nbody text\n\n</openboss>"},
		// Already stamped: idempotent, markers never stack.
		{"<openboss>\n\nbody text\n\n</openboss>", "<openboss>\n\nbody text\n\n</openboss>"},
		{"  <openboss>\n\nbody text\n\n</openboss>\n", "<openboss>\n\nbody text\n\n</openboss>"},
		// A custom template without markers still gets both.
		{"custom reminder text", "<openboss>\n\ncustom reminder text\n\n</openboss>"},
	}
	for _, tc := range cases {
		if got := stampReminderFingerprint(tc.in); got != tc.want {
			t.Fatalf("stamp(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
