// Package app wires together the WOGO Center binary: config loading,
// the fixed WebSocket port, the WebSocket server, the session sheet,
// the polling engine, the reminder queue, and the web front-end static hosting.
// The interactive entry point is a small stdin menu; the background `serve`
// process runs the real center service.
//
// The wiring assumes the following contracts on packages owned by sibling
// agents; if those contracts drift, only this file needs to change:
//
//	config.Load()                          -> (*config.Config, error)
//	config.Config.QuietDefaultMin         int (minutes)
//	config.Config.StopGraceMin            int (minutes)
//	config.Config.Port                     int
//	config.Config.BindHost                 string
//
//	port.Allocate(host string, preferred int) -> (int, error)
//
//	overrides.New(path string)             -> (*overrides.Store, error)
//	overrides.Store.Lookup(id)             -> (int, bool)
//	overrides.Store.Set(id, sec, ts)       -> error
//
//	sheet.New(quietDefaultMin int, ov *overrides.Store) -> *Sheet
//	sheet.Sheet.Snapshot()                 -> []*sheet.Node
//	sheet.Sheet.All()                      -> []*sheet.Node
//	sheet.Sheet.Find(id)                   -> (*sheet.Node, bool)
//	sheet.Sheet.EnsureNodeForHost(agent, hostID, id, ancestors) -> *sheet.Node
//	sheet.Sheet.UpdateSessionName(id, name string)
//	sheet.Sheet.Remove(id)
//	sheet.Sheet.IncReminderedCount(id)     -> int
//
//	wsserver.New(cfg wsserver.Config)      -> *wsserver.Server
//	wsserver.Server.Run(ctx)               -> error
//	wsserver.Server.IsConnected()          -> bool
//	wsserver.Server.RequestSessionGet(ctx, id) (*protocol.OCSession, error)
//	wsserver.Server.Eyes()              -> []string
//	wsserver.Server.Send(frameType string, payload any) error
//	wsserver.Config.Port                   int
//	wsserver.Config.Policy                 *pluginpolicy.Policy
//	wsserver.Config.OnActive               func(protocol.ActivePayload, string, protocol.HostID)
//	wsserver.Config.OnCommand             func(protocol.CommandPayload)
//	wsserver.Config.OnBoss                func(protocol.BossToolPayload)
//	wsserver.Config.OnBossStop           func(protocol.BossStopToolPayload)
//	wsserver.Config.OnRegister            func(protocol.RegisterPayload)
//	wsserver.Config.OnUnregister          func(protocol.UnregisterPayload)
//	wsserver.Config.OnError               func(sessionID string, p protocol.ErrorPayload)
//	wsserver.Config.DebugLog              *debuglog.Log
//
//	debuglog.New(path)                    -> *debuglog.Log (always-on, file-backed)
//	debuglog.Log.Append(debuglog.DebugEvent)  -> protocol-class observation
//	debuglog.Log.AppendDecision(agent, sessionID, kind, text) -> watchdog decision
//	debuglog.Log.List(limit int)              -> []debuglog.DebugEvent, newest first
//	debuglog.Log.Subscribe()                  -> (<-chan debuglog.DebugEvent, func())
//
//	pluginpolicy.Load()                  -> (*pluginpolicy.Policy, error)
package app

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/agentregistry"
	// "github.com/woohahahaaa/wogo/center/internal/auth" — removed with the
	// shared-token auth gate.
	"github.com/woohahahaaa/wogo/center/internal/codexhooks"
	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/eyeconnect"
	"github.com/woohahahaaa/wogo/center/internal/installer"
	"github.com/woohahahaaa/wogo/center/internal/lock"
	"github.com/woohahahaaa/wogo/center/internal/monitor"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/notifications"
	"github.com/woohahahaaa/wogo/center/internal/overrides"
	"github.com/woohahahaaa/wogo/center/internal/pluginpolicy"
	"github.com/woohahahaaa/wogo/center/internal/plugintest"
	"github.com/woohahahaaa/wogo/center/internal/poller"
	"github.com/woohahahaaa/wogo/center/internal/port"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/reminder"
	"github.com/woohahahaaa/wogo/center/internal/reminderstate"
	"github.com/woohahahaaa/wogo/center/internal/runtimeenv"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/statepath"
	"github.com/woohahahaaa/wogo/center/internal/topology"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
	"github.com/woohahahaaa/wogo/center/internal/uiprefs"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// Version is the WOGO Center version, reported by `wogo version` and the menu.
const Version = "1.14.0"

// eyeHookEnvelope is the decoded lifecycle-hook POST: the unified
// EYE → Center envelope (20260904-0920-communication-update-unified-message-format
// is the only schema the hook body may use). The URL ?agent= is authoritative
// for routing; body agentType is only cross-checked, never trusted.
//
// The hook body is the SAME new envelope the sockets use; it is parsed into an
// eyeHookEnvelope here so the handler reads one uniform shape. The old
// hook_event_name field is gone — the new event.type drives semantics (§5).
type eyeHookEnvelope struct {
	env    protocol.EventEnvelope
	detail protocol.Detail
	// agent is the URL-validated agent (opencode | chatgpt | workbuddy | …).
	agent string
	// sessionID/sessionName live on the envelope; directory/model/identity
	// fields are read from detail.
	source protocol.HookSource
}

// hookSourceFromEnvelope recovers the hook attribution identity from the new
// envelope. The envelope's `host` is the authoritative hostID; the eye/process
// identity fields (eyeID, agentPID, eyeStartedAtMs, agentProcessPID) ride inside
// detail exactly as the old hook body carried them, so hook-attributed routing
// (which decides which machine receives reminders) keeps working.
func hookSourceFromEnvelope(env protocol.EventEnvelope, d protocol.Detail) protocol.HookSource {
	s := protocol.HookSource{HostID: protocol.HostID(env.Host)}
	if d == nil {
		return s
	}
	if v := d.Str("hostID"); v != "" {
		// A detail-level hostID wins over the envelope host when both are
		// present; the EYE may forward on behalf of another process on the
		// same host. Otherwise envelope.host stays authoritative.
		s.HostID = protocol.HostID(v)
	}
	s.EyeID = protocol.EyeID(d.Str("eyeID"))
	s.SourceEyeID = protocol.EyeID(d.Str("sourceEyeID"))
	s.AgentPID = d.Int("agentPID")
	if s.AgentPID == 0 {
		// Legacy wire name still sent by hook scripts installed before the
		// rename.
		s.AgentPID = d.Int("eyePID")
	}
	s.EyeStartedAtMs = d.Int64("eyeStartedAtMs")
	if raw, ok := d["agentProcessPID"]; ok {
		var n int
		if json.Unmarshal(raw, &n) == nil {
			s.AgentProcessPID = &n
		}
	}
	return s
}

type hookSourceBinder interface {
	BindSessionSource(sessionID, agent string, source protocol.HookSource) bool
	SetSessionDir(sessionID, directory string)
	SetSessionAgent(sessionID, agent string)
}

func bindHookSource(binder hookSourceBinder, sessionID, agent, directory string, source protocol.HookSource) {
	if source.HasClaim() {
		if source.IsComplete() {
			if binder.BindSessionSource(sessionID, agent, source) {
				return
			}
		}
		return
	}
	if directory != "" {
		binder.SetSessionDir(sessionID, directory)
	}
	binder.SetSessionAgent(sessionID, agent)
}

// (requestAuthToken / requireAuthToken removed together with the
// shared-token auth gate — same-host processes could always read the
// token file, so the gate only added ceremony without security.)

// Run is the top-level entry point. It dispatches on the leading positional
// subcommand: `serve` runs the background service, `up` ensures (and
// supervises) a running service, `service` manages login autostart,
// `upgrade` installs the latest release, and `version` prints the version.
func Run(args []string) error {
	subcommand := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		subcommand = args[0]
		args = args[1:]
	}
	// `boss up --supervise` 是 up 自己 re-exec 出来的内部形态；先把开关摘
	// 掉再走共享解析器，它就不会出现在任何帮助文本里。
	supervise := false
	if subcommand == "up" {
		args, supervise = stripSuperviseFlag(args)
	}
	fs := flag.NewFlagSet("boss", flag.ContinueOnError)
	dev := fs.Bool("dev", false, "enable development logging")
	port := fs.Int("port", 0, "preferred service port (1-65535; persisted to config)")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *port != 0 {
		if *port < 1 || *port > 65535 {
			return fmt.Errorf("port: invalid --port %d (want 1-65535)", *port)
		}
		// The supervisor/serve child processes inherit the environment, so
		// exporting it is enough to reach the process that persists it.
		_ = os.Setenv("OPENBOSS_PORT", strconv.Itoa(*port))
	}
	logf := makeLogger(*dev)

	switch subcommand {
	case "serve":
		return runServer(*dev, logf)
	case "up":
		return runUp(*dev, supervise, logf)
	case "service":
		return runService(fs.Args())
	case "upgrade":
		return runUpgrade()
	case "port":
		return runPort(fs.Args())
	case "version":
		fmt.Println(Version)
		return nil
	default:
		return fmt.Errorf("boss: unknown command %q (expected: serve | up | service | upgrade | port | version)", subcommand)
	}
}

// runPort reads or writes the preferred service port in config.json:
//
//	boss port        print the configured port (0 = auto)
//	boss port 9000   persist 9000 as the preferred port
//
// Packaging/creation flows (install.sh) use it to pin the port without the
// settings UI, which no longer offers any global variables.
func runPort(args []string) error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	if len(args) == 0 {
		fmt.Println(cfg.Port)
		return nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(args[0]))
	if err != nil || n < 1 || n > 65535 {
		return fmt.Errorf("port: invalid port %q (want 1-65535)", args[0])
	}
	cfg.Port = n
	if err := config.Save(cfg); err != nil {
		return fmt.Errorf("save config: %w", err)
	}
	fmt.Printf("port: %d\n", n)
	return nil
}

