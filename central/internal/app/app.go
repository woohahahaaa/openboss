// Package app wires together the WOGO Central binary: config loading,
// the fixed WebSocket port, the WebSocket server, the session activity sheet,
// the polling engine, the reminder queue, and the web front-end static hosting.
// The interactive entry point is a small stdin menu; the background `serve`
// process runs the real central service.
//
// The wiring assumes the following contracts on packages owned by sibling
// agents; if those contracts drift, only this file needs to change:
//
//	config.Load()                          -> (*config.Config, error)
//	config.Config.QuietDefaultSec          int
//	config.Config.ReminderLimit            int
//	config.Config.PollIntervalSec          int
//	config.Config.QueryFailureLimit        int
//	config.Config.Port                     int
//
//	port.Allocate(preferred int)           -> (int, error)
//
//	overrides.New(path string)             -> (*overrides.Store, error)
//	overrides.Store.Lookup(id)             -> (int, bool)
//	overrides.Store.Set(id, sec, ts)       -> error
//
//	sheet.New(quietDefaultSec int, ov *overrides.Store) -> *Sheet
//	sheet.Sheet.Snapshot()                 -> []*sheet.Node
//	sheet.Sheet.All()                      -> []*sheet.Node
//	sheet.Sheet.Find(id)                   -> (*sheet.Node, bool)
//	sheet.Sheet.UpsertActive(id, parent, now int64) -> *sheet.Node
//	sheet.Sheet.MarkPollResult(id, status string, ok bool)
//	sheet.Sheet.UpdateSessionName(id, name string)
//	sheet.Sheet.Remove(id)
//	sheet.Sheet.IncReminderedCount(id)     -> int
//
//	wsserver.New(cfg wsserver.Config)      -> *wsserver.Server
//	wsserver.Server.Run(ctx)               -> error
//	wsserver.Server.IsConnected()          -> bool
//	wsserver.Server.RequestSessionList(ctx) ([]protocol.OCSession, error)
//	wsserver.Server.RequestSessionGet(ctx, id) (*protocol.OCSession, error)
//	wsserver.Server.RequestStatus(ctx)     (*protocol.OCStatus, error)
//	wsserver.Server.Bridges()              -> []string
//	wsserver.Server.Send(frameType string, payload any) error
//	wsserver.Config.Port                   int
//	wsserver.Config.OnActive               func(protocol.ActivePayload)
//	wsserver.Config.OnPause               func(protocol.PausePayload)
//	wsserver.Config.OnCommand             func(protocol.CommandPayload)
//	wsserver.Config.OnWogo                func(protocol.WogoToolPayload)
//	wsserver.Config.OnWogoPause           func(protocol.WogoPauseToolPayload)
//	wsserver.Config.OnRegister            func(protocol.RegisterPayload)
//	wsserver.Config.OnUnregister          func(protocol.UnregisterPayload)
//	wsserver.Config.OnError               func(protocol.ErrorPayload)
package app

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/config"
	"github.com/woohahahaaa/wogo/central/internal/lock"
	"github.com/woohahahaaa/wogo/central/internal/overrides"
	"github.com/woohahahaaa/wogo/central/internal/poller"
	"github.com/woohahahaaa/wogo/central/internal/port"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
	"github.com/woohahahaaa/wogo/central/internal/reminder"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// Version is the WOGO Central version, reported by `wogo version` and the menu.
const Version = "0.2.0"

// Run is the top-level entry point. It dispatches on the leading positional
// subcommand: `serve` runs the background service, `start`/`restart`/`stop`
// manage a running service, `version` prints the version, and the default form
// opens the interactive stdin menu.
func Run(args []string) error {
	subcommand := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		subcommand = args[0]
		args = args[1:]
	}
	fs := flag.NewFlagSet("wogo", flag.ContinueOnError)
	dev := fs.Bool("dev", false, "enable development logging")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	logf := makeLogger(*dev)

	switch subcommand {
	case "serve":
		return runServer(*dev, logf)
	case "start":
		return cmdStart(*dev)
	case "restart":
		return cmdRestart(*dev)
	case "stop":
		return cmdStop()
	case "version":
		fmt.Println(Version)
		return nil
	case "":
		return runMenu(*dev)
	default:
		return fmt.Errorf("wogo: unknown command %q", subcommand)
	}
}

