// Package app wires together the WOGO Central binary: config loading,
// dynamic port discovery, the WebSocket server, the session activity sheet,
// the polling engine, the reminder queue, and the TUI front-end.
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
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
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
	"github.com/woohahahaaa/wogo/central/internal/tui"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// uiUpdateInterval bounds how often the app pushes a fresh snapshot into the TUI.
const uiUpdateInterval = time.Second

// Run is the top-level entry point. The wiring is intentionally linear and
// single-threaded for readability; only the per-subsystem Run calls are
// fanned out to goroutines, each of which must exit on ctx cancellation.
func Run(args []string) error {
	fs := flag.NewFlagSet("wogo", flag.ContinueOnError)
	dev := fs.Bool("dev", false, "enable development logging")
	noTUI := fs.Bool("no-tui", false, "headless mode (no TUI; for CI and integration tests)")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	logf := makeLogger(*dev)
	logf("wogo starting (dev=%t, noTUI=%t)", *dev, *noTUI)

	// 1. Load config.
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	logf("config: %+v", cfg)

	// 2. Resolve port.
	listenPort, err := port.Allocate(cfg.Port)
	if err != nil {
		return fmt.Errorf("allocate port: %w", err)
	}
	logf("port: %d", listenPort)

	// 2b. Acquire central.lock.
	lk, err := lock.TryAcquire(listenPort)
	if err != nil {
		// Another central is running. With TUI, ask the user what to do.
		if !*noTUI {
			fmt.Fprintf(os.Stderr, "Another central instance is running: %v\n", err)
			fmt.Fprintf(os.Stderr, "Press 'r' to replace (kill old) or 'q' to quit: ")
			var choice string
			fmt.Scanf("%s", &choice)
			if choice == "r" || choice == "R" {
				lk, err = lock.Replace(listenPort)
				if err != nil {
					return fmt.Errorf("lock: replace failed: %w", err)
				}
				fmt.Fprintf(os.Stderr, "Replaced old central. Continuing...\n")
			} else {
				return fmt.Errorf("lock: user declined to replace")
			}
		} else {
			return fmt.Errorf("lock: %w\nUse --force to replace the running instance", err)
		}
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

	// 4. Init sheet.
	sh := sheet.New(cfg.QuietDefaultSec, ov)

	errCh := make(chan string, 32)

	var ui *tui.TUI
	if !*noTUI {
		ui = tui.New(errCh)
	}
	// TUI bridge-select callback is wired after ws is created (see step 5).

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
			sh.UpsertActive(p.SessionID, p.ParentID, protocol.Now())
		},
		OnPause: func(p protocol.PausePayload) {
			sh.Pause(p.SessionID, protocol.Now())
		},
		OnCommand: func(p protocol.CommandPayload) {
			if p.Command != "wogo" || p.SessionID == "" {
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

	// Wire TUI bridge-select callback now that ws exists.
	if ui != nil {
		ui.SetOnBridgeSelect(func(parentPID int) {
			ws.SelectProcess("opencode", parentPID)
		})
	}

	// 6. Reminder queue, fed by the poller, sending through the bridge.
	sender := &wsSender{ws: ws, logf: logf}
	rmdq := reminder.New(sender, sh, cfg.ReminderLimit, logf)

	// 7. Poller.
	pol := poller.New(sh, ws, poller.PollerCfg{
		PollIntervalSec:   cfg.PollIntervalSec,
		QueryFailureLimit: cfg.QueryFailureLimit,
		ReminderLimit:     cfg.ReminderLimit,
		PauseGraceSec:     cfg.PauseGraceSec,
	}, ov, rmdq, logf)

	// Signal handling: cancel context and stop TUI on SIGINT/SIGTERM.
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

	// 10. TUI or headless.
	if !*noTUI {
		// Periodic push of fresh state into the UI.
		go pushUpdates(ctx, sh, ws, ui)
		// Forward OS signal to the TUI's Stop so it tears down cleanly.
		go func() {
			<-sigCh
			logf("signal received, stopping TUI")
			ui.Stop()
		}()
		if err := ui.Run(); err != nil {
			logf("tui exited: %v", err)
		}
		cancel()
	} else {
		// Headless: block until signal or context cancellation.
		select {
		case sig := <-sigCh:
			logf("signal received: %v", sig)
		case <-ctx.Done():
		}
		cancel()
	}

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

// pushErr forwards msg into the error channel without blocking. If the channel
// is full the message is dropped and counted in the drop counter.
func pushErr(ch chan<- string, msg string) {
	select {
	case ch <- msg:
	default:
	}
}

// errPump drains the errCh into a no-op loop when there is no TUI; it keeps
// the writer side from blocking on a full channel in headless mode.
func errPump(ctx context.Context, ch <-chan string) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-ch:
		}
	}
}

// pushUpdates periodically pushes the sheet snapshot and bridge summaries into
// the TUI via QueueUpdateDraw. Frequency is decoupled from the poll cycle so
// the UI stays responsive even when polling is slow.
func pushUpdates(ctx context.Context, sh *sheet.Sheet, ws *wsserver.Server, ui *tui.TUI) {
	t := time.NewTicker(uiUpdateInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			selPID, _ := ws.SelectedProcess("opencode")
			ui.Update(sh.Snapshot(), ws.ActiveProcesses("opencode"), selPID, ws.BridgeVersions())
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

// wsSender adapts a wsserver.Server to the reminder.Sender interface.
type wsSender struct {
	ws   *wsserver.Server
	logf func(string, ...interface{})
}

// SendRemind dispatches a FrameRemind to all bridges (broadcast) so that
// whichever bridge owns the session can deliver the reminder.
func (s *wsSender) SendRemind(ctx context.Context, sessionID, text string) error {
	err := s.ws.SendAll(protocol.FrameRemind, protocol.RemindPayload{
		SessionID: sessionID,
		Text:      text,
	})
	if err != nil {
		s.logf("send remind %s: %v", sessionID, err)
	}
	return err
}

// SendAbort dispatches a FrameAbort to all bridges (broadcast).
func (s *wsSender) SendAbort(ctx context.Context, sessionID string) error {
	err := s.ws.SendAll(protocol.FrameAbort, protocol.AbortPayload{
		SessionID: sessionID,
	})
	if err != nil {
		s.logf("send abort %s: %v", sessionID, err)
	}
	return err
}