// runServer runs the center service (config, dynamic loopback port, lock,
// overrides, sheet, wsserver with the /api endpoints, reminder queue, poller)
// and blocks until a signal or context cancellation. The web front-end is
// served separately by Vite (dev or preview) on the fixed web port; center
// only exposes the JSON/WebSocket API for the eye and the web UI.
func runServer(dev bool, logf func(string, ...interface{})) error {
	// GUI 启动（launchd/Finder/双击）拿不到 .zshrc 里 export 的密钥，也拿不
	// 到 nvm/volta 拼出的 PATH：先从登录 shell 导入（仅 macOS，终端启动自
	// 跳过），再补齐常见安装目录，installer/codexhooks 里的 LookPath 探测
	// 才不会失灵。探测失败静默降级，EnsurePath 仍是兜底。
	if imported, probed := runtimeenv.ImportLoginShell(); probed {
		logf("login shell env: imported %d vars", imported)
	}
	runtimeenv.EnsurePath()

	home, err := os.UserHomeDir()
	if err != nil {
		return fmt.Errorf("locate home dir: %w", err)
	}
	if err := statepath.Migrate(home); err != nil {
		return fmt.Errorf("migrate state: %w", err)
	}
	stateDir := filepath.Join(home, ".openboss")
	// 1. Make sure {stateDir}/auto-prompt/ exists and drop redundant copies
	// of the embedded defaults. The embedded Markdown is the default; an
	// on-disk file is an optional user override that wins while it differs
	// from the embedded body (files are never seeded here — that is what
	// lets unmodified installs follow new defaults after an upgrade).
	if dir, seedErr := config.EnsureAutoPromptOnDisk(stateDir); seedErr != nil {
		return fmt.Errorf("seed auto-prompt: %w", seedErr)
	} else {
		logf("auto-prompt: %s", dir)
	}
	// 2. Load config.
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	logf("config: %+v", cfg)
	// Creation-time port override: --port / OPENBOSS_PORT (set by install.sh
	// or a packaging flow) wins over the stored value and is persisted so the
	// autostart service keeps using it after the next login.
	if raw := strings.TrimSpace(os.Getenv("OPENBOSS_PORT")); raw != "" {
		if p, convErr := strconv.Atoi(raw); convErr != nil || p < 1 || p > 65535 {
			logf("OPENBOSS_PORT=%q ignored (want 1-65535)", raw)
		} else if p != cfg.Port {
			cfg.Port = p
			if err := config.Save(cfg); err != nil {
				logf("persist OPENBOSS_PORT=%d: %v", p, err)
			} else {
				logf("preferred port from OPENBOSS_PORT: %d", p)
			}
		}
	}
	// cfg is the live, hot-reloadable config. POST /api/config saves a new
	// snapshot and replaces this variable; readers (pairModeActive) guard with
	// cfgMu so a toggle takes effect without a Center restart.
	var cfgMu sync.RWMutex

	// 2. Pick a free port on the configured bind host, written to the handshake
	// file so the eye and the Vite proxy can find the server. An empty
	// BindHost binds every interface (LAN + reverse proxy reachable).
	listenPort, err := port.Allocate(cfg.BindHost, cfg.Port)
	if err != nil {
		return fmt.Errorf("allocate port: %w", err)
	}
	logf("port: %d", listenPort)

	// 2b. Acquire center.lock. A second center is refused outright: the
	// core is a singleton; extra `wogo` invocations manage it.
	lk, err := lock.TryAcquire(listenPort)
	if err != nil {
		return fmt.Errorf("lock: %w (a center service is already running; run `wogo` to manage it)", err)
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
	overridesPath := statepath.Path(home, "quiet-overrides.json")
	ov, err := overrides.New(overridesPath)
	if err != nil {
		return fmt.Errorf("init overrides: %w", err)
	}
	// A per-session threshold identical to the system default is redundant:
	// it shadows nothing and only obscures the real state, so drop it.
	if err := ov.PruneByValue(cfg.QuietDefaultMin * 60); err != nil {
		logf("prune default overrides: %v", err)
	}

	// 4. Init sheet. The anti-revive hold an incoming event cannot pierce is
	// canvas-owned now (the stop/pause write values arm the Freezing field);
	// Go keeps no stop-hold state of its own.
	sh := sheet.New(cfg.QuietDefaultMin, ov)
	// Restart-survival: the sheet forest is mirrored to a JSON file so the UI
	// can offer "保留现有监控" after a restart; bootedAtMs lets the web page
	// detect a Center restart (its boot id changes).
	sheetPath := statepath.Path(home, sheet.FileName)
	// Restore is data-only: rows come back verbatim, with no state-name
	// migration at load time. Every lifecycle field is canvas-owned — a row
	// that still carries an old state spelling is rewritten by the drawn flow
	// (the 1s sweep stamps the default onto a stateless row), not by Go.
	if err := sh.LoadInto(sheetPath); err != nil {
		logf("sheet restore: %v (starting empty)", err)
	} else {
		logf("sheet restored from %s (%d sessions)", sheetPath, sh.Len())
	}
	bootedAtMs := time.Now().UnixMilli()

	// 4a. Reminder cooldown persistence. The sheet is in-memory, so without a
	// file mirror a restart would forget which sessions were just reminded and
	// re-remind them immediately once they re-qualify as quiet. Every
	// lastRemindedAt/count mutation is mirrored here and restored when a
	// session reappears (see restoreReminderFromStore).
	rsPath := statepath.Path(home, reminderstate.FileName)
	rsStore, err := reminderstate.New(rsPath)
	if err != nil {
		return fmt.Errorf("init reminderstate: %w", err)
	}
	sh.SetReminderSink(func(id string, lastRemindedAt int64, count int) {
		if err := rsStore.Set(id, lastRemindedAt, count); err != nil {
			logf("reminderstate: persist %s: %v", id, err)
		}
	})
	restoreReminder := restoreReminderFromStore(sh, rsStore)

	errCh := make(chan string, 32)

	// 4b. Session-test event log. Keyed by sessionID and independent of the
	// activity sheet: events keep accumulating even after a session was removed
	// from the sheet, as long as the eye still reports them.
	sessLog := NewEventLog()

	// 4c. Unified debug log (EYE/Debug.md). Always-on, file-backed at
	// ~/.wogo/debug.log.jsonl (30 MiB ring): one JSONL line per event,
	// compaction drops the oldest half when the cap is exceeded. Carries
	// both protocol-class observations (EYE↔Center traffic, sanitized at
	// the Append boundary) and watchdog-class decisions (poll/remind/evict,
	// kept raw because they may carry user-message previews).
	debugPath := statepath.Path(home, "debug.log.jsonl")
	dl := debuglog.NewWithErrorSink(debugPath, func(err error) {
		logf("debuglog: %v", err)
	})
	// Every captured event is stamped with the session's sheet state at
	// capture time, so the session log's "状态变化" column shows the state
	// that was live when the event happened instead of the current state at
	// read time.
	dl.SetStateResolver(func(sessionID string) string {
		node, ok := sh.Find(sessionID)
		if !ok {
			return ""
		}
		return node.State
	})

	// 4c. System notification history. Backed by ~/.wogo/notifications.json so
	// the rolling history survives center restarts and is shared across every
	// browser that opens the UI.
	notifStore, err := notifications.Load()
	if err != nil {
		logf("notifications: load: %v (continuing with empty history)", err)
		notifStore, _ = notifications.LoadFrom(statepath.Path(home, "notifications.json"))
	}

	// 4d0. UI preferences (debug console column widths etc). File-backed so
	// they survive restarts and are shared across browsers.
	uiPrefs, uiPrefsErr := uiprefs.Load()
	if uiPrefsErr != nil {
		logf("uiprefs: load: %v (continuing with empty prefs)", uiPrefsErr)
		uiPrefs, _ = uiprefs.LoadFrom(statepath.Path(home, "uiprefs.json"))
	}

	// 4d0a. Node-system canvas: the hand-edited flow graph and its version
	// snapshots persist server-side (not browser localStorage) so manual
	// edits survive git syncs and every browser pointed at this center sees
	// the same canvas.
	topoStore, topoErr := topologystore.Load()
	if topoErr != nil {
		logf("topologystore: load: %v (continuing with empty store)", topoErr)
		topoStore, _ = topologystore.LoadFrom(statepath.Path(home, "topology.json"))
	}
	// Stale-canvas safeguard: the feature marker is the only mechanism that
	// handles an old canvas now. A canvas saved by a build that predates the
	// current lifecycle branches (deleted分流 / 冷冻倒计时 / 静默截止触发)
	// is backed up and rebuilt from the factory default on load — otherwise
	// the deleted flag and the freeze arm/gates would silently stop being
	// maintained and the quiet-deadline reminder would never fire. Each
	// rebuild keeps its own log line (with the backup path) plus a one-line
	// count.
	logStaleCanvasRebuilds(topoStore.StaleCanvasNotes(), topoStore.StaleCanvasRebuildErr(), logf)

	// 内嵌前端与必需功能标记的一致性：二进制里嵌了更旧的前端时，服务器自己
	// 发出去的每个客户端保存都会被 422 拒绝——刷新页面/注销 SW 都救不了
	//（旧前端就是服务器发的）。启动时大声告警，别让部署偏斜静默卡住用户。
	if warn := webuiBuildInfoWarning(topologystore.RequiredCanvasFeatures()); warn != "" {
		logf("webui: %s", warn)
	}

	// 4d. Global monitoring switch. When off, Center stops the poll cycle and
	// quiet reminders (the poller and reminder queue are gated on
	// mon.Enabled) while connections, event ingestion, the sheet and manual
	// session-test sends keep working. Persisted at ~/.wogo/monitor.json so a
	// restart keeps the chosen state; default is on.
	mon := monitor.New(statepath.Path(home, "monitor.json"))

	// (4f removed: shared plugin auth token. The token only filtered
	// same-host processes that could read the file anyway; dropping it
	// removes a non-zero token persistence path and an unused HTTP header
	// check. pluginpolicy below still enforces agent name + version.)

	// 4g. Sealed plugin identity/version policy (OpenBoss security gate step
	// 2). Compiled into the binary via go:embed from
	// EYE/compatible/compatible.json (the Makefile copies it here before
	// building), so a user cannot edit what a plugin must satisfy. A malformed
	// policy refuses startup: Center must never run without an enforced gate.
	pp, err := pluginpolicy.Load()
	if err != nil {
		return fmt.Errorf("load plugin policy: %w", err)
	}
	logf("plugin policy: name=%s minCompatible=%s", pp.Name, pp.MinCompatible)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 版本检查：启动几秒后首次检查，之后每 6 小时刷新一次；设置页的
	// "检测可更新"标签和升级动作都读这里的状态。
	updater := startUpdateChecker(ctx)

	// Periodic sheet mirror: keeps the persisted forest fresh enough that a
	// crash (which skips the restart-handler save) loses at most one window.
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if err := sh.Save(sheetPath); err != nil {
					pushErr(errCh, fmt.Sprintf("sheet save: %v", err))
				}
			}
		}
	}()

	// 5. Wsserver with event callbacks that mutate sheet and overrides.
	// evaluateSession is bound to the poller once it is constructed (step 7);
	// callbacks invoke it after every state mutation so a session that just
	// became quiet wakes the reminder queue immediately instead of waiting for
	// the next poll cycle. Callbacks cannot fire before the poller exists
	// (the server has not started), so the nil guard is purely defensive.
	var evaluateSession func(sessionID string)
	var ws *wsserver.Server
	// pairModeActive reports whether pairing is actually in force for an agent.
	// Pairing is not configurable: every host that supports it (the eyeconnect
	// whitelist) always pairs while at least one compatible eye is registered.
	// An agent whose plugin is missing or too old to register (PairingReady
	// false) degrades to agent-attribution routing so delivery still works —
	// the UI shows the pairing support status per agent.
	pairModeActive := func(agent string) bool {
		if !eyeconnect.SupportsPairing(agent) {
			return false
		}
		return ws != nil && ws.PairingReady(agent)
	}
	// 4d0b. Node-engine runtime + canvas gateway. The nodelogic runtime binds
	// the real sheet and the action closures (send reminder / boss dispatch /
	// remove). The gateway executes all entry business (activity events, poll
	// results, sweep) through the canvas — there is no hardcoded fallback.
	// 节点引擎错误出口：引擎构建失败、Timer 链执行失败、延迟分支失败、画布
	// 落盘失败都汇总到这里——限频（同文案 1 分钟最多 1 条）后推系统通知 +
	// 日志，双显示（前端拓扑页 toast 同源消费 /api/notifications）。
	nodeErrMu := new(sync.Mutex)
	nodeErrLast := map[string]time.Time{}
	pushNodeError := func(text string) {
		logf("node engine: %s", text)
		nodeErrMu.Lock()
		if time.Since(nodeErrLast[text]) < time.Minute {
			nodeErrMu.Unlock()
			return
		}
		nodeErrLast[text] = time.Now()
		nodeErrMu.Unlock()
		notifStore.Add(fmt.Sprintf("节点引擎：%s", text), "error")
	}
	nodeGW := newNodeEngineGateway(topoStore, pushNodeError)
	// 全局监控闸门：关闭时整个节点系统停机（入口1 事件链、入口2/3 的定时链
	// 与轮询链都不执行）；打开时全部照常。
	nodeGW.SetEnabled(mon.Enabled)
	base.SetErrorReporter(pushNodeError)
	topoStore.OnPersistError = func(err error) { pushNodeError(fmt.Sprintf("画布落盘失败：%v", err)) }
	// 节点直报装配：SessionSheet 写/删、BossQuiet 调
	// base.reportToDebugConsole 把画布自己的动作记进统一 debug 日志（console 的
	// 「节点 · …」行）。没这行注入，上报是空转。
	base.SetReporter(dl)
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		Log: func(sessionID, action, detail string) {
			recordSessionActivity(sessLog, sh, config.DefaultReminderLimit, sessionID, action, detail)
		},
		SendReminder: func(sessionID, text string) bool {
			if ws == nil {
				return false
			}
			s := &wsSender{ws: ws, logf: logf}
			// 回声抑制窗口：与该会话的静默阈值一致（提醒正文回显不该被当成
			// 新活动），与原提醒队列的 suppressUntil 语义相同。
			suppressUntil := int64(0)
			if node, ok := sh.Find(sessionID); ok && node.QuietSeconds > 0 {
				suppressUntil = time.Now().Unix() + int64(node.QuietSeconds)
			}
			return s.SendRemind(context.Background(), sessionID, text, suppressUntil) == nil
		},
		// RemindText 渲染「发送提醒」节点的两份内置文案：监工提示语 / 进度
		// 汇报提示语（与设置页全局文案同名、同模板渲染）。会话上下文取自
		// 会话活动表；查不到记录时用零值（%min 走渲染器的下限 1）。
		RemindText: func(source, sessionID string) string {
			cfgMu.RLock()
			c := cfg
			cfgMu.RUnlock()
			now := time.Now().Unix()
			node, _ := sh.Find(sessionID)
			if source == "progress" {
				var lastPct int
				var lastAt int64
				if node != nil {
					if node.ProgressPercent != nil {
						lastPct = *node.ProgressPercent
					}
					lastAt = node.ProgressReportedAt
				}
				return renderProgressText(c.ProgressReportText, int64(c.ProgressReportRemindMin)*60, lastPct, lastAt, now)
			}
			quietSec, remindedCount := 0, 0
			if node != nil {
				quietSec, remindedCount = node.QuietSeconds, node.ReminderedCount
			}
			return reminder.ReminderText(c.ReminderText, quietSec, remindedCount, config.DefaultReminderLimit)
		},
		Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
			return bossDispatch(eventType, sessionID, detail, sh, ov, cfg, errCh, logf)
		},
		RemoveSession: func(sessionID string) {
			sh.Remove(sessionID)
		},
		// QuerySession 接「查询 EYE」节点：host/agent/sessionID 三键定位，
		// host 用于把查询钉到对应主机的 eye（多主机同 agent 同 ID 时消歧）。
		// 超时/请求失败都归为 timeout（没答上），由入口2 状态机决定怎么处理。
		// 查询顺带拿到的标题/模型/项目不作为 Go 副作用落表：它们随结果包
		// 返回，由画布上的写节点刷新活动表。
		QuerySession: func(host, agent, sessionID string) (string, string, map[string]string) {
			if ws == nil {
				return "timeout", "查询 EYE：Center 未就绪", nil
			}
			logQuery := func(result, detail string) {
				node, _ := sh.Find(sessionID)
				sessLog.Record(ActivityRecord{
					SessionID: sessionID,
					Origin:    activitylog.OriginCenter,
					Action:    activitylog.ActionQueryStatus,
					Result:    result,
					Detail:    detail,
					Snapshot:  activitylog.SnapshotFromNode(node, config.DefaultReminderLimit),
				})
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			sess, err := ws.RequestSessionGetForHost(ctx, host, agent, sessionID)
			if err != nil {
				// 请求没答上（网络错误/超时）统一归 error 类；「问过、不存在」
				// 才是 not_found（走连续次数→deleted 路径）。
				logQuery(activitylog.ResultTimeout, err.Error())
				if dl != nil {
					dl.AppendDecision(agent, sessionID, "poll_error", err.Error())
				}
				return "error", err.Error(), nil
			}
			if sess == nil {
				logQuery(activitylog.ResultNotFound, "not found")
				if dl != nil {
					dl.AppendDecision(agent, sessionID, "poll", "not_found")
				}
				return "not_found", "", nil
			}
			logQuery(activitylog.ResultSuccess, "")
			facts := map[string]string{"title": sess.Title, "model": sess.Model, "project": sess.Project, "projectName": sess.ProjectName}
			if dl != nil {
				dl.AppendDecision(agent, sessionID, "poll", "ok")
			}
			if sess.Archived != nil && *sess.Archived > 0 {
				if dl != nil {
					dl.AppendDecision(agent, sessionID, "poll", "archived")
				}
				return "archived", "", facts
			}
			return "ok", "", facts
		},
	})
	staticHandler := makeStaticHandler()
	if dev {
		if proxy := devViteProxy(); proxy != nil {
			logf("dev: proxying frontend to %s", os.Getenv(devViteProxyEnv))
			staticHandler = proxy
		}
	}
	ws = wsserver.New(wsserver.Config{
		Port:                     listenPort,
		BindHost:                 cfg.BindHost,
		StateDir:                 stateDir,
		Policy:                   pp,
		StaticHandler:            staticHandler,
		SessionEyePairTimeoutSec: cfg.SessionEyePairTimeoutSec,
		EyeIdleEvictionSec:       cfg.EyeDisplayRetentionSec,
		PairingEnabled:           pairModeActive,
		// A session restored from the persisted sheet after a restart has no
		// in-memory attribution until it reports again; recover it from the
		// sheet so delivery (test messages, reminders) keeps working.
		Attribution: func(sessionID string) (string, bool) {
			return sh.AgentForSession(sessionID)
		},
		// Every session-scoped frame carries the reporting eye's identity: the
		// sheet keeps it as the session's routing key (latest reporter wins),
		// and every session-scoped request is sent to that recorded eye first.
		OnSessionEye: func(sessionID, eyeID string) {
			sh.UpdateEyeID(sessionID, eyeID)
		},
		SessionEye: func(sessionID string) string {
			return sh.EyeIDOf(sessionID)
		},
		DebugLog: dl,
		Logger:   logf,
		OnRegister: func(p protocol.RegisterPayload) {
			logf("wsserver: eye registered agent=%s id=%s pid=%d parent=%d dir=%s",
				agentLabel(p.Agent), p.EyeInstanceID, p.EyeProcessId, p.ParentProcessId, p.Directory)
			// Selection is not persisted, so after a restart no eye would be
			// selected and every event would be dropped. Auto-select the first
			// by_host group on first registration to keep the stream flowing.
			if p.GroupingMode == protocol.GroupingModeByHost && p.HostID != "" {
				if sel, _ := ws.SelectedProcessInGroup(p.Agent, string(p.HostID)); sel <= 0 {
					ws.SelectProcessInGroup(p.Agent, string(p.HostID), 0)
				}
			}
		},
		OnDuplicate: func(prev, incoming protocol.RegisterPayload) {
			msg := duplicateMessage(prev, incoming)
			logf("wsserver: %s", msg)
			pushErr(errCh, msg)
		},
		OnActive: func(p protocol.ActivePayload, agent string, host protocol.HostID) {
			// Canvas is the only business path: entry-1 activity events run
			// through the drawn topology. observeActive is the passive side
			// effect — materialize the sheet row and log the activity; it
			// never decides state (that is the canvas's job).
			observeActive(p, agent, sh, sessLog, dl, string(host), config.DefaultReminderLimit)
			// The session's project name rides the owning eye's activity
			// frames; stamp it on the sheet so the Session Sheet can group by
			// project without waiting for a session poll.
			if p.ProjectName != "" {
				sh.UpdateProjectName(p.SessionID, p.ProjectName)
			}
			eventType := activeEventType(p)
			if eventType == "" {
				return
			}
			// 统一字段优先，旧 parentID / ancestors 链在此解析成直接父，随
			// 事件包下发给画布（层级写表由节点链完成）。
			parentID := protocol.DirectParent(p.ParentSessionID, p.ParentID, p.Ancestors)
			if handled, err := dispatchActiveEvent(nodeGW, map[string]any{
				"sessionID":       p.SessionID,
				"eventType":       eventType,
				"toolName":        p.ToolName,
				"agent":           agent,
				"host":            string(host),
				"model":           p.Model,
				"sessionName":     p.SessionName,
				"user":            p.User,
				"tool":            p.Tool,
				"parentSessionID": parentID,
				// reportedParentSessionID 单独保留一份：活动表读取节点会用
				// 记录里的旧 parentSessionID 覆盖同名包字段，写回层级要用
				// 事件上报的原值。
				"reportedParentSessionID": parentID,
			}); err != nil {
				pushErr(errCh, fmt.Sprintf("节点引擎执行 EYE 活动失败: %v", err))
			} else if !handled {
				logf("nodelogic: EYE 活动未处理（画布未保存 flow）：session=%s event=%s", p.SessionID, eventType)
			}
			// Seed the reminder cooldown from persisted state on first
			// reappearance after a restart (no-op otherwise).
			restoreReminder(p.SessionID)
			if evaluateSession != nil {
				evaluateSession(p.SessionID)
			}
		},
		OnAbort: func(p protocol.AbortEventPayload) {
			// A native abort is wired into the boss-stop execution: it enters
			// the canvas as a boss_stop event, so entry-1's bossTool route runs
			// BossStop (置 stopped). Center never sends an abort frame back to
			// the eye — the remote session is only recorded, not terminated.
			if p.SessionID != "" {
				if handled, err := nodeGW.run(map[string]any{
					"sessionID": p.SessionID,
					"eventType": "boss_stop",
					"agent":     p.Agent,
					"host":      p.HostID,
				}); err != nil {
					pushErr(errCh, fmt.Sprintf("节点引擎执行 abort 失败: %v", err))
				} else if !handled {
					logf("nodelogic: abort 未处理（画布未保存 flow）：session=%s", p.SessionID)
				}
			}
			if evaluateSession != nil {
				evaluateSession(p.SessionID)
			}
		},
		OnAbortReceipt: func(sessionID, requestID, eyeInstanceID string) {
			recordSessionActivity(sessLog, sh, config.DefaultReminderLimit, sessionID, activitylog.ActionAbortReceipt,
				fmt.Sprintf("eye %s 已确认终止执行成功 (requestID=%s)", eyeInstanceID, requestID))
		},
		OnIdle: func(p protocol.IdleEventPayload) {
			if evaluateSession != nil {
				evaluateSession(p.SessionID)
			}
		},
		OnDeleted: func(p protocol.DeletedEventPayload) {
			// 状态写入归画布：session_deleted 由入口一 的分流落到 deleted
			// 分支；画布不可用时只记日志，绝不回退 Go 直写。
			dispatchStateEvent(nodeGW, map[string]any{
				"sessionID": p.SessionID,
				"eventType": "session_deleted",
			}, logf, func(msg string) { pushErr(errCh, msg) })
			if evaluateSession != nil {
				evaluateSession(p.SessionID)
			}
		},
		OnSessionInfo: func(p protocol.SessionInfoPayload) {
			if p.Title != "" {
				// Plugin passively reported the session title (rides the
				// envelope's sessionName on every upload once known): record
				// each report so the session log shows the info flowed in.
				dl.Append(debuglog.DebugEvent{
					TS:        time.Now().UnixMilli(),
					Direction: debuglog.DirIn,
					Kind:      debuglog.KindFrame,
					Type:      debuglog.TypeSessionInfo,
					Event:     "session_info",
					SessionID: p.SessionID,
					Detail:    fmt.Sprintf("Eye 上报会话标题：%s", p.Title),
				})
				// The title enters the canvas as a session_info event; the
				// node chain writes it back instead of this observer.
				if handled, err := nodeGW.run(map[string]any{
					"sessionID":   p.SessionID,
					"eventType":   "session_info",
					"sessionName": p.Title,
				}); err != nil {
					pushErr(errCh, fmt.Sprintf("节点引擎执行 session_info 失败: %v", err))
				} else if !handled {
					logf("nodelogic: session_info 未处理（画布未保存 flow）：session=%s", p.SessionID)
				}
			}
		},
		OnMessageReceipt: func(sessionID, taskID, messageType, eyeInstanceID string) {
			recordSessionActivity(sessLog, sh, config.DefaultReminderLimit, sessionID, activitylog.ActionMessageReceipt,
				fmt.Sprintf("eye %s 已确认发送消息执行成功 type=%s (taskID=%s)", eyeInstanceID, messageType, taskID))
		},
		OnCommand: func(p protocol.CommandPayload) {
			// /boss applied: the stop is the canvas's boss-stop event (the
			// drawn flow owns the stop policy) and the quiet override stays a
			// Center-side write — the echoing model is left running; Center
			// never aborts the remote session.
			_ = handleCommand(p, sh, ov, cfg.QuietDefaultMin*60, errCh, func(sessionID string) {
				if handled, err := nodeGW.run(map[string]any{
					"sessionID": sessionID,
					"eventType": "boss_stop",
				}); err != nil {
					pushErr(errCh, fmt.Sprintf("节点引擎执行 boss_stop 失败: %v", err))
				} else if !handled {
					logf("nodelogic: boss_stop 未处理（画布未保存 flow）：session=%s", sessionID)
				}
			})
			if evaluateSession != nil {
				evaluateSession(p.SessionID)
			}
		},
		OnBoss: func(p protocol.BossToolPayload) {
			if p.SessionID == "" {
				return
			}
			if handled, err := nodeGW.run(map[string]any{
				"sessionID": p.SessionID,
				"eventType": "boss_quiet",
				"minutes":   float64(p.Minutes),
				"agent":     p.Agent,
				"host":      p.HostID,
			}); err != nil {
				pushErr(errCh, fmt.Sprintf("节点引擎执行 boss_quiet 失败: %v", err))
			} else if !handled {
				logf("nodelogic: boss_quiet 未处理（画布未保存 flow）：session=%s", p.SessionID)
			}
			if evaluateSession != nil {
				evaluateSession(p.SessionID)
			}
		},
		OnBossStop: func(p protocol.BossStopToolPayload) {
			if p.SessionID != "" {
				// Stop wipes the progress episode (the canvas stop branch does
				// the same via the Clear Progress node; this covers a legacy
				// canvas without it).
				sh.ClearProgress(p.SessionID)
				if handled, err := nodeGW.run(map[string]any{
					"sessionID": p.SessionID,
					"eventType": "boss_stop",
					"agent":     p.Agent,
					"host":      p.HostID,
				}); err != nil {
					pushErr(errCh, fmt.Sprintf("节点引擎执行 boss_stop 失败: %v", err))
				} else if !handled {
					logf("nodelogic: boss_stop 未处理（画布未保存 flow）：session=%s", p.SessionID)
				}
			}
			if evaluateSession != nil {
				evaluateSession(p.SessionID)
			}
		},
		OnBossProgress: func(p protocol.BossProgressToolPayload) {
			if p.SessionID == "" {
				return
			}
			detail := map[string]any{}
			if p.ProgressPercent != nil {
				detail["progressPercent"] = float64(*p.ProgressPercent)
			}
			if p.RemainingSeconds != nil {
				detail["remainingSeconds"] = float64(*p.RemainingSeconds)
			}
			if handled, err := nodeGW.run(map[string]any{
				"sessionID":        p.SessionID,
				"eventType":        "boss_progress",
				"progressPercent":  detail["progressPercent"],
				"remainingSeconds": detail["remainingSeconds"],
				"agent":            p.Agent,
				"host":             p.HostID,
			}); err != nil {
				pushErr(errCh, fmt.Sprintf("节点引擎执行 boss_progress 失败: %v", err))
			} else if !handled {
				logf("nodelogic: boss_progress 未处理（画布未保存 flow）：session=%s", p.SessionID)
			}
		},
		OnError: func(sessionID string, p protocol.ErrorPayload) {
			pushErr(errCh, fmt.Sprintf("[eye] %s: %s", p.Code, p.Message))
			msg := fmt.Sprintf("%s: %s", p.Code, p.Message)
			// Attribute the failure to the session the command was scoped to
			// (passed in by wsserver as the pending request's real session).
			// p.Context is only a free-form capability description, never a
			// sessionID — using it would record a bogus session row (and, for
			// decisions, corrupt the sessionID column with text like
			// "capability oc.session.get failed").
			if sessionID != "" {
				recordSessionActivity(sessLog, sh, config.DefaultReminderLimit, sessionID, activitylog.ActionSystemInformation, msg)
				dl.AppendDecision("", sessionID, "error", msg)
			}
		},
		OnPairedEyeActivity: func(event wsserver.PairedEyeActivity) {
			recordSessionActivity(sessLog, sh, config.DefaultReminderLimit, event.SessionID, event.Action, event.Detail)
		},
		OnInboundFrame: func(env protocol.EventEnvelope) {
			inboundActivityRecord(sessLog, sh, config.DefaultReminderLimit, env)
		},
	})
	// DebugEvent.Project is stamped from the sheet's Node.Project — the
	// agent-reported project identity saved by the poller on each successful
	// poll — with the latest event directory as fallback when the sheet has
	// nothing yet.
	ws.SetProjectResolver(func(sessionID string) string {
		node, ok := sh.Find(sessionID)
		if !ok {
			return ""
		}
		return node.Project
	})

	// 5b. Web/API endpoints consumed by the React front-end.
	agentMd := newAgentMdStore()
	initAgentMdWiring(ws, agentMd, config.DefaultAgentMdCheckIntervalMin, logf)
	registerAgentMdHandlers(ws, agentMd, logf)
	// 5b1. Added-agent registry: which agents are shown in the sidebar.
	agentReg, regErr := agentregistry.Load(statepath.Path(home, agentregistry.FileName))
	if regErr != nil {
		logf("agentregistry: load: %v (starting empty)", regErr)
		agentReg = agentregistry.New(statepath.Path(home, agentregistry.FileName))
	}
	registerAgentRegistryHandlers(ws, agentReg)
	registerAgentControlHandlers(ws, logf)
	// 5b1a. 功能测试记录: manual feature-test bookkeeping from the settings
	// dialog. Drafts live in memory; 保存记录 persists them.
	pluginTestStore, ptErr := plugintest.Load(statepath.Path(home, plugintest.FileName))
	if ptErr != nil {
		logf("plugintest: load: %v (starting empty)", ptErr)
		pluginTestStore = plugintest.New(statepath.Path(home, plugintest.FileName))
	}
	registerPluginTestHandlers(ws, pluginTestStore, logf)
	registerStateHandler(ws, sh, bootedAtMs, agentMd, agentReg, cfg.ScanRoot, func() (string, string) {
		cfgMu.RLock()
		c := cfg
		cfgMu.RUnlock()
		return c.ProgressDisplayStates, c.QuietCountdownHiddenStates
	}, logf)
	ws.RegisterHandler("/api/agent/functions", agentFunctionsHandler(ws))
	registerSelectHandler(ws)
	// 5b2. Debug window endpoints (EYE/Debug.md): REST capture control/history
	// plus the live WebSocket stream consumed by the debug window UI.
	registerDebugHandlers(ws, dl)
	// 5b3. Global monitoring switch endpoints: GET state, POST enable/disable.
	registerMonitorHandlers(ws, mon, sh)
	// POST /api/eye/hook?agent=<name> — lifecycle events pushed by
	// agent-native hooks (CodeBuddy/Codex SessionStart, UserPromptSubmit,
	// Stop, StopFailure, SessionEnd). The body is the SAME unified
	// EYE → Center envelope the sockets use (20260904 unified-message-format
	// §5); only the transport differs (one-shot HTTP instead of a long-lived
	// WS), so Center can build the sheet without any SSE subscription on the
	// eye side. The URL ?agent= is the authoritative routing identity — the
	// body's agentType is cross-checked, never trusted.
	ws.RegisterHandler("/api/eye/hook", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		// (Auth gate removed — see comment on the deleted requireAuthToken.)
		agent := r.URL.Query().Get("agent")
		if agent == "" {
			http.Error(w, "agent required", http.StatusBadRequest)
			return
		}
		// An agent that reports lifecycle activity becomes visible in the
		// sidebar even without an install record (activity-driven display).
		if err := agentReg.Add(agent); err != nil {
			logf("agentregistry: auto-add %s: %v", agent, err)
		}
		var env protocol.EventEnvelope
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		// Hook scripts (chatgpt/workbuddy) construct the envelope from agent
		// native input that has no hostID, so env.Host is empty. The unified
		// envelope requires a non-empty host, but the hook transport is
		// one-shot HTTP from the same machine as Center — fill the server-side
		// host-id (~/.openboss/host-id) as a fallback, mirroring what WS eyes
		// do via readOrCreateHostID. Without this the hook is 400-rejected
		// and the session never enters the sheet (chatgpt has no other path).
		if env.Host == "" {
			if raw, rErr := os.ReadFile(statepath.Path(home, "host-id")); rErr == nil {
				env.Host = string(bytes.TrimSpace(raw))
			}
		}
		if !env.Valid() || !protocol.AcceptedEventType(env.Event.Type) {
			http.Error(w, "invalid unified envelope", http.StatusBadRequest)
			return
		}
		if env.AgentType != "" && env.AgentType != agent {
			http.Error(w, "agentType mismatch (URL ?agent= is authoritative)", http.StatusBadRequest)
			return
		}
		if env.SessionID == "" {
			http.Error(w, "sessionID required", http.StatusBadRequest)
			return
		}
		detail, err := env.Event.DetailObject()
		if err != nil {
			http.Error(w, "bad event detail", http.StatusBadRequest)
			return
		}
		// The host the hook session belongs to: the hook source asserts it
		// (hostID), Center does not guess. Stamped on the session node so a
		// multi-host deployment keeps every session attributed to its host.
		hookHost := string(hookSourceFromEnvelope(env, detail).HostID)
		cwd := detail.Str("directory")
		if cwd == "" {
			cwd = detail.Str("cwd")
		}
		transcriptPath := detail.Str("transcript_path")
		name := env.SessionName
		if name == "" {
			name = detail.Str("session_name")
		}
		model := detail.Str("model")
		toolName := detail.Str("toolName")
		if toolName == "" {
			toolName = detail.Str("tool_name")
		}
		// 画布是唯一业务路径：hook 生命周期事件也走节点引擎；任何未处理
		// （无 flow）都显式告警，不再回退到硬编码业务。
		runCanvas := func(event map[string]any) {
			if handled, err := dispatchActiveEvent(nodeGW, event); err != nil {
				pushErr(errCh, fmt.Sprintf("节点引擎执行 hook 活动失败: %v", err))
			} else if !handled {
				logf("nodelogic: hook 活动未处理（画布未保存 flow）：session=%s", env.SessionID)
			}
		}
		// 统一日志捕获：hook 走的是统一信封（20260904 unified-message-format
		// §5），和连接事件同源同语义。此前只登记进旧 activitylog，统一 debug
		// 日志（会话详情实时日志 + subFunction 监控表的数据源）看不到
		// chatgpt 的 hook 事件。这里与 wsserver 的 captureInbound 对齐：按
		// event.type 归类成 KindFrame + 对应 debuglog type 写入底账。
		captureHookFrame := func() {
			t, ok := hookDebugType(env.Event.Type)
			if !ok {
				return
			}
			dl.Append(debuglog.DebugEvent{
				TS:        protocol.Now(),
				Direction: debuglog.DirIn,
				Kind:      debuglog.KindFrame,
				Type:      t,
				SessionID: env.SessionID,
				Agent:     agent,
				HostID:    hookHost,
				Event:     env.Event.Type,
				Detail:    hookDebugDetail(env.Event.Type, detail, toolName),
			})
		}
		// A complete source identity binds only to its exact WebSocket eye.
		// Legacy and unverified hooks retain directory/agent fallback behavior.
		hookSource := hookSourceFromEnvelope(env, detail)
		bindHookSource(ws, env.SessionID, agent, cwd, hookSource)
		// The session name is resolved here, not in the eye: WorkBuddy
		// writes the ai-title record asynchronously after the turn starts, so
		// the hook that fired before the title existed must pick it up on a
		// later event. Re-resolving on every event makes that eventual, and
		// the resolved value rides the canvas event packet (the canvas node
		// writes it back to the sheet).
		resolveName := func() string {
			if name == "" && transcriptPath != "" {
				name = readTranscriptTitle(transcriptPath)
			}
			if name == "" && agent == "workbuddy" {
				name = findWorkBuddyTranscriptTitle(env.SessionID)
			}
			return name
		}
		name = resolveName()
		if name == "" && transcriptPath != "" {
			// The title may land a few seconds after the event that created
			// the session (WorkBuddy generates it asynchronously); a short
			// retry chain covers the delay without holding the hook. The late
			// title re-enters the canvas as a session_info event, so the sheet
			// write still happens on the node flow.
			tp := transcriptPath
			id := env.SessionID
			go func() {
				for _, delay := range []time.Duration{5 * time.Second, 20 * time.Second, 60 * time.Second} {
					time.Sleep(delay)
					if n := readTranscriptTitle(tp); n != "" {
						runCanvas(map[string]any{"sessionID": id, "eventType": "session_info", "sessionName": n})
						return
					}
				}
			}()
		}
		// 名称/模型随画布事件包下发，由节点链写回活动表（observeActive 不再直写）。
		// Lifecycle events carry the same activity semantics as the live-eye
		// stream, so they run the same observe + canvas path: a user message
		// revives a stopped session and resets the reminder episode, a tool
		// call resets it too (and a non-OpenBoss tool also revives), while
		// plain terminal-ish events keep the quiet clock ticking (hook type
		// mapping per unified-message-format §5: UserPromptSubmit →
		// user_text_input, Pre/PostToolUse → agent_tool_call, SessionStart/
		// Stop/SubagentStop → agent_text_output, StopFailure →
		// agent_system_info (log-only), SessionEnd → session_deleted).
		switch env.Event.Type {
		case protocol.EventUserTextInput:
			captureHookFrame()
			// 直接父会话 ID 与 WS 路径同源（统一字段 parentSessionID，旧
			// ancestors/parentID 兼容）：子会话事件靠它在活动表里挂到父节点，
			// 入口1 的 child 判断才有据可查。
			observeActive(protocol.ActivePayload{SessionID: env.SessionID, User: true, Model: model, ParentSessionID: hookParent(detail)}, agent, sh, sessLog, dl, hookHost, config.DefaultReminderLimit)
			runCanvas(map[string]any{"sessionID": env.SessionID, "eventType": "user_text_input", "agent": agent, "host": hookHost, "model": model, "sessionName": name, "user": true, "parentSessionID": hookParent(detail), "reportedParentSessionID": hookParent(detail)})
		case protocol.EventAgentToolCall:
			captureHookFrame()
			observeActive(protocol.ActivePayload{SessionID: env.SessionID, Tool: true, ToolName: toolName, ParentSessionID: hookParent(detail)}, agent, sh, sessLog, dl, hookHost, config.DefaultReminderLimit)
			runCanvas(map[string]any{"sessionID": env.SessionID, "eventType": "agent_tool_call", "toolName": toolName, "agent": agent, "host": hookHost, "model": model, "sessionName": name, "tool": true, "parentSessionID": hookParent(detail), "reportedParentSessionID": hookParent(detail)})
		case protocol.EventAgentTextOutput:
			captureHookFrame()
			// Proves the session is alive: the session started, the agent
			// finished a reply, or a subagent wrapped up. State handling
			// (boss-stopped ignore vs revive) is decided by the canvas
			// entry-1 chains, which read the true current state.
			observeActive(protocol.ActivePayload{SessionID: env.SessionID, ParentSessionID: hookParent(detail)}, agent, sh, sessLog, dl, hookHost, config.DefaultReminderLimit)
			runCanvas(map[string]any{"sessionID": env.SessionID, "eventType": "agent_text_output", "agent": agent, "host": hookHost, "model": model, "sessionName": name, "parentSessionID": hookParent(detail), "reportedParentSessionID": hookParent(detail)})
		case protocol.EventAgentSystemInfo:
			// 宿主报错（claude / chatgpt / workbuddy 的 StopFailure 等）：
			// 系统信息，只记日志——不刷静默时钟、不复位提醒轮次，也不复活。
			captureHookFrame()
			reason := detail.Str("reason")
			message := detail.Str("error")
			observeActive(protocol.ActivePayload{SessionID: env.SessionID, System: true, Reason: reason, Message: message, Directory: cwd, Model: model, ParentSessionID: hookParent(detail)}, agent, sh, sessLog, dl, hookHost, config.DefaultReminderLimit)
			runCanvas(map[string]any{"sessionID": env.SessionID, "eventType": "agent_system_info", "agent": agent, "host": hookHost, "model": model, "sessionName": name, "reason": reason, "message": message, "parentSessionID": hookParent(detail), "reportedParentSessionID": hookParent(detail)})
		case protocol.EventError:
			// 入口一目前没有 error 出口：这里只记帧，会话状态由轮询（查询失败→error）决定。
			captureHookFrame()
			runCanvas(map[string]any{"sessionID": env.SessionID, "eventType": "error", "agent": agent, "host": hookHost})
		case protocol.EventSessionDeleted:
			// 与 WS 路径 OnDeleted 同语义：session_deleted 交给画布入口一
			// 的 deleted 分支落状态；画布不可用时只记日志。
			captureHookFrame()
			dispatchStateEvent(nodeGW, map[string]any{
				"sessionID": env.SessionID,
				"eventType": "session_deleted",
				"agent":     agent,
				"host":      hookHost,
			}, logf, func(msg string) { pushErr(errCh, msg) })
			if evaluateSession != nil {
				evaluateSession(env.SessionID)
			}
		case protocol.EventSessionAbort:
			// hook 的中止与 WS OnAbort 同语义：接到 Boss Stop 执行。
			captureHookFrame()
			runCanvas(map[string]any{"sessionID": env.SessionID, "eventType": "boss_stop", "agent": agent, "host": hookHost})
		case protocol.EventBossQuiet, protocol.EventBossStop, protocol.EventBossProgress:
			// hook 传输的 boss 工具调用与 WS OnBoss/OnBossStop/OnBossProgress
			// 同语义：参数展开进事件包，入口1 的 boss工具 路由直连 调用boss工具。
			captureHookFrame()
			call := map[string]any{"sessionID": env.SessionID, "eventType": env.Event.Type, "agent": agent, "host": hookHost}
			switch env.Event.Type {
			case protocol.EventBossQuiet:
				var p protocol.BossQuietDetail
				if detail.Parse(&p) == nil && p.Minutes > 0 {
					call["minutes"] = float64(p.Minutes)
				}
			case protocol.EventBossProgress:
				var p protocol.BossProgressDetail
				if detail.Parse(&p) == nil {
					if p.ProgressPercent != nil {
						call["progressPercent"] = float64(*p.ProgressPercent)
					}
					if p.RemainingSeconds != nil {
						call["remainingSeconds"] = float64(*p.RemainingSeconds)
					}
				}
			}
			runCanvas(call)
		default:
			// Unknown lifecycle event: accept and ignore so eye scripts
			// never block on a 4xx from a newly added hook event.
		}
		// A verified hook claim names the session's owner eye: record it exactly
		// like an observed frame does (the sheet node exists by now — the
		// branches above upserted it), so hook-reported sessions follow the same
		// routing rules as WebSocket-observed ones.
		if eyeID, ok := ws.MatchSessionSource(agent, hookSource); ok {
			sh.UpdateEyeID(env.SessionID, eyeID)
		}
		// Event-driven reminder evaluation: the moment any activity lands,
		// re-check this session for quiet-threshold eligibility instead of
		// waiting for the next poll cycle. The queue's pending set dedupes
		// against the periodic walk, so this cannot double-send.
		if evaluateSession != nil {
			evaluateSession(env.SessionID)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	// POST /api/session/evaluate — kept as an explicit API for an immediate
	// per-session evaluation. The UI no longer calls it (the canvas 1s Timer
	// owns the quiet-deadline trigger); external callers can still ask Center
	// to run the drawn evaluation now. Idempotent: the reminder queue dedupes
	// by session.
	ws.RegisterHandler("/api/session/evaluate", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			SessionID string `json:"sessionID"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		if req.SessionID == "" {
			http.Error(w, "sessionID required", http.StatusBadRequest)
			return
		}
		if evaluateSession != nil {
			evaluateSession(req.SessionID)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	// 5c. Global-config editor: GET returns the editable fields (label/help/
	// range), the current values and the config file path; POST persists a
	// new set of values via config.Save and hot-reloads the live reminder
	// queue's template so updates take effect without a Center restart.
	var rmdq *reminder.Queue
	ws.RegisterHandler("/api/config", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method {
		case http.MethodGet:
			cfg, err := config.Load()
			if err != nil {
				def, defErr := config.Defaults()
				if defErr != nil {
					http.Error(w, defErr.Error(), http.StatusInternalServerError)
					return
				}
				cfg = def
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
			toolGuideStale, toolGuideAt, staleErr := toolGuideStaleness()
			if staleErr != nil {
				toolGuideStale = false
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"fields":               fields,
				"path":                 path,
				"version":              Version,
				"reminderText":         cfg.ReminderText,
				"progressReportText":   cfg.ProgressReportText,
				"mergedReminderText":   cfg.MergedReminderText,
				"agentMdText":          cfg.AgentMdText,
				"toolGuideText":        cfg.ToolGuideText,
				"toolGuideStale":       toolGuideStale,
				"toolGuideInstalledAt": toolGuideAt,
				// 特殊 state 标记的两份状态清单（会话列表按清单判定显示）。
				"progressDisplayStates":      cfg.ProgressDisplayStates,
				"quietCountdownHiddenStates": cfg.QuietCountdownHiddenStates,
			})
		case http.MethodPost:
			var req struct {
				Values                     map[string]int `json:"values"`
				ReminderText               *string        `json:"reminderText"`
				ProgressReportText         *string        `json:"progressReportText"`
				MergedReminderText         *string        `json:"mergedReminderText"`
				AgentMdText                *string        `json:"agentMdText"`
				ToolGuideText              *string        `json:"toolGuideText"`
				ProgressDisplayStates      *string        `json:"progressDisplayStates"`
				QuietCountdownHiddenStates *string        `json:"quietCountdownHiddenStates"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad body", http.StatusBadRequest)
				return
			}
			loaded, err := config.Load()
			if err != nil {
				def, defErr := config.Defaults()
				if defErr != nil {
					http.Error(w, defErr.Error(), http.StatusInternalServerError)
					return
				}
				loaded = def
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
				f.Set(&loaded, v)
			}
			if !valid {
				return
			}
			if req.ReminderText != nil {
				loaded.ReminderText = *req.ReminderText
			}
			if req.ProgressReportText != nil {
				loaded.ProgressReportText = *req.ProgressReportText
			}
			if req.MergedReminderText != nil {
				loaded.MergedReminderText = *req.MergedReminderText
			}
			if req.AgentMdText != nil {
				loaded.AgentMdText = *req.AgentMdText
			}
			if req.ToolGuideText != nil {
				loaded.ToolGuideText = *req.ToolGuideText
			}
			// 特殊 state 标记：先校验状态名再落盘（分号分隔、去空白、空清单
			// 表示「没有状态命中」）。校验失败原样回 400 + 文案，设置页直接显示。
			lists := []struct {
				label string
				value *string
				dst   *string
			}{
				{"有任务进度数据时优先显示进度的状态", req.ProgressDisplayStates, &loaded.ProgressDisplayStates},
				{"不显示静默倒计时的状态", req.QuietCountdownHiddenStates, &loaded.QuietCountdownHiddenStates},
			}
			for _, l := range lists {
				if l.value == nil {
					continue
				}
				if err := config.ValidateStateList(*l.value); err != nil {
					http.Error(w, l.label+": "+err.Error(), http.StatusBadRequest)
					return
				}
				*l.dst = config.NormalizeStateList(*l.value)
			}
			if err := config.Save(loaded); err != nil {
				http.Error(w, "save: "+err.Error(), http.StatusInternalServerError)
				return
			}
			// Hot-reload the live config so a text edit takes effect on the very
			// next observe/send decision — no Center restart needed.
			cfgMu.Lock()
			cfg = loaded
			cfgMu.Unlock()
			if rmdq != nil {
				rmdq.SetTemplate(loaded.ReminderText)
			}
			w.WriteHeader(http.StatusOK)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	// 5c2. Config reset: restore defaults for the numeric fields, the
	// reminder prompt, or the whole file, per scope, for the settings UI's
	// "恢复默认" buttons. Writes the config file and hot-reloads the live
	// reminder queue's template so changes apply without a Center restart.
	configPath, configPathErr := config.Path()
	if configPathErr != nil {
		configPath = ""
	}
	registerConfigResetHandler(ws, configPath, func(c config.Config) {
		if rmdq != nil {
			rmdq.SetTemplate(c.ReminderText)
		}
		// Hot-reload the live config after a reset too, so a pairing toggle
		// turned off by "恢复默认" takes effect without a Center restart.
		cfgMu.Lock()
		cfg = c
		cfgMu.Unlock()
	})
	// 5d. Plugin catalog for the settings plugin panel. Built by scanning
	// eye/<agent>/ for manifests (the supported-agent list), then evaluating
	// each manifest's detect rules against the machine: every supported agent
	// is reported with an explicit status — ok / not_installed / outdated /
	// name_mismatch / invalid — instead of silently omitting missing plugins.

	// versionOrDash renders a version string, or "—" when empty.
	versionOrDash := func(version string) string {
		if version == "" {
			return "—"
		}
		return version
	}
	ws.RegisterHandler("/api/plugins", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		type pluginJSON struct {
			Name        string `json:"name"`
			Status      string `json:"status"`
			Version     string `json:"version"`
			Detail      string `json:"detail"`
			InstallPath string `json:"installPath,omitempty"`
			BundlePath  string `json:"bundlePath,omitempty"`
		}
		in, err := gatherInstallInputs()
		agents, err := installer.SupportedAgents(in)
		if err != nil {
			writeInstallError(w, pluginErrorText(err))
			return
		}
		plugins := []pluginJSON{}
		for _, agent := range agents {
			inst, err := installer.CheckInstalled(in, agent, "")
			if err != nil {
				plugins = append(plugins, pluginJSON{
					Name:   agent,
					Status: "invalid",
					Detail: "检测失败: " + err.Error(),
				})
				continue
			}
			switch {
			case !inst.Found:
				plugins = append(plugins, pluginJSON{
					Name:   agent,
					Status: "not_installed",
					Detail: "插件: " + agent + "\n安装状态: 未安装",
				})
			case inst.ContentChecked && !inst.ContentMatched:
				// 文件存在但内容/版本与当前存档不一致（陈旧安装）：不能算
				// "已安装"，必须提示重新安装，否则插件静默带着旧行为。
				plugins = append(plugins, pluginJSON{
					Name:        agent,
					Status:      "outdated",
					Version:     inst.Version,
					InstallPath: inst.InstallPath,
					Detail: "插件: " + agent + "\n安装状态: 已安装但与当前插件存档不一致（已安装 " +
						versionOrDash(inst.Version) + "，当前存档 " + inst.ArchiveVersion + "）\n请重新安装插件",
				})
			case !inst.NameOK:
				plugins = append(plugins, pluginJSON{
					Name:    agent,
					Status:  "name_mismatch",
					Version: inst.Version,
					Detail:  "插件: " + agent + "\n安装状态: 命名不符合规范\n当前路径: " + inst.InstallPath,
				})
			case inst.Version == "":
				plugins = append(plugins, pluginJSON{
					Name:        agent,
					Status:      "invalid",
					InstallPath: inst.InstallPath,
					Detail:      "插件: " + agent + "\n安装状态: 无法读取版本（bundle 可能损坏）",
				})
			default:
				plugins = append(plugins, pluginJSON{
					Name:        agent,
					Status:      "ok",
					Version:     inst.Version,
					InstallPath: inst.InstallPath,
					Detail:      "插件: " + agent + "\n安装状态: 已安装\n版本: " + inst.Version,
				})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"plugins": plugins})
	})

	// 5e. Per-session edit: persist a quiet-time override and/or stop state
	// from the session-edit modal in the React UI.
	ws.RegisterHandler("/api/session/update", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			SessionID    string `json:"sessionID"`
			QuietSeconds *int   `json:"quietSeconds"`
			Stopped      *bool  `json:"stopped"`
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
		if req.Stopped != nil {
			// 恢复不再由 Go 直写：真实活动（用户消息/工具调用）会走画布复活。
			if !*req.Stopped {
				http.Error(w, "stopped=false 已停用：会话恢复由真实活动触发", http.StatusGone)
				return
			}
			// 旧客户端（EYE 插件）仍用 stopped=true 停止：转画布 Boss Stop，
			// 保持「停止必须走节点」的约定。
			agent, hostID := "", ""
			if node, ok := sh.Find(req.SessionID); ok {
				agent, hostID = node.Agent, node.HostID
			}
			handled, err := nodeGW.runUser(map[string]any{
				"sessionID": req.SessionID,
				"eventType": "boss_stop",
				"agent":     agent,
				"host":      hostID,
			})
			if err != nil {
				http.Error(w, "Boss Stop 执行失败: "+err.Error(), http.StatusInternalServerError)
				return
			}
			if !handled {
				http.Error(w, "画布未保存 flow，无法执行 Boss Stop", http.StatusServiceUnavailable)
				return
			}
			if evaluateSession != nil {
				evaluateSession(req.SessionID)
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if req.QuietSeconds != nil {
			secs := *req.QuietSeconds
			if secs < 0 {
				http.Error(w, "quietSeconds must be >= 0", http.StatusBadRequest)
				return
			}
			// Setting a session to the system default is the same as not
			// overriding it; drop any stored override so it inherits the default.
			if secs == cfg.QuietDefaultMin*60 {
				if err := ov.Delete(req.SessionID); err != nil {
					http.Error(w, "override delete: "+err.Error(), http.StatusInternalServerError)
					return
				}
			} else if err := ov.Set(req.SessionID, secs, protocol.Now()); err != nil {
				http.Error(w, "override write: "+err.Error(), http.StatusInternalServerError)
				return
			}
			if node, ok := sh.Find(req.SessionID); ok {
				node.QuietSeconds = secs
			}
		}
		w.WriteHeader(http.StatusOK)
	})

	// UI 的 Boss Stop 按钮：不另写逻辑，直接把 boss_stop 事件交给画布
	//（入口1 的 boss工具 路由 → Session Sheet 写 stopped+#f07900）。
	// 只落本侧状态，不向对端 eye 发中止。
	ws.RegisterHandler("/api/session/boss-stop", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var req struct {
			SessionID string `json:"sessionID"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if req.SessionID == "" {
			writeJSONError(w, http.StatusBadRequest, "sessionID required")
			return
		}
		node, ok := sh.Find(req.SessionID)
		if !ok || node == nil {
			writeJSONError(w, http.StatusNotFound, "session 未找到或已删除")
			return
		}
		handled, err := nodeGW.runUser(map[string]any{
			"sessionID": req.SessionID,
			"eventType": "boss_stop",
			"agent":     node.Agent,
			"host":      node.HostID,
		})
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, fmt.Sprintf("Boss Stop 执行失败: %v", err))
			return
		}
		if !handled {
			writeJSONError(w, http.StatusServiceUnavailable, "画布未保存 flow，无法执行 Boss Stop")
			return
		}
		if evaluateSession != nil {
			evaluateSession(req.SessionID)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "Boss Stop 已执行"})
	})

	ws.RegisterHandler("/api/session/purge", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Agent string `json:"agent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		// Single user cleanup action: evict every session of the requested
		// agent, states and subtrees alike (empty agent = every agent). Center
		// deliberately has no notion of which states are "finished" — the
		// canvas's own terminal-grace eviction is the other, automatic half of
		// cleanup.
		removed := sh.RemoveAllFor(req.Agent)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]int{"removed": removed})
	})

	// 5f. Eye-plugin install details for the settings plugin panel: the
	// eye version, the resolved source bundle path, the install directory,
	// and the raw js source so the UI can offer a manual download. Source and
	// target paths come from the agent's manifest, not hardcoded layouts.
	ws.RegisterHandler("/api/plugin/detail", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		agent := r.URL.Query().Get("agent")
		if agent == "" {
			agent = "opencode"
		}
		version := r.URL.Query().Get("version")
		versionID := ws.EyeVersions()[agent]
		if versionID == "" {
			versionID = "unknown"
		}
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			http.Error(w, pluginErrorText(inErr), http.StatusInternalServerError)
			return
		}
		plan, err := installer.BuildPlan(in, agent, version)
		if err != nil {
			http.Error(w, pluginErrorText(err), http.StatusInternalServerError)
			return
		}
		jsPath := firstPayloadSource(plan)
		src := ""
		if bundlePath := firstBundleSource(plan); bundlePath != "" {
			if data, readErr := readFileCapped(bundlePath, maxPluginBytes); readErr == nil {
				src = string(data)
			}
		}
		type opJSON struct {
			Op       string          `json:"op"`
			Src      string          `json:"src,omitempty"`
			SrcIsDir bool            `json:"srcIsDir,omitempty"`
			Dst      string          `json:"dst,omitempty"`
			Path     string          `json:"path,omitempty"`
			From     string          `json:"from,omitempty"`
			To       string          `json:"to,omitempty"`
			Key      string          `json:"key,omitempty"`
			Value    json.RawMessage `json:"value,omitempty"`
		}
		ops := make([]opJSON, 0, len(plan.Ops))
		for _, op := range plan.Ops {
			o := opJSON{
				Op:    op.Op,
				Src:   op.SrcAbs,
				Dst:   op.DstAbs,
				Path:  op.PathAbs,
				From:  op.From,
				To:    op.To,
				Key:   op.Key,
				Value: op.Value,
			}
			if op.Op == "copyDir" {
				o.SrcIsDir = true
			}
			ops = append(ops, o)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":      versionID,
			"versionLabel": plan.VersionLabel,
			"jsPath":       jsPath,
			"installPath":  firstCopyDestination(plan),
			"jsSource":     src,
			"operations":   ops,
			"restartHint":  plan.Manifest.RestartHint,
		})
	})

	// 5g. Eye-plugin (re)install: mode "auto" executes the agent's manifest
	// operations and best-effort restarts the manifest-declared process; mode
	// "manual" performs no install and lets the UI offer the bundle for
	// download via /api/plugin/download.
	ws.RegisterHandler("/api/plugin/install", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var req struct {
			Agent   string `json:"agent"`
			Mode    string `json:"mode"`
			Version string `json:"version"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		if req.Agent == "" {
			req.Agent = "opencode"
		}
		if req.Mode == "manual" {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "manual"})
			return
		}
		if req.Mode != "auto" {
			http.Error(w, `mode must be "auto" or "manual"`, http.StatusBadRequest)
			return
		}
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			writeInstallError(w, pluginErrorText(inErr))
			return
		}
		plan, err := installer.BuildPlan(in, req.Agent, req.Version)
		if err != nil {
			writeInstallError(w, pluginErrorText(err))
			return
		}
		// fetchAgentMd ops source the block body from live Center config —
		// the per-agent md file the plugin package used to ship is gone. The
		// fetcher reads config fresh each time so an in-flight config edit
		// (or the next center upgrade) takes effect on the next install.
		plan.Fetcher = func(agent string) (string, error) {
			cfg, err := config.Load()
			if err != nil {
				return "", err
			}
			body := cfg.AgentMdText
			if body == "" {
				body = config.EmbeddedAgentMdText()
			}
			return body, nil
		}
		// toolGuide ops deploy the current ToolGuideText next to the plugin
		// entry (tool-guide.md) — the plugins read it at startup as their
		// tool description. Same live-config rationale as plan.Fetcher.
		plan.GuideFetcher = func() (string, error) {
			cfg, err := config.Load()
			if err != nil {
				return "", err
			}
			body := cfg.ToolGuideText
			if body == "" {
				body = config.EmbeddedToolGuideText()
			}
			return body, nil
		}
		guideOpInPlan := false
		for _, op := range plan.Ops {
			if op.Op == "toolGuide" {
				guideOpInPlan = true
				break
			}
		}
		if err := installer.ApplyManifest(plan); err != nil {
			writeInstallError(w, pluginErrorText(err))
			return
		}
		if guideOpInPlan {
			// The deployed guide now matches the current text — refresh the
			// global snapshot so the settings page stops flagging staleness.
			if snapErr := writeToolGuideSnapshot(); snapErr != nil {
				logf("toolguide: snapshot write failed: %v", snapErr)
			}
		}
		var (
			hookCount   int
			hookAuthErr error
		)
		if req.Agent == "chatgpt" {
			client, clientErr := codexhooks.New()
			if clientErr != nil {
				writeInstallError(w, clientErr.Error())
				return
			}
			if err := client.SyncPlugin(r.Context()); err != nil {
				writeInstallError(w, err.Error())
				return
			}
			// 授权不再是单独一步：插件刚加载完就把它的 hooks 全部授信。失败
			// 不拦安装（文件已经落盘），原因带回去，UI 在那一步里给手动重试。
			inspection, authErr := client.AutoAuthorize(r.Context(), "")
			hookCount, hookAuthErr = len(inspection.Hooks), authErr
		}
		// ChatGPT needs a second, separately consented hook-authorization phase
		// before it can report sessions. Do not present it as fully taken over
		// until that phase succeeds.
		if req.Agent == "chatgpt" {
			// 自动授权成功才代表它真的能上报会话；失败就先不加进注册表，等
			// 用户在步骤里手动授权后由 /api/chatgpt/hooks/authorize 补上。
			if hookAuthErr == nil {
				if err := agentReg.Add("chatgpt"); err != nil {
					logf("agentregistry: add after install chatgpt: %v", err)
				}
			}
		} else if err := agentReg.Add(req.Agent); err != nil {
			logf("agentregistry: add after install %s: %v", req.Agent, err)
		}
		warning := ""
		if plan.Manifest.Restart != nil && plan.Manifest.Restart.Process != "" {
			var logBuf strings.Builder
			restartErr := installer.RestartDeclared(installer.DefaultRunner(), log.New(&logBuf, "", 0), plan.Manifest.Restart.Process)
			if restartErr != nil {
				warning = fmt.Sprintf("安装成功但重启 %s 失败: %v", plan.Manifest.Restart.Process, restartErr)
			} else if msg := strings.TrimSpace(logBuf.String()); msg != "" {
				warning = msg
			}
		}
		installedAt := firstCopyDestination(plan)
		resp := map[string]any{
			"ok":      true,
			"message": fmt.Sprintf("插件已安装到 %s", installedAt),
		}
		// Which software the user must restart for the new plugin to load.
		// Declared per manifest: Center can only restart some hosts, and the
		// agent id is not the user-facing app name.
		if plan.Manifest.RestartHint != "" {
			resp["restartHint"] = plan.Manifest.RestartHint
		}
		if plan.VersionLabel != "" {
			resp["versionLabel"] = plan.VersionLabel
			resp["message"] = fmt.Sprintf("插件（%s）已安装到 %s", plan.VersionLabel, installedAt)
		}
		if req.Agent == "chatgpt" {
			resp["restartRequired"] = true
			resp["hookCount"] = hookCount
			if hookAuthErr != nil {
				resp["hookAuthorization"] = "failed"
				resp["hookAuthorizationError"] = hookAuthErr.Error()
				resp["message"] = "插件文件已安装，但 hooks 自动授权失败。请展开「Hooks 授权」这一步手动授权，再完整退出并重新打开 ChatGPT。"
			} else {
				resp["hookAuthorization"] = "done"
				resp["message"] = fmt.Sprintf("插件文件已安装，%d 条 hooks 已授权。请完整退出并重新打开 ChatGPT。", hookCount)
			}
		}
		if warning != "" {
			resp["warning"] = warning
		}
		_ = json.NewEncoder(w).Encode(resp)
	})

	// ChatGPT/Codex keeps plugin hook execution permission separate from plugin
	// installation. These endpoints expose only this plugin's loaded hook
	// commands and require a separate user-confirmed authorize request.
	ws.RegisterHandler("/api/chatgpt/hooks/inspect", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Cwd string `json:"cwd"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		client, err := codexhooks.New()
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		inspection, err := client.Inspect(r.Context(), req.Cwd)
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "inspection": inspection})
	})
	ws.RegisterHandler("/api/chatgpt/hooks/authorize", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Cwd     string   `json:"cwd"`
			Keys    []string `json:"keys"`
			Consent bool     `json:"consent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !req.Consent {
			writeJSONError(w, http.StatusBadRequest, "explicit hook consent is required")
			return
		}
		client, err := codexhooks.New()
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		inspection, err := client.Authorize(r.Context(), req.Cwd, req.Keys)
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, err.Error())
			return
		}
		if err := agentReg.Add("chatgpt"); err != nil {
			logf("agentregistry: add after ChatGPT hook authorization: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":              true,
			"inspection":      inspection,
			"restartRequired": true,
			"message":         "OpenBoss hooks 已授权。请完整退出并重新打开 ChatGPT，然后发送一条普通消息验证 session 自动进入 Center。",
		})
	})

	// 5h. Eye-plugin download: streams the source bundle with a
	// Content-Disposition attachment header for the UI's "download to desktop"
	// button.
	ws.RegisterHandler("/api/plugin/download", func(w http.ResponseWriter, r *http.Request) {
		agent := r.URL.Query().Get("agent")
		if agent == "" {
			agent = "opencode"
		}
		version := r.URL.Query().Get("version")
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			http.Error(w, pluginErrorText(inErr), http.StatusInternalServerError)
			return
		}
		plan, err := installer.BuildPlan(in, agent, version)
		if err != nil {
			http.Error(w, pluginErrorText(err), http.StatusInternalServerError)
			return
		}
		if err := servePluginDownload(w, r, plan); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})

	// 5i. Session-test event log: the web UI reads the classified events a
	// session produced. Since the debug-log unification (see
	// _Design Doc/debug-console-and-session-log.md) this is a filtered,
	// semantically translated read of the shared debug log — no per-session
	// store anymore.
	ws.RegisterHandler("/api/session/test/log", sessionTestLogHandler(dl, sh, config.DefaultReminderLimit))
	ws.RegisterHandler("/api/session/unpair", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			SessionID string `json:"sessionID"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.SessionID == "" {
			writeJSONError(w, http.StatusBadRequest, "sessionID is required")
			return
		}
		if !ws.UnpairSession(req.SessionID) {
			writeJSONError(w, http.StatusNotFound, "session is not paired")
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "session unpaired"})
	})

	// 5i2. Process control: terminate or restart a live agent process (e.g. an
	// opencode eye). The PID must belong to the agent's active processes —
	// this keeps the kill from targeting an arbitrary process on the host. Restart
	// terminates, then best-effort respawns the same command line.
	ws.RegisterHandler("/api/process/control", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var req struct {
			Agent  string `json:"agent"`
			PID    int    `json:"pid"`
			Action string `json:"action"` // "kill" | "restart"
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if req.Agent == "" || req.PID <= 0 || (req.Action != "kill" && req.Action != "restart") {
			writeJSONError(w, http.StatusBadRequest, "agent/pid/action required")
			return
		}
		out := controlProcess(ws.ActiveProcesses(req.Agent), req.PID, req.Action, installer.DefaultRunner(), processCommandLine)
		if out.Status != http.StatusOK {
			writeJSONError(w, out.Status, out.Message)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": out.OK, "message": out.Message})
	})

	// 5j. Session-test send: inject a reminder into the session through the
	// eye that serves it, so the UI can verify messages reach the session.
	ws.RegisterHandler("/api/session/test/send", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var req struct {
			SessionID string `json:"sessionID"`
			Text      string `json:"text"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if req.SessionID == "" {
			writeJSONError(w, http.StatusBadRequest, "sessionID required")
			return
		}
		reqID := fmt.Sprintf("test-send-%d", time.Now().UnixNano())
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		_, err := ws.SendToPairedEyeRequest(ctx, req.SessionID, reqID, protocol.FrameSendMessage, protocol.SendMessagePayload{
			SessionID: req.SessionID,
			TaskID:    reqID,
			Type:      "test",
			Content:   req.Text,
		})
		if errors.Is(err, wsserver.ErrNoPairedEye) {
			writeJSONError(w, http.StatusNotFound, "session 未找到或无 eye 连接")
			return
		}
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, fmt.Sprintf("发送失败: %v", err))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "已发送"})
	})

	// 5k2. Session-test remind: drive Center's REAL reminder paths from the
	// UI. kind=monitor enqueues the session into the live reminder queue, so
	// the send is exactly what the poller would produce (rendered prompt,
	// eye duplicate-guard window, count increment, activity/decision records,
	// cap→abort). kind=progress triggers the canvas sweep now: the 1s sweep
	// chain's 「判断进度提醒」 condition decides on the canvas whether a
	// reminder goes out — no Go-side progress judgement remains.
	ws.RegisterHandler("/api/session/test/remind", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var req struct {
			SessionID string `json:"sessionID"`
			Kind      string `json:"kind"` // "monitor" | "progress"
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if req.SessionID == "" {
			writeJSONError(w, http.StatusBadRequest, "sessionID required")
			return
		}
		switch req.Kind {
		case "monitor":
			node, ok := sh.Find(req.SessionID)
			if !ok {
				writeJSONError(w, http.StatusNotFound, "session 未找到或已删除")
				return
			}
			if rmdq == nil {
				writeJSONError(w, http.StatusServiceUnavailable, "提醒队列未就绪")
				return
			}
			// Same entry point the poller uses: the queue owns rendering,
			// sending, counting and every sheet/activity side effect. The
			// forced enqueue marks the frame so the eye's duplicate-guard
			// window (an earlier reminder's suppressUntil) cannot silently
			// drop an explicit manual nudge.
			rmdq.EnqueueForced(node)
			rmdq.Notify()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "监工提醒已按 Center 自动路径入队"})
		case "progress":
			// 手动触发不经过任何 Go 判定：立刻跑一轮画布扫表，1s 扫表链上的
			// 「判断进度提醒」条件节点自行决定是否发送（root、状态、进度字段、
			// 间隔规则都在画布上）。SweepTimers 尊重全局监控闸门、防重入。
			nodeGW.SweepTimers(time.Now().Unix())
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "已触发画布扫表，是否发送由画布条件节点判定"})
		default:
			writeJSONError(w, http.StatusBadRequest, "kind 必须是 monitor 或 progress")
		}
	})

	// 5l. Admin: restart the center process. Used by the "重启 center" button
	// in the settings dialog; the `boss up` supervisor respawns a fresh
	// instance when this one exits.
	ws.RegisterHandler("/api/admin/restart", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"message":"重启中..."}`))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		// Persist the sheet before dying so the restart-popup can offer
		// "保留现有监控"; the mirror then survives the process exit.
		if err := sh.Save(sheetPath); err != nil {
			logf("save sheet before restart: %v", err)
		}
		// Give the response time to reach the client before the process dies.
		time.Sleep(200 * time.Millisecond)
		os.Exit(0)
	})

	// 5l1. Update: version check + one-click upgrade (settings page).
	ws.RegisterHandler("/api/update", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(updater.Status())
	})
	ws.RegisterHandler("/api/update/check", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		updater.CheckNow(ctx)
		_ = json.NewEncoder(w).Encode(updater.Status())
	})
	ws.RegisterHandler("/api/update/apply", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if !updater.BeginUpgrade() {
			writeJSONError(w, http.StatusConflict, "已有升级正在进行")
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"message":"升级中..."}`))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		startUpgrade(updater, func() {
			// 升级重启不丢当前监控：先把 sheet 镜像落盘。
			if err := sh.Save(sheetPath); err != nil {
				logf("save sheet before upgrade restart: %v", err)
			}
		}, logf)
	})

	// 5m. Notification history: GET returns the rolling list, POST appends one.
	// Stored server-side in ~/.wogo/notifications.json so every browser that
	// opens the UI sees the same history.
	ws.RegisterHandler("/api/notifications", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method {
		case http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{"items": notifStore.List()})
		case http.MethodPost:
			var req struct {
				Text string `json:"text"`
				Kind string `json:"kind"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad body", http.StatusBadRequest)
				return
			}
			if req.Text == "" {
				http.Error(w, "text required", http.StatusBadRequest)
				return
			}
			if req.Kind == "" {
				req.Kind = "success"
			}
			item := notifStore.Add(req.Text, req.Kind)
			_ = json.NewEncoder(w).Encode(item)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	// 5n. UI preferences: GET/PUT /api/ui/prefs/{view} — resizable debug
	// console column widths are persisted server-side.
	ws.RegisterHandler("/api/ui/prefs/", uiprefs.Handler(uiPrefs).ServeHTTP)

	// 5n1. Node-system canvas: GET/PUT /api/ui/topology/flow and
	// /api/ui/topology/versions — the hand-edited flow graph and version
	// snapshots, persisted server-side instead of browser localStorage.
	ws.RegisterHandler("/api/ui/topology/", topologystore.Handler(topoStore).ServeHTTP)

	// 6. Reminder queue, fed by the poller, sending through the eye.
	sender := &wsSender{ws: ws, logf: logf}
	rmdq = reminder.NewWithTemplate(sender, sh, config.DefaultReminderLimit, cfg.ReminderText, logf)
	rmdq.SetFailSickThreshold(config.DefaultReminderFailSickCount)
	// 提醒队列只做记账与判定：达提醒上限 → reminder_sick、连续发送失败
	// 到阈值 → remind_failed，状态写入由画布的对应分支完成（与 boss_stop
	// 同一条派发路径）。画布不可用时只记日志，不回退 Go 直写。
	rmdq.SetStateDispatch(func(sessionID, eventType string) {
		dispatchStateEvent(nodeGW, map[string]any{
			"sessionID": sessionID,
			"eventType": eventType,
		}, logf, func(msg string) { pushErr(errCh, msg) })
	})
	rmdq.SetDecisionRecorder(dl)
	rmdq.SetActivityRecorder(sessLog)

	// 7. Poller. For a personal single-machine setup the tracked sessions are
	// few, so each cycle queries them all at once; per-request timeouts bound
	// a slow eye without the concurrency machinery.
	pol := poller.New(sh, ws, poller.PollerCfg{
		Agent:             "opencode",
		Location:          "local",
		PollIntervalSec:   config.DefaultPollIntervalSec,
		ReminderLimit:     config.DefaultReminderLimit,
		StopGraceMin:      cfg.StopGraceMin,
		RequestTimeoutSec: 20,
		MonitorEnabled:    mon.Enabled,
	}, ov, rmdq, logf)
	pol.SetActivityRecorder(sessLog)
	evaluateSession = pol.EvaluateSession
	// Entry-3 canvas: the poller's per-session decision (reminder gate +
	// grace eviction) runs through the topology; entry-2 poll-result chains
	// run through the topology too.
	// Timer 自计时接管：画布携带对应周期的 Timer 触发器（Trigger: Timer
	// 容器，按角色识别）时，该链由下面的 ticker 按触发器周期自驱
	// （SweepTimers），poller 不再逐 session/逐周期驱动同一画布——否则每条链
	// 会跑两遍（提醒双发、查询翻倍）。poller 的求值器退位成 no-op（返回 nil =
	// 画布已处理），硬编码兜底同样不再执行。
	if nodeGW.hasTimer("1") {
		pol.SetCanvasEvaluator(func(string) error { return nil })
	} else {
		pol.SetCanvasEvaluator(nodeGW.runPoll)
	}
	if nodeGW.hasTimer("30") {
		pol.SetPollResultEvaluator(func() error { return nil })
	} else {
		pol.SetPollResultEvaluator(nodeGW.runPollResult)
	}

	// Signal handling: cancel context on SIGINT/SIGTERM.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	// 7b. Lock heartbeat: watch for lock theft.
	go lock.WatchHeartbeat(ctx, cancel, lk)

	// 8-9. Start all subsystems.
	var wg sync.WaitGroup
	wg.Add(6)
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
	// Timer 自计时：每秒醒一次，先把 sheet 内建的冷冻倒计时推一拍（画布只写
	// 5 / 读 0，每秒递减归 sheet 服务；墙钟照走，不受监控闸门与 eye 连接
	// 影响——重启后从持久化值续跑，落盘沿用 30s 镜像节流），再把画布上到期
	// （周期已满）的 Timer 触发器各点火一轮。触发器闸门与 poller 一致：全局
	// 监控关闭时不扫；没有任何 eye 连接时也不扫——避免 eye 断连期间入口2 把
	// 全部会话判成 error、入口3 再把它们清退（设计规定的 1 小时断连宽限）。
	go func() {
		defer wg.Done()
		tick := time.NewTicker(1 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				sh.SweepFreezing()
				if !mon.Enabled() || !ws.IsConnected() {
					continue
				}
				nodeGW.SweepTimers(time.Now().Unix())
			}
		}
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