// runServer runs the central service (config, dynamic loopback port, lock,
// overrides, sheet, wsserver with the /api endpoints, reminder queue, poller)
// and blocks until a signal or context cancellation. The web front-end is
// served separately by Vite (dev or preview) on the fixed web port; central
// only exposes the JSON/WebSocket API for the bridge and the web UI.
func runServer(dev bool, logf func(string, ...interface{})) error {
	// 1. Load config.
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	logf("config: %+v", cfg)

	// 2. Pick a free loopback port, written to the handshake file so the
	// bridge and the Vite proxy can find the server.
	listenPort, err := port.Allocate(cfg.Port)
	if err != nil {
		return fmt.Errorf("allocate port: %w", err)
	}
	logf("port: %d", listenPort)

	// 2b. Acquire central.lock. A second central is refused outright: the
	// core is a singleton; extra `wogo` invocations manage it.
	lk, err := lock.TryAcquire(listenPort)
	if err != nil {
		return fmt.Errorf("lock: %w (a central service is already running; run `wogo` to manage it)", err)
	}
	logf("lock acquired: nonce=%s pid=%d port=%d", lk.Nonce, lk.PID, lk.Port)

	portPath, pathErr := port.DefaultPath()
	if pathErr != nil {
		logf("port path: %v", pathErr)
	} else if err := port.Write(portPath, listenPort); err != nil {
		logf("port write %s: %v", portPath, err)
	} else {
		logf("port file: %s", portPath)
	}

	// 3. Init overrides.
	home, err := os.UserHomeDir()
	if err != nil {
		return fmt.Errorf("locate home dir: %w", err)
	}
	overridesPath := filepath.Join(home, ".wogo", "quiet-overrides.json")
	ov, err := overrides.New(overridesPath)
	if err != nil {
		return fmt.Errorf("init overrides: %w", err)
	}

	// 4. Init sheet. A paused session stays paused for the grace window even
	// if another workspace bridge reports activity for it — per-bridge pause
	// suppression cannot see events forwarded by sibling bridges of the same
	// OpenCode process, so Central itself must hold the pause.
	sh := sheet.New(cfg.QuietDefaultSec, ov)
	sh.SetPauseHoldSec(cfg.PauseGraceSec)

	errCh := make(chan string, 32)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 5. Wsserver with event callbacks that mutate sheet and overrides.
	ws := wsserver.New(wsserver.Config{
		Port: listenPort,
		OnRegister: func(p protocol.RegisterPayload) {
			logf("wsserver: bridge registered agent=%s id=%s pid=%d parent=%d dir=%s",
				agentLabel(p.Agent), p.BridgeInstanceID, p.BridgeProcessId, p.ParentProcessId, p.Directory)
		},
		OnDuplicate: func(prev, incoming protocol.RegisterPayload) {
			msg := duplicateMessage(prev, incoming)
			logf("wsserver: %s", msg)
			pushErr(errCh, msg)
		},
		OnActive: func(p protocol.ActivePayload) {
			if p.User {
				// A genuine new user message revives a paused session even
				// inside the grace window; agent wrap-up activity must not.
				sh.Revive(p.SessionID)
			}
			sh.UpsertActive(p.SessionID, p.ParentID, protocol.Now())
		},
		OnPause: func(p protocol.PausePayload) {
			sh.Pause(p.SessionID, protocol.Now())
		},
		OnCommand: func(p protocol.CommandPayload) {
			handleCommand(p, sh, ov, errCh)
		},
		OnWogo: func(p protocol.WogoToolPayload) {
			if p.SessionID == "" {
				return
			}
			secs := p.Minutes * 60
			if err := ov.Set(p.SessionID, secs, protocol.Now()); err != nil {
				pushErr(errCh, fmt.Sprintf("override write: %v", err))
				return
			}
			if node, ok := sh.Find(p.SessionID); ok {
				node.QuietSeconds = secs
			}
		},
		OnWogoPause: func(p protocol.WogoPauseToolPayload) {
			sh.Pause(p.SessionID, protocol.Now())
		},
		OnError: func(p protocol.ErrorPayload) {
			pushErr(errCh, fmt.Sprintf("[bridge] %s: %s", p.Code, p.Message))
		},
	})

	// 5b. Web/API endpoints consumed by the React front-end: a per-agent state
	// snapshot and a process-selection action.
	ws.RegisterHandler("/api/state", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		// versions and snapshot are global (all agents share the central sheet
		// and one bridge per agent); processes and selectedPID are per agent.
		versions := ws.BridgeVersions()
		snapshot := sh.Snapshot()
		agents := make(map[string]any, len(versions))
		for _, agent := range ws.Bridges() {
			selPID, _ := ws.SelectedProcess(agent)
		agents[agent] = map[string]any{
			"agent":       agent,
			"processes":   ws.ActiveProcesses(agent), // [] when no processes
			"selectedPID": selPID,
			"versions":    versions,
			"snapshot":    snapshot,
		}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"agents": agents})
	})
	ws.RegisterHandler("/api/select", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Agent     string `json:"agent"`
			ParentPID int    `json:"parentPID"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		if req.Agent == "" {
			req.Agent = "opencode" // legacy clients omit the agent
		}
		if !ws.SelectProcess(req.Agent, req.ParentPID) {
			http.Error(w, "process not found", http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	// 5c. Global-config editor: GET returns the editable fields (label/help/
	// range), the current values and the config file path; POST persists a
	// new set of values via config.Save.
	ws.RegisterHandler("/api/config", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method {
		case http.MethodGet:
			cfg, err := config.Load()
			if err != nil {
				cfg = config.Defaults()
			}
			type fieldJSON struct {
				Key   string `json:"key"`
				Label string `json:"label"`
				Help  string `json:"help"`
				Min   int    `json:"min"`
				Max   int    `json:"max"`
				Value int    `json:"value"`
			}
			fields := make([]fieldJSON, 0, len(config.Fields()))
			for _, f := range config.Fields() {
				fields = append(fields, fieldJSON{Key: f.Key, Label: f.Label, Help: f.Help, Min: f.Min, Max: f.Max, Value: f.Get(cfg)})
			}
			path, _ := config.Path()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"fields":       fields,
				"path":         path,
				"version":      Version,
				"reminderText": cfg.ReminderText,
			})
		case http.MethodPost:
			var req struct {
				Values       map[string]int `json:"values"`
				ReminderText string         `json:"reminderText"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad body", http.StatusBadRequest)
				return
			}
			cfg, err := config.Load()
			if err != nil {
				cfg = config.Defaults()
			}
			valid := true
			for _, f := range config.Fields() {
				v, ok := req.Values[f.Key]
				if !ok {
					continue
				}
				if f.Min > 0 && v < f.Min {
					http.Error(w, fmt.Sprintf("%s 不能小于 %d", f.Label, f.Min), http.StatusBadRequest)
					valid = false
					break
				}
				if f.Max > 0 && v > f.Max {
					http.Error(w, fmt.Sprintf("%s 不能大于 %d", f.Label, f.Max), http.StatusBadRequest)
					valid = false
					break
				}
				f.Set(&cfg, v)
			}
			if !valid {
				return
			}
			if req.ReminderText != "" {
				cfg.ReminderText = req.ReminderText
			}
			if err := config.Save(cfg); err != nil {
				http.Error(w, "save: "+err.Error(), http.StatusInternalServerError)
				return
			}
			w.WriteHeader(http.StatusOK)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	// 5d. Plugin catalog for the settings plugin panel.
	ws.RegisterHandler("/api/plugins", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		type pluginJSON struct {
			Name   string `json:"name"`
			Status string `json:"status"`
			Detail string `json:"detail"`
		}
		plugins := []pluginJSON{
			{Name: "opencode", Status: "已安装", Detail: "插件: opencode\n安装状态: 已安装\n\n[重新安装]\n自动安装（可用）\n手动安装（暂未开发）"},
			{Name: "open ENCLAW", Status: "未开发", Detail: "插件: open ENCLAW\n安装状态: 未开发\n暂未开发"},
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"plugins": plugins})
	})

	// 5e. Per-session edit: persist a quiet-time override and/or pause state
	// from the session-edit modal in the React UI.
	ws.RegisterHandler("/api/session/update", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			SessionID    string `json:"sessionID"`
			QuietSeconds *int   `json:"quietSeconds"`
			Paused       *bool  `json:"paused"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		if req.SessionID == "" {
			http.Error(w, "sessionID required", http.StatusBadRequest)
			return
		}
		if _, ok := sh.Find(req.SessionID); !ok {
			http.Error(w, "session not found", http.StatusNotFound)
			return
		}
		if req.QuietSeconds != nil {
			secs := *req.QuietSeconds
			if secs < 0 {
				http.Error(w, "quietSeconds must be >= 0", http.StatusBadRequest)
				return
			}
			if err := ov.Set(req.SessionID, secs, protocol.Now()); err != nil {
				http.Error(w, "override write: "+err.Error(), http.StatusInternalServerError)
				return
			}
			if node, ok := sh.Find(req.SessionID); ok {
				node.QuietSeconds = secs
			}
		}
		if req.Paused != nil {
			if *req.Paused {
				sh.Pause(req.SessionID, protocol.Now())
			} else {
				sh.Revive(req.SessionID)
			}
		}
		w.WriteHeader(http.StatusOK)
	})

	// 6. Reminder queue, fed by the poller, sending through the bridge.
	sender := &wsSender{ws: ws, logf: logf}
	rmdq := reminder.NewWithTemplate(sender, sh, cfg.ReminderLimit, cfg.ReminderText, logf)

	// 7. Poller.
	pol := poller.New(sh, ws, poller.PollerCfg{
		PollIntervalSec:   cfg.PollIntervalSec,
		QueryFailureLimit: cfg.QueryFailureLimit,
		ReminderLimit:     cfg.ReminderLimit,
		PauseGraceSec:     cfg.PauseGraceSec,
	}, ov, rmdq, logf)

	// Signal handling: cancel context on SIGINT/SIGTERM.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	// 7b. Lock heartbeat: watch for lock theft.
	go lock.WatchHeartbeat(ctx, cancel, lk)

	// 8-9. Start all subsystems.
	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		defer cancel()
		defer lock.Release(lk)
		if err := ws.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
			logf("wsserver exited: %v", err)
		}
	}()
	go func() {
		defer wg.Done()
		pol.Run(ctx)
	}()
	go func() {
		defer wg.Done()
		rmdq.Run(ctx)
	}()
	go func() {
		defer wg.Done()
		errPump(ctx, errCh)
	}()

	// 10. Block until a signal or context cancellation (lock theft).
	select {
	case sig := <-sigCh:
		logf("signal received: %v", sig)
	case <-ctx.Done():
	}
	cancel()

	wg.Wait()
	logf("wogo stopped")
	return nil
}

// makeLogger returns a structured-logging callback that prints to stderr when
// dev mode is on, and is silent otherwise.
func makeLogger(dev bool) func(string, ...interface{}) {
	if !dev {
		return func(string, ...interface{}) {}
	}
	return func(format string, args ...interface{}) {
		fmt.Fprintf(os.Stderr, "[wogo] "+format+"\n", args...)
	}
}

// cmdStart starts the central service unless it is already running.
func cmdStart(dev bool) error {
	running, err := lock.IsRunning()
	if err != nil {
		return fmt.Errorf("check central: %w", err)
	}
	if running {
		fmt.Println("WOGO central is already running.")
		return nil
	}
	fmt.Println("Starting WOGO central...")
	return startCentral(dev)
}

// cmdRestart stops a running central (if any) and starts a fresh one.
func cmdRestart(dev bool) error {
	running, err := lock.IsRunning()
	if err != nil {
		return fmt.Errorf("check central: %w", err)
	}
	if running {
		if err := stopCentral(); err != nil {
			return err
		}
	}
	fmt.Println("Restarting WOGO central...")
	return startCentral(dev)
}

// cmdStop stops the central service, reporting when it is not running.
func cmdStop() error {
	running, err := lock.IsRunning()
	if err != nil {
		return fmt.Errorf("check central: %w", err)
	}
	if !running {
		fmt.Println("WOGO central is not running.")
		return nil
	}
	return stopCentral()
}

// startCentral spawns the detached serve process and waits until its /api/state
// endpoint answers, so a subsequent invocation can hit it immediately.
func startCentral(dev bool) error {
	if err := spawnServe(dev); err != nil {
		return err
	}
	portPath, pathErr := port.DefaultPath()
	if pathErr != nil {
		return pathErr
	}
	for i := 0; i < 50; i++ {
		p, readErr := port.Read(portPath)
		if readErr == nil {
			if resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/state", p)); err == nil {
				_ = resp.Body.Close()
				return nil
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("central service started but did not become ready")
}

// stopCentral SIGTERMs the process holding the central lock and waits for it to
// release the lock and exit.
func stopCentral() error {
	pid, err := lock.CurrentPID()
	if err != nil {
		return fmt.Errorf("read lock: %w", err)
	}
	if pid <= 0 {
		return fmt.Errorf("no central service running")
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil {
		return fmt.Errorf("stop central (pid=%d): %w", pid, err)
	}
	for i := 0; i < 50; i++ {
		running, err := lock.IsRunning()
		if err == nil && !running {
			fmt.Println("WOGO central stopped.")
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	fmt.Printf("Sent SIGTERM to WOGO central (pid=%d); giving it time to exit.\n", pid)
	return nil
}

// spawnServe launches the central service as a detached background process.
func spawnServe(dev bool) error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("locate wogo binary: %w", err)
	}
	args := []string{"serve"}
	if dev {
		args = append(args, "--dev")
	}
	logf := makeLogger(dev)
	cmd := exec.Command(exe, args...)
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.Stdin = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start central service: %w", err)
	}
	if err := cmd.Process.Release(); err != nil {
		logf("release serve process: %v", err)
	}
	logf("central service started (pid=%d)", cmd.Process.Pid)
	return nil
}

// runMenu presents an interactive stdin menu to start/restart/stop central or
// to quit. Invalid input loops back to the prompt.
func runMenu(dev bool) error {
	running, err := lock.IsRunning()
	if err != nil {
		return fmt.Errorf("check central: %w", err)
	}
	reader := bufio.NewReader(os.Stdin)
	for {
		running, _ = lock.IsRunning()
		status := "stopped"
		if running {
			status = "running"
		}
		fmt.Println("==============================")
		fmt.Printf("WOGO Central  v%s\n", Version)
		fmt.Printf("status: %s\n", status)
		fmt.Println("==============================")
		if running {
			fmt.Println("  1) Restart")
		} else {
			fmt.Println("  1) Start")
		}
		fmt.Println("  2) Stop")
		fmt.Println("  q) Quit")
		fmt.Print("> ")
		line, _ := reader.ReadString('\n')
		choice := strings.TrimSpace(line)
		switch choice {
		case "1":
			if running {
				if err := stopCentral(); err != nil {
					return err
				}
			}
			if err := startCentral(dev); err != nil {
				return err
			}
			fmt.Println("WOGO central started.")
		case "2":
			if err := cmdStop(); err != nil {
				return err
			}
		case "q", "Q", "":
			fmt.Println("bye")
			return nil
		default:
			fmt.Println("invalid choice; enter 1, 2, or q")
		}
	}
}

// pushErr forwards msg into the error channel without blocking. If the channel
// is full the message is dropped and counted in the drop counter.
func pushErr(ch chan<- string, msg string) {
	select {
	case ch <- msg:
	default:
	}
}

// errPump drains the errCh into a no-op loop; it keeps the writer side from
// blocking on a full channel in headless mode.
func errPump(ctx context.Context, ch <-chan string) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-ch:
		}
	}
}

// agentLabel returns a human-friendly agent name for log/error messages.
func agentLabel(name string) string {
	if name == "" {
		return "agent"
	}
	return name
}

// duplicateMessage builds the blocking-error text shown to the user when a
// second *process* of the same agent software connects. Multiple workspaces
// of one process are fine; a second process would share the agent's config
// and session database, so both lines show process info to identify the
// duplicate.
func duplicateMessage(prev, incoming protocol.RegisterPayload) string {
	agent := agentLabel(prev.Agent)
	if agent == "agent" {
		agent = agentLabel(incoming.Agent)
	}
	prevLine := formatBridgeLine("existing", prev)
	incomingLine := formatBridgeLine("new     ", incoming)
	return fmt.Sprintf(
		"Another %s process tried to connect.\n"+
			"A machine may run only one %s process (a second one would share\n"+
			"the same config and session database, causing double handling).\n\n"+
			"%s\n%s\n\n"+
			"Close the duplicate %s process, then relaunch WOGO.",
		agent, agent, prevLine, incomingLine, agent)
}

// formatBridgeLine renders one bridge's registration info as a single line.
func formatBridgeLine(label string, p protocol.RegisterPayload) string {
	parts := []string{label, agentLabel(p.Agent)}
	parts = append(parts, "id="+p.BridgeInstanceID)
	if p.Directory != "" {
		parts = append(parts, "dir="+p.Directory)
	}
	if p.BridgeProcessId > 0 {
		parts = append(parts, fmt.Sprintf("bridge_pid=%d", p.BridgeProcessId))
	}
	if p.ParentProcessId > 0 {
		parts = append(parts, fmt.Sprintf("parent_pid=%d", p.ParentProcessId))
	}
	if p.StartedAtUnixMs > 0 {
		parts = append(parts, time.UnixMilli(p.StartedAtUnixMs).Format("started=15:04:05"))
	}
	return strings.Join(parts, " ")
}

// parseMinutes converts the user-typed argument of /wogo to minutes.
// Allowed range: 1..1440, matching the design doc.
func parseMinutes(arg string) (int, error) {
	if arg == "" {
		return 0, fmt.Errorf("missing minutes")
	}
	n := 0
	for _, ch := range arg {
		if ch < '0' || ch > '9' {
			return 0, fmt.Errorf("invalid minutes %q", arg)
		}
		n = n*10 + int(ch-'0')
		if n > 1440 {
			return 0, fmt.Errorf("minutes must be 1..1440")
		}
	}
	if n < 1 {
		return 0, fmt.Errorf("minutes must be >= 1")
	}
	return n, nil
}

// handleCommand applies a /wogo slash command. `pause` (or `p`) is a textual
// alias for wogo_pause and pauses the session directly; a numeric argument
// sets the per-session quiet threshold override. Errors are pushed to errCh.
func handleCommand(p protocol.CommandPayload, sh *sheet.Sheet, ov *overrides.Store, errCh chan<- string) {
	if p.Command != "wogo" || p.SessionID == "" {
		return
	}
	if p.Args == "pause" || p.Args == "p" {
		sh.Pause(p.SessionID, protocol.Now())
		return
	}
	mins, parseErr := parseMinutes(p.Args)
	if parseErr != nil {
		pushErr(errCh, fmt.Sprintf("/wogo: %v", parseErr))
		return
	}
	if err := ov.Set(p.SessionID, mins*60, protocol.Now()); err != nil {
		pushErr(errCh, fmt.Sprintf("override write: %v", err))
		return
	}
	if node, ok := sh.Find(p.SessionID); ok {
		node.QuietSeconds = mins * 60
	}
}

// wsSender adapts a wsserver.Server to the reminder.Sender interface.
type wsSender struct {
	ws   *wsserver.Server
	logf func(string, ...interface{})
}

// SendRemind dispatches a FrameRemind to the bridge that owns the session so
// a multi-workspace process injects it exactly once.
func (s *wsSender) SendRemind(ctx context.Context, sessionID, text string) error {
	err := s.ws.SendToOwner(sessionID, protocol.FrameRemind, protocol.RemindPayload{
		SessionID: sessionID,
		Text:      text,
	})
	if err != nil {
		s.logf("send remind %s: %v", sessionID, err)
	}
	return err
}

// SendAbort dispatches a FrameAbort to the bridge that owns the session.
func (s *wsSender) SendAbort(ctx context.Context, sessionID string) error {
	err := s.ws.SendToOwner(sessionID, protocol.FrameAbort, protocol.AbortPayload{
		SessionID: sessionID,
	})
	if err != nil {
		s.logf("send abort %s: %v", sessionID, err)
	}
	return err
}