// restoreReminderFromStore returns a one-shot callback that seeds a session's
// reminder cooldown from persisted state when it first reappears after a
// restart. Sessions whose cooldown is still active (lastRemindedAt within the
// quiet window) must not be re-reminded immediately; without this restore the
// sheet would start every session at zero and the poller would dispatch a
// fresh reminder on the next cycle.
func restoreReminderFromStore(sh *sheet.Sheet, rs *reminderstate.Store) func(id string) {
	return func(id string) {
		if id == "" {
			return
		}
		lastAt, count, ok := rs.Last(id)
		if !ok || lastAt <= 0 {
			return
		}
		// If this process already reminded the session, the in-memory value is
		// fresher than the file; keep it.
		if curLast, _ := sh.ReminderState(id); curLast >= lastAt {
			return
		}
		sh.RestoreReminder(id, lastAt, count)
	}
}

// hookParent 从 hook 事件 detail 里取直接父会话 ID：统一字段 parentSessionID
// 优先，旧名 parentID 次之，旧祖先链退化为最后一个元素（直接父）。
// 完整链由读者沿 parentSessionID 链接自行推导，不再上报。
func hookParent(d protocol.Detail) string {
	var ancestors []string
	if raw, ok := d["ancestors"]; ok {
		var list []string
		if json.Unmarshal(raw, &list) == nil {
			ancestors = list
		}
	}
	return protocol.DirectParent(d.Str("parentSessionID"), d.Str("parentID"), ancestors)
}

// hookDebugType maps a hook-delivered unified event type to its unified
// debug-log type (debuglog.go enum), so the session-view translate table
// renders the familiar labels. Mirrors wsserver.inboundType for the
// hook-reachable set.
func hookDebugType(eventType string) (string, bool) {
	switch eventType {
	case protocol.EventUserTextInput:
		return debuglog.TypeUserTextInput, true
	case protocol.EventUserCommand:
		return debuglog.TypeUserCommand, true
	case protocol.EventAgentTextOutput:
		return debuglog.TypeAgentTextOutput, true
	case protocol.EventAgentSystemInfo:
		// Hook-side system notices (StopFailure): log-only, mirroring the WS
		// agent_system_info path.
		return debuglog.TypeAgentSystemInfo, true
	case protocol.EventAgentToolCall:
		return debuglog.TypeAgentToolCall, true
	case protocol.EventSessionIdle:
		return debuglog.TypeSessionIdle, true
	case protocol.EventSessionAbort:
		return debuglog.TypeSessionAbort, true
	case protocol.EventSessionDeleted:
		return debuglog.TypeSessionDeleted, true
	case protocol.EventError:
		return debuglog.TypeError, true
	default:
		return "", false
	}
}

// hookDebugDetail renders a short, bounded, semantic detail for a hook event,
// matching the wording the WS debug-capture path uses.
func hookDebugDetail(eventType string, detail protocol.Detail, toolName string) string {
	switch eventType {
	case protocol.EventUserTextInput:
		return "用户输入文字"
	case protocol.EventAgentTextOutput:
		return "Agent 输出文字"
	case protocol.EventAgentSystemInfo:
		reason := detail.Str("reason")
		message := detail.Str("error")
		switch {
		case reason != "" && message != "":
			return fmt.Sprintf("Agent 系统信息：%s：%s", reason, message)
		case message != "":
			return fmt.Sprintf("Agent 系统信息：%s", message)
		case reason != "":
			return fmt.Sprintf("Agent 系统信息：%s", reason)
		}
		return "Agent 系统信息"
	case protocol.EventAgentToolCall:
		if toolName != "" {
			return "调用工具 " + toolName
		}
		return "Agent 调用工具"
	case protocol.EventError:
		reason := detail.Str("reason")
		if reason == "" {
			reason = "hook 报错"
		}
		if message := detail.Str("message"); message != "" {
			return reason + "：" + message
		}
		return reason
	case protocol.EventSessionIdle:
		return "会话进入空闲，等待用户输入"
	case protocol.EventSessionAbort:
		return "收到中止信号，会话已中止"
	case protocol.EventSessionDeleted:
		return "会话已删除"
	default:
		return ""
	}
}

// observeActive is the passive activity observer that replaces the old
// hardcoded handleActive business path. It records the activity log and notes
// the activity-clock reset for user messages — it never creates a sheet row
// (row creation belongs to the canvas node flow, Session Sheet's
// 「无记录则新建」) and never refreshes session facts: the event packet carries
// name / model / parentSessionID and the canvas node chain writes them back.
// Every state decision (revive / stop / error / reminder reset / delete) also
// belongs to the canvas, which runs after this observer and reads the true
// state.
func observeActive(p protocol.ActivePayload, agent string, sh *sheet.Sheet, sessLog *EventLog, decisions debuglog.DecisionRecorder, hostID string, reminderLimits ...int) {
	reminderLimit := 0
	if len(reminderLimits) > 0 {
		reminderLimit = reminderLimits[0]
	}
	if p.User {
		// A real user message resets the session's quiet/activity clock (the
		// canvas chain writes LastValidAt=now). Read how long the clock had
		// been running BEFORE that reset and note it in the unified log, so
		// "无输出时间：2分13秒→0秒" shows up in the debug console and the
		// session log instead of an invisible counter drop.
		elapsed := 0
		if node, ok := sh.Find(p.SessionID); ok && node.LastValidAt > 0 {
			if d := time.Now().Unix() - node.LastValidAt; d > 0 {
				elapsed = int(d)
			}
		}
		if elapsed > 0 && decisions != nil {
			decisions.AppendDecision(agent, p.SessionID, "activity_reset",
				fmt.Sprintf("无输出时间：%s→0秒（用户输入文字）", formatElapsed(elapsed)))
		}
	}
	// 建行已退役：由画布节点（Session Sheet「无记录则新建」）完成，Go 侧不再
	// 直写建行——「eye 活动必须经节点写表」。层级/名称/模型同样只由画布节点
	// 从事件包写回。
	action := activitylog.ActionAgentOutputText
	detail := "Agent 输出文字"
	if p.User {
		action = activitylog.ActionUserInputText
		detail = "用户输入（新消息）"
	} else if p.Tool {
		action = activitylog.ActionAgentToolCall
		detail = "大模型调用了工具"
		if p.ToolName != "" {
			detail += " " + p.ToolName
		}
	} else if p.System {
		// System notice (failed turn / provider error): log-only. It must never
		// touch the quiet clock or the reminder count — the canvas receives
		// agent_system_info as its own event type and records it without any
		// activity write.
		action = activitylog.ActionSystemInformation
		detail = "Agent 系统信息"
		switch {
		case p.Reason != "" && p.Message != "":
			detail += "：" + p.Reason + "：" + p.Message
		case p.Message != "":
			detail += "：" + p.Message
		case p.Reason != "":
			detail += "：" + p.Reason
		}
	}
	recordSessionActivity(sessLog, sh, reminderLimit, p.SessionID, action, detail)
}

func recordSessionActivity(log *EventLog, sh *sheet.Sheet, reminderLimit int, sessionID, action, detail string) {
	node, _ := sh.Find(sessionID)
	log.Record(ActivityRecord{SessionID: sessionID, Origin: activitylog.OriginSession, Action: action, Result: activitylog.ResultNone, Detail: detail, Snapshot: activitylog.SnapshotFromNode(node, reminderLimit)})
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

// writeJSONError writes a JSON error body with the canonical {ok,message}
// shape used by the session-test endpoints.
func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "message": message})
}

// sessionTestLogHandler serves the unified session log: a filtered, semantic
// read of the debug log (see sessionlog.go). The session view no longer has
// its own store; DELETE is accepted for API compatibility but per-session
// clearing no longer applies to the shared log.
func sessionTestLogHandler(dl *debuglog.Log, sh *sheet.Sheet, reminderLimit int) http.HandlerFunc {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		sessionID := r.URL.Query().Get("sessionID")
		switch r.Method {
		case http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{"entries": sessionLogEntries(dl, sh, sessionID, reminderLimit)})
		case http.MethodDelete:
			if sessionID == "" {
				writeJSONError(w, http.StatusBadRequest, "sessionID required")
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": "统一日志不分会话清空，请使用 Debug Console 的全局清空"})
		default:
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		}
	})
}

// registerStateHandler wires GET /api/state. displayCfg returns the live
// 特殊 state 标记 state lists (progress/quiet) so the session list
// follows a settings change within one poll (1s) instead of a page reload.
// logf 接收扫描起止日志：/api/topology/nodes 要读磁盘，正常毫秒级完成；
// 卡住时「有 start 无 ok」就是 Center 进程侧文件系统挂死的证据（事后可从
// center.log 定位），没有这对日志它只会表现为前端无限「扫描中」。
func registerStateHandler(ws *wsserver.Server, sh *sheet.Sheet, bootedAtMs int64, amd *agentMdStore, reg *agentregistry.Registry, scanRoot string, displayCfg func() (progress, quiet string), logf func(string, ...interface{})) {
	ws.RegisterHandler("/api/state", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		versions := ws.EyeVersions()
		agents := make(map[string]any)
		// The sidebar shows the recorded agents plus any eye that is
		// connected right now; agents that exist only in the EYE bundle
		// (not added, never active) stay hidden until the user installs
		// them or they first report activity.
		for _, agent := range reg.List() {
			agents[agent] = stateAgent(ws, sh, versions, agent, amd, reg)
		}
		for _, agent := range ws.Eyes() {
			if _, ok := agents[agent]; !ok {
				agents[agent] = stateAgent(ws, sh, versions, agent, amd, reg)
			}
		}
		// version 供 `boss up` 做版本错位检查（后端与当前二进制不一致时
		// 优雅重启）；对前端只是多一个键，不破坏现有消费方。
		progress, quiet := displayCfg()
		_ = json.NewEncoder(w).Encode(map[string]any{"agents": agents, "bootedAtMs": bootedAtMs, "bossTools": ws.SystemToolNames(), "sheetFields": sheet.SheetFields(), "version": Version,
			"progressDisplayStates": progress, "quietCountdownHiddenStates": quiet})
	})
	// GET /api/topology/nodes — node-system source scan. Returns every
	// function node discovered in the system's own source trees (Center Go +
	// web TypeScript) so the topology UI can render them automatically;
	// scanning is the node system's behavior, never a browser folder picker.
	// ?dir= overrides the auto-resolved project root; without it the cwd walk
	// runs first and the config's scanRoot (GUI 启动时 cwd 不是仓库) backs it.
	ws.RegisterHandler("/api/topology/nodes", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		dir := r.URL.Query().Get("dir")
		started := time.Now()
		logf("topology: scan start (dir=%q, root=%q)", dir, scanRoot)
		res, err := topology.Scan(dir, scanRoot)
		if err != nil {
			logf("topology: scan failed after %s: %v", time.Since(started).Round(time.Millisecond), err)
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		logf("topology: scan ok in %s: %d nodes / %d files (dir=%s)", time.Since(started).Round(time.Millisecond), res.NodeCount, res.FileCount, res.Dir)
		_ = json.NewEncoder(w).Encode(res)
	})
}

// /api/agent/functions — the connected EYE's announced abilities for one
// agent. The session-detail "关键动作检测" panel reads it on every open to
// decide which columns the agent's plugin genuinely supports; abilities the
// plugin does not announce (no "send.message" / "oc.abort" / …) render as a
// persistent unsupported placeholder instead of a time.
var agentFunctionsHandler = func(ws *wsserver.Server) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		agent := r.URL.Query().Get("agent")
		if agent == "" {
			agent = "opencode"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"agent":            agent,
			"abilities":        ws.AgentAbilities(agent),
			"version":          ws.EyeVersions()[agent],
			"connected":        ws.IsAgentConnected(agent),
			"pairingSupported": eyeconnect.SupportsPairing(agent),
		})
	}
}

func stateAgent(ws *wsserver.Server, sh *sheet.Sheet, versions map[string]string, agent string, amd *agentMdStore, reg *agentregistry.Registry) map[string]any {
	selPID, selectedEyes := ws.SelectedProcess(agent)
	selectedLocation := "local"
	groups := ws.ActiveRuntimeGroups(agent)
	if len(selectedEyes) == 0 && len(groups) > 0 {
		selectedLocation = groups[0].GroupID
		selPID, selectedEyes = ws.SelectedProcessInGroup(agent, selectedLocation)
	}
	expectedHash := ""
	if cfg, err := config.Load(); err == nil {
		expectedHash = expectedAgentMdHash(cfg.AgentMdText)
	}
	pairingSupported := eyeconnect.SupportsPairing(agent)
	// Pairing is ACTIVE only while it can work: supported agent + at least one
	// compatible registered eye. When supported but not ready (plugin missing or
	// older than the compatibility gate) Center runs the agent in non-pairing
	// (agent-attribution) mode — see pairModeActive in run().
	pairingEnabled := pairingSupported && ws.PairingReady(agent)
	return map[string]any{
		"agent": agent, "processes": ws.ActiveProcesses(agent), "selectedPID": selPID,
		"selectedLocation": selectedLocation, "selectedEyes": selectedEyes,
		"eyes": ws.ActiveEyesForAgent(agent), "eyeSessions": ws.PairedSessionsForAgent(agent), "groups": groups,
		"versions": versions, "snapshot": sh.SnapshotForAgent(agent),
		"agentMd":          amd.get(agent).view(expectedHash),
		"added":            reg.Has(agent),
		"pairingEnabled":   pairingEnabled,
		"pairingSupported": pairingSupported,
	}
}

func registerSelectHandler(ws *wsserver.Server) {
	ws.RegisterHandler("/api/select", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Agent    string `json:"agent"`
			PID      int    `json:"pid"`
			Location string `json:"location"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		if req.Agent == "" {
			req.Agent = "opencode"
		}
		if req.Location == "lan" {
			http.Error(w, "exact host/group required", http.StatusBadRequest)
			return
		}
		if !ws.SelectProcessInGroup(req.Agent, req.Location, req.PID) {
			http.Error(w, "process not found", http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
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

// maxPluginBytes caps the js bundle read for /api/plugin/detail so an
// unexpectedly large bundle cannot exhaust center's memory.
const maxPluginBytes = 5 << 20 // 5 MB

// resolveExePath 把可执行文件路径跟进到真实文件；解析失败（路径不存在等）
// 时原样返回，让上层按原有逻辑报错。
func resolveExePath(exePath string) string {
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		return resolved
	}
	return exePath
}

// gatherInstallInputs assembles installer.DetectInput from the current process
// state, mirroring cmd/install-eye's gatherInputs so the eye bundle is
// located the same way (OPENBOSS_EYE_DIR override, exe dir, working dir).
func gatherInstallInputs() (installer.DetectInput, error) {
	exePath, err := os.Executable()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("locate self: %w", err)
	}
	// 通过符号链接启动时（如 ~/.local/bin/openboss → 真实安装目录），
	// os.Executable 给的是链接路径；跟进真实文件，EYE 才能按
	// <exe目录>/EYE 找到插件源。
	exePath = resolveExePath(exePath)
	exeDir, err := filepath.Abs(filepath.Dir(exePath))
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("resolve exe dir: %w", err)
	}
	wd, err := os.Getwd()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("get working dir: %w", err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return installer.DetectInput{}, fmt.Errorf("get home dir: %w", err)
	}
	return installer.DetectInput{
		XDGConfigHome: os.Getenv("XDG_CONFIG_HOME"),
		HomeDir:       home,
		WorkingDir:    wd,
		ExeDir:        exeDir,
		Env:           os.Environ(),
	}, nil
}

// detectPlan resolves the openboss-EYE plugin install plan for the running binary.
func detectPlan() (installer.InstallPlan, error) {
	in, err := gatherInstallInputs()
	if err != nil {
		return installer.InstallPlan{}, err
	}
	return installer.Detect(context.Background(), in)
}

// firstCopySource returns the absolute source path of the first copy/copyDir
// operation in the plan (used for plugin detail/download), or "" when the
// manifest declares no copy operation.
func firstCopySource(plan *installer.Plan) string {
	for _, op := range plan.Ops {
		if op.Op == "copy" || op.Op == "copyDir" {
			return op.SrcAbs
		}
	}
	return ""
}

// firstCopyDestination returns the absolute destination of the first
// copy/copyDir operation, or "" when the manifest declares none.
func firstCopyDestination(plan *installer.Plan) string {
	for _, op := range plan.Ops {
		if op.Op == "copy" || op.Op == "copyDir" {
			return op.DstAbs
		}
	}
	return ""
}

// firstPayloadSource returns the source payload path of the first copy/copyDir
// operation (the directory for copyDir, the file for copy). Used purely as a
// display label so the UI can show "this eye ships a directory" vs "this
// eye ships a single file".
func firstPayloadSource(plan *installer.Plan) string {
	for _, op := range plan.Ops {
		if op.Op != "copy" && op.Op != "copyDir" {
			continue
		}
		if op.SrcAbs == "" {
			continue
		}
		return op.SrcAbs
	}
	return ""
}

// firstBundleSource returns the source path of the first JS bundle file for
// the plan. For copy ops this is the file itself; for copyDir ops it looks
// inside the source directory for dist/index.js (the conventional entry).
func firstBundleSource(plan *installer.Plan) string {
	for _, op := range plan.Ops {
		if op.Op != "copy" && op.Op != "copyDir" {
			continue
		}
		if op.SrcAbs == "" {
			continue
		}
		info, err := os.Stat(op.SrcAbs)
		if err != nil {
			continue
		}
		if !info.IsDir() {
			return op.SrcAbs
		}
		// copyDir payloads use different entry layouts per agent (a bin/
		// bundle for workbuddy, scripts/ for chatgpt/claude), so probe the
		// conventional entry names.
		for _, candidate := range []string{
			filepath.Join(op.SrcAbs, "dist", "index.js"),
			filepath.Join(op.SrcAbs, "bin", "boss-EYE.js"),
			filepath.Join(op.SrcAbs, "boss-EYE.js"),
		} {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				return candidate
			}
		}
		return ""
	}
	return ""
}

// servePluginDownload streams the plan's first payload to the client. For
// copy ops the single file is served as JavaScript; for copyDir ops the
// directory is zipped and served as a .zip attachment.
func servePluginDownload(w http.ResponseWriter, r *http.Request, plan *installer.Plan) error {
	for _, op := range plan.Ops {
		if op.Op == "copy" && op.SrcAbs != "" {
			w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filepath.Base(op.SrcAbs)))
			w.Header().Set("Content-Type", "application/javascript")
			http.ServeFile(w, r, op.SrcAbs)
			return nil
		}
		if op.Op == "copyDir" && op.SrcAbs != "" {
			data, err := zipDirectory(op.SrcAbs)
			if err != nil {
				return fmt.Errorf("zip %s: %w", op.SrcAbs, err)
			}
			w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s-eye.zip"`, plan.Agent))
			w.Header().Set("Content-Type", "application/zip")
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			_, err = w.Write(data)
			return err
		}
	}
	return fmt.Errorf("no copyable payload found in manifest for %s", plan.Agent)
}

// zipDirectory creates an in-memory zip of src, preserving relative paths.
func zipDirectory(src string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	err := filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		zh, err := zw.Create(filepath.ToSlash(rel))
		if err != nil {
			return err
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = io.Copy(zh, f)
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// readFileCapped returns the file contents, refusing files larger than max so
// the js bundle is not read unbounded into memory.
func readFileCapped(path string, max int64) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Size() > max {
		return nil, fmt.Errorf("file too large (%d bytes > %d cap)", info.Size(), max)
	}
	return os.ReadFile(path)
}

// bundleVersionRegex matches the BRIDGE_VERSION constant that each eye
// keeps in its compiled plugin bundle, e.g. `BRIDGE_VERSION = "0.1.1"`.
var bundleVersionRegex = regexp.MustCompile(`BRIDGE_VERSION\s*=\s*"([^"]+)"`)

// installedPlugin describes a openboss-EYE plugin found on disk.
type installedPlugin struct {
	version     string
	bundlePath  string
	installPath string
}

// detectInstalledPlugin scans the known install location(s) for the given
// agent's openboss-EYE plugin. It returns the installed bundle path and the version
// read from the bundle itself, independently of whether a live eye of that
// agent is currently connected.
func detectInstalledPlugin(agent string) (installedPlugin, bool) {
	var candidates []string
	switch agent {
	case "opencode":
		candidates = openCodePluginCandidates()
	default:
		return installedPlugin{}, false
	}
	for _, path := range candidates {
		if info, err := os.Stat(path); err != nil || info.IsDir() {
			continue
		}
		src, err := readFileCapped(path, maxPluginBytes)
		if err != nil {
			continue
		}
		m := bundleVersionRegex.FindSubmatch(src)
		if len(m) < 2 {
			continue
		}
		return installedPlugin{
			version:     string(m[1]),
			bundlePath:  path,
			installPath: filepath.Dir(path),
		}, true
	}
	return installedPlugin{}, false
}

// openCodePluginCandidates returns the candidate plugin bundle paths for the
// opencode agent, mirroring the installer's home-resolution order.
func openCodePluginCandidates() []string {
	var out []string
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		out = append(out, filepath.Join(xdg, "opencode", "plugins", "openboss-EYE.js"))
	}
	if home, err := os.UserHomeDir(); err == nil {
		out = append(out, filepath.Join(home, ".config", "opencode", "plugins", "openboss-EYE.js"))
		out = append(out, filepath.Join(home, ".opencode", "plugins", "openboss-EYE.js"))
	}
	return out
}

// pluginErrorText maps known installer failures to user-facing messages so the
// UI can show a friendly explanation, falling back to the raw error text.
func pluginErrorText(err error) string {
	switch {
	case errors.Is(err, installer.ErrEyeSourceNotFound):
		return "检测不到安装路径（eye 源码未找到）"
	case errors.Is(err, installer.ErrNoHomeAnchor):
		return "无法解析安装路径（未设置 HOME 或 XDG_CONFIG_HOME）"
	default:
		return err.Error()
	}
}

// writeInstallError writes a JSON error body so the UI can parse ok/message.
func writeInstallError(w http.ResponseWriter, msg string) {
	w.WriteHeader(http.StatusInternalServerError)
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "message": msg})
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
	prevLine := formatEyeLine("existing", prev)
	incomingLine := formatEyeLine("new     ", incoming)
	return fmt.Sprintf(
		"Another %s process tried to connect.\n"+
			"A machine may run only one %s process (a second one would share\n"+
			"the same config and session database, causing double handling).\n\n"+
			"%s\n%s\n\n"+
			"Close the duplicate %s process, then relaunch WOGO.",
		agent, agent, prevLine, incomingLine, agent)
}

// formatEyeLine renders one eye's registration info as a single line.
func formatEyeLine(label string, p protocol.RegisterPayload) string {
	parts := []string{label, agentLabel(p.Agent)}
	parts = append(parts, "id="+p.EyeInstanceID)
	if p.Directory != "" {
		parts = append(parts, "dir="+p.Directory)
	}
	if p.EyeProcessId > 0 {
		parts = append(parts, fmt.Sprintf("eye_pid=%d", p.EyeProcessId))
	}
	if p.ParentProcessId > 0 {
		parts = append(parts, fmt.Sprintf("parent_pid=%d", p.ParentProcessId))
	}
	if p.StartedAtUnixMs > 0 {
		parts = append(parts, time.UnixMilli(p.StartedAtUnixMs).Format("started=15:04:05"))
	}
	return strings.Join(parts, " ")
}

// parseMinutes converts the user-typed argument of /boss to minutes.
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

// handleCommand applies a /boss slash command. `stop` (or `p`) is a textual
// alias for boss_stop and dispatches the canvas boss-stop event; a numeric
// argument sets the per-session quiet threshold override and stops the same
// way. Errors are pushed to errCh. The boolean result reports whether the
// command was applied (true, both for stop/p and numeric overrides). Failed
// parses return false. Center only records the stop on its own sheet — it
// never aborts the remote session. The stop decision itself (the drawn flow
// gates it, e.g. a sick session is not downgraded to a normal stop) belongs
// to the canvas, hence the stopSession dispatch callback.
func handleCommand(p protocol.CommandPayload, sh *sheet.Sheet, ov *overrides.Store, defaultQuietSec int, errCh chan<- string, stopSession func(sessionID string)) bool {
	if p.Command != "boss" || p.SessionID == "" {
		return false
	}
	if p.Args == "stop" || p.Args == "p" {
		if stopSession != nil {
			stopSession(p.SessionID)
		}
		return true
	}
	mins, parseErr := parseMinutes(p.Args)
	if parseErr != nil {
		pushErr(errCh, fmt.Sprintf("/boss: %v", parseErr))
		return false
	}
	secs := mins * 60
	switch {
	case secs == defaultQuietSec:
		if err := ov.Delete(p.SessionID); err != nil {
			pushErr(errCh, fmt.Sprintf("override delete: %v", err))
			return false
		}
	default:
		if err := ov.Set(p.SessionID, secs, protocol.Now()); err != nil {
			pushErr(errCh, fmt.Sprintf("override write: %v", err))
			return false
		}
	}
	// A numeric override behaves like stop: it applies the threshold and
	// dispatches the same canvas boss-stop event (stop-style abort), so the
	// model echo is interrupted and the session is exempt from monitoring
	// until the next user message revives it. Resetting the reminder episode
	// is Center-side bookkeeping with no canvas equivalent on this path, so
	// it stays here.
	if stopSession != nil {
		stopSession(p.SessionID)
	}
	sh.ResetReminder(p.SessionID)
	if node, ok := sh.Find(p.SessionID); ok {
		node.QuietSeconds = secs
	}
	return true
}

// wsSender adapts a wsserver.Server to the reminder.Sender interface.
type wsSender struct {
	ws   *wsserver.Server
	logf func(string, ...interface{})
	// force marks a sender whose every reminder send bypasses the eye-side
	// duplicate-guard window (manual re-trigger paths only).
	force bool
}

// SendRemind dispatches a send.message frame (type reminder) to the eye that
// serves the session so a multi-workspace process injects it exactly once.
// The force field upgrades every send from this sender (used by the manual
// progress-reminder path); the queue's forced dispatches go through
// SendRemindForce regardless of the field.
func (s *wsSender) SendRemind(ctx context.Context, sessionID, text string, suppressUntil int64) error {
	return s.sendRemind(ctx, sessionID, text, suppressUntil, s.force)
}

// SendRemindForce is SendRemind with the eye-side duplicate guard bypassed
// (extend.forceReminder): manual re-triggers from the session UI are explicit
// human intent and must reach the host even inside an open suppress window.
// Implements reminder.forceRemindSender so forced queue dispatches use it.
func (s *wsSender) SendRemindForce(ctx context.Context, sessionID, text string, suppressUntil int64) error {
	return s.sendRemind(ctx, sessionID, text, suppressUntil, true)
}

func (s *wsSender) sendRemind(ctx context.Context, sessionID, text string, suppressUntil int64, force bool) error {
	text = stampReminderFingerprint(text)
	taskID := uuid.NewString()
	extend := map[string]any{}
	if suppressUntil > 0 {
		extend["suppressUntil"] = suppressUntil
	}
	if force {
		extend["forceReminder"] = true
	}
	// 等回执：SendToPairedEye 入队即返回，EYE 拒答/断线对 Center 不可见，
	// 画布「判断发送结果」永远拿不到 false、失败计数链空转。改用带回应解的
	// SendToPairedEyeRequest（与 /api/session/test/send 同一链路）：等 EYE 的
	// ack 或 correlated error，10 秒超时；ErrNoPairedEye 语义不变（无可用
	// 插件时 resolveSendTarget 返回 nil）。
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := s.ws.SendToPairedEyeRequest(reqCtx, sessionID, taskID, protocol.FrameSendMessage, protocol.SendMessagePayload{
		SessionID: sessionID,
		TaskID:    taskID,
		Type:      "reminder",
		Content:   text,
		Extend:    extend,
	})
	if err != nil {
		s.logf("send remind %s: %v", sessionID, err)
	}
	return err
}

// OpenBoss reminder fingerprint markers. Every reminder Center injects is
// bracketed with a head and a tail marker so any EYE instance can recognise its
// own echo without per-process registration state (a multi-workspace host loads
// several plugin instances and every one of them sees the same echo).
// sendRemind is the single send choke point (canvas Send Reminder, legacy
// queue, manual triggers) and the stamp normalises legacy templates — a bare
// "[openboss]" head, a missing tail — so custom templates can never silently
// lose the markers.
const (
	reminderHeadMarker = "<openboss>"
	reminderTailMarker = "</openboss>"
)

// legacyReminderHeadMarker is the previous head-only marker; templates carrying
// it are normalised into the angle form instead of stacking a second marker.
const legacyReminderHeadMarker = "[openboss]"

// stampReminderFingerprint trims the rendered reminder and guarantees both
// markers exactly once.
func stampReminderFingerprint(text string) string {
	body := strings.TrimSpace(text)
	if trimmed, ok := trimFoldPrefix(body, reminderHeadMarker); ok {
		body = strings.TrimSpace(trimmed)
	}
	if trimmed, ok := trimFoldPrefix(body, legacyReminderHeadMarker); ok {
		body = strings.TrimSpace(trimmed)
	}
	if trimmed, ok := trimFoldSuffix(body, reminderTailMarker); ok {
		body = strings.TrimSpace(trimmed)
	}
	return reminderHeadMarker + "\n\n" + body + "\n\n" + reminderTailMarker
}

func trimFoldPrefix(s, prefix string) (string, bool) {
	if len(s) >= len(prefix) && strings.EqualFold(s[:len(prefix)], prefix) {
		return s[len(prefix):], true
	}
	return s, false
}

func trimFoldSuffix(s, suffix string) (string, bool) {
	if len(s) >= len(suffix) && strings.EqualFold(s[len(s)-len(suffix):], suffix) {
		return s[:len(s)-len(suffix)], true
	}
	return s, false
}

// detectPlan resolves the openboss-EYE plugin install plan for the running binary.
func processCommandLine(pid int) (string, error) {
	out, err := exec.Command("ps", "-p", strconv.Itoa(pid), "-o", "command=").Output()
	if err != nil {
		return "", fmt.Errorf("read process command line: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
}

// processControlOutcome carries the HTTP status and JSON body fields a
// /api/process/control request should respond with.
type processControlOutcome struct {
	Status  int
	OK      bool
	Message string
}

// controlProcess terminates ("kill") or restarts a live agent process. procs
// is the agent's active process list taken from its eye connections; the
// request is rejected unless pid appears in it, so a stray request cannot kill
// an arbitrary process on the host. Terminate is graceful (SIGTERM with a 3s
// grace window before SIGKILL); restart additionally best-effort respawns the
// original command line via cmdline.
func controlProcess(procs []wsserver.ProcessSummary, pid int, action string, runner installer.Runner, cmdline func(int) (string, error)) processControlOutcome {
	found := false
	for _, p := range procs {
		if p.PID == pid {
			found = true
			break
		}
	}
	if !found {
		return processControlOutcome{Status: http.StatusNotFound, Message: "pid not found for agent"}
	}
	if err := terminateWithGrace(runner, pid); err != nil {
		return processControlOutcome{Status: http.StatusInternalServerError, Message: err.Error()}
	}
	if action == "kill" {
		return processControlOutcome{Status: http.StatusOK, OK: true, Message: "进程已终止"}
	}
	cmd, err := cmdline(pid)
	if err != nil || cmd == "" {
		return processControlOutcome{Status: http.StatusOK, Message: "进程已终止，但无法读取原启动命令，请手动重启"}
	}
	args := strings.Fields(cmd)
	if len(args) == 0 {
		return processControlOutcome{Status: http.StatusOK, Message: "进程已终止，但原命令为空，请手动重启"}
	}
	if err := runner.Spawn(args[0], args[1:]...); err != nil {
		return processControlOutcome{Status: http.StatusOK, Message: fmt.Sprintf("进程已终止，但自动重启失败：%v——请手动启动", err)}
	}
	return processControlOutcome{Status: http.StatusOK, OK: true, Message: "进程已重启"}
}

// terminateWithGrace sends SIGTERM, waits the grace window, then escalates to
// SIGKILL if the process is still alive.
func terminateWithGrace(runner installer.Runner, pid int) error {
	if err := runner.Terminate(pid); err != nil {
		return err
	}
	alive, err := runner.WaitTerminated(pid, 3*time.Second)
	if err != nil {
		return err
	}
	if alive {
		return runner.Kill(pid)
	}
	return nil
}

// clip truncates s to at most max runes, appending an ellipsis when cut.
func clip(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

// clipArgs renders tool arguments for the activity log: stripped to one line
// and truncated so log entries stay readable regardless of payload size.
func clipArgs(s string) string {
	if s == "" {
		return ""
	}
	one := strings.ReplaceAll(s, "\n", " ")
	return " " + clip(one, 120)
}

// formatElapsed renders a seconds count down to seconds ("2分13秒", "45秒"),
// omitting zero leading units. Used for "计时从 X 清零" messages where the
// sub-minute precision matters.
func formatElapsed(seconds int) string {
	if seconds < 1 {
		return "0秒"
	}
	var parts []string
	h := seconds / 3600
	m := (seconds % 3600) / 60
	s := seconds % 60
	if h > 0 {
		parts = append(parts, fmt.Sprintf("%d时", h))
	}
	if m > 0 {
		parts = append(parts, fmt.Sprintf("%d分", m))
	}
	if s > 0 {
		parts = append(parts, fmt.Sprintf("%d秒", s))
	}
	if len(parts) == 0 {
		return "1秒"
	}
	return strings.Join(parts, "")
}

// formatRemaining renders a seconds count as 天时分 ("2天3时5分"), omitting
// zero leading units ("3时5分", "5分", "0秒").
func formatRemaining(seconds int64) string {
	if seconds <= 0 {
		return "0秒"
	}
	days := seconds / 86400
	hours := (seconds % 86400) / 3600
	mins := (seconds % 3600) / 60
	switch {
	case days > 0:
		return fmt.Sprintf("%d天%d时%d分", days, hours, mins)
	case hours > 0:
		return fmt.Sprintf("%d时%d分", hours, mins)
	default:
		return fmt.Sprintf("%d分", mins)
	}
}

// readTranscriptTitle scans a WorkBuddy session transcript for the latest
// {"type":"ai-title","aiTitle":"..."} record — the canonical local source of
// the session name (the same mechanism WorkBuddy's own UI uses). Returns ""
// when the file is missing or no title exists yet.
func readTranscriptTitle(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	title := ""
	for _, line := range strings.Split(string(raw), "\n") {
		if len(line) == 0 {
			continue
		}
		var rec struct {
			Type    string `json:"type"`
			AITitle string `json:"aiTitle"`
		}
		if json.Unmarshal([]byte(line), &rec) != nil {
			continue
		}
		if rec.Type == "ai-title" && rec.AITitle != "" {
			title = rec.AITitle
		}
	}
	return title
}

// findWorkBuddyTranscriptTitle finds a WorkBuddy transcript by session ID when
// its hook did not include transcript_path. WorkBuddy stores transcripts under
// ~/.workbuddy/projects/<project>/<sessionID>.jsonl; this is the same on-disk
// source used by the WorkBuddy EYE's session-info reader.
func findWorkBuddyTranscriptTitle(sessionID string) string {
	if sessionID == "" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	root := filepath.Join(home, ".workbuddy", "projects")
	var title string
	_ = filepath.Walk(root, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil || info == nil {
			return nil
		}
		if info.IsDir() {
			return nil
		}
		if filepath.Base(path) != sessionID+".jsonl" {
			return nil
		}
		title = readTranscriptTitle(path)
		return filepath.SkipDir
	})
	return title
}
