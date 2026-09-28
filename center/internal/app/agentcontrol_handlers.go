package app

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/codexhooks"
	"github.com/woohahahaaa/wogo/center/internal/installer"
	"github.com/woohahahaaa/wogo/center/internal/operatoragent"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// registerAgentControlHandlers wires the per-agent process-control endpoints
// and the manifest-driven uninstall/update endpoints:
//
//	POST /api/agent/operate   {"agent","action":"restart"|"terminate"}
//	POST /api/agent/uninstall {"agent"}   → uninstall via the installed manifest
//	POST /api/agent/update    {"agent"}   → uninstall old + install latest
//
// Capabilities come from the operator registry (Capabilities()): an agent
// without the "restart"/"terminate" capability rejects the action so the UI
// can never trigger an unsupported operation.
func registerAgentControlHandlers(ws *wsserver.Server, logf func(string, ...interface{})) {
	ws.RegisterHandler("/api/agent/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		agent := r.URL.Query().Get("agent")
		if agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(inErr))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		inst, _ := installer.CheckInstalled(in, agent)
		// Capabilities declare which agent operations are supported
		// (restart/terminate); the UI hides buttons the operator lacks.
		capabilities := []string{}
		if op := operatoragent.New(agent, installer.DefaultRunner(), log.New(io.Discard, "", 0)); op != nil {
			for _, c := range op.Capabilities() {
				capabilities = append(capabilities, string(c))
			}
		}
		// Per-step applied status from the latest manifest (used by the
		// install wizard's 已安装/未完成 column). Each step carries the op-
		// specific fields the UI needs to render a colored diff preview:
		// jsonSet → key/value, modify → from/to, blockReplace/fetchAgentMd →
		// start/end markers.
		steps := []map[string]any{}
		if plan, err := installer.BuildPlan(in, agent); err == nil {
			done := installer.CheckOpsApplied(plan.Ops)
			for i, op := range plan.Ops {
				entry := map[string]any{
					"op":   op.Op,
					"path": op.DstAbs,
					"done": done[i],
				}
				switch op.Op {
				case "jsonSet":
					entry["key"] = op.Key
					entry["value"] = op.Value
				case "modify":
					entry["from"] = op.From
					entry["to"] = op.To
					entry["path"] = op.PathAbs
				case "append":
					entry["marker"] = op.Marker
					entry["path"] = op.PathAbs
				case "blockReplace", "blockRemove", "fetchAgentMd":
					entry["startMarker"] = op.StartMarker
					entry["endMarker"] = op.EndMarker
					entry["path"] = op.PathAbs
				}
				steps = append(steps, entry)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"installed":      inst.Found,
			"nameOK":         inst.NameOK,
			"version":        inst.Version,
			"installPath":    inst.InstallPath,
			"contentChecked": inst.ContentChecked,
			"contentMatched": inst.ContentMatched,
			"archiveVersion": inst.ArchiveVersion,
			"capabilities":   capabilities,
			"steps":          steps,
		})
	})

	ws.RegisterHandler("/api/agent/operate", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Agent  string `json:"agent"`
			Action string `json:"action"` // "restart" | "terminate"
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "bad body")
			return
		}
		if req.Agent == "" || (req.Action != "restart" && req.Action != "terminate") {
			writeJSONError(w, http.StatusBadRequest, "agent and action (restart|terminate) required")
			return
		}
		op := operatoragent.New(req.Agent, installer.DefaultRunner(), log.New(io.Discard, "", 0))
		if op == nil {
			writeJSONError(w, http.StatusNotFound, "no operator for agent")
			return
		}
		cap := operatoragent.CapRestart
		if req.Action == "terminate" {
			cap = operatoragent.CapTerminate
		}
		supported := false
		for _, c := range op.Capabilities() {
			if c == cap {
				supported = true
				break
			}
		}
		if !supported {
			writeJSONError(w, http.StatusBadRequest, "agent does not support "+req.Action)
			return
		}
		var err error
		if req.Action == "restart" {
			err = op.Restart(r.Context())
		} else {
			err = op.Terminate(r.Context())
		}
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": req.Action + " 指令已执行"})
	})

	ws.RegisterHandler("/api/agent/uninstall", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Agent string `json:"agent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(inErr))
			return
		}
		plan, err := installer.BuildUninstallPlan(in, req.Agent)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(err))
			return
		}
		backupDir, err := installer.ApplyUninstall(plan)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		resp := map[string]any{
			"ok":      true,
			"message": "插件已卸载",
		}
		if backupDir != "" {
			resp["backupDir"] = backupDir
			resp["message"] = "插件已卸载（原文件备份于 " + backupDir + "）"
		}
		_ = json.NewEncoder(w).Encode(resp)
	})

	ws.RegisterHandler("/api/agent/uninstall/plan", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		agent := r.URL.Query().Get("agent")
		if agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(inErr))
			return
		}
		plan, err := installer.BuildUninstallPlan(in, agent)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(err))
			return
		}
		// Per-step residue status from the uninstall plan (无残留 / 有残留):
		// done=true means the installed effect is already gone for that op.
		steps := []map[string]any{}
		done := installer.CheckUninstallOpsApplied(plan.Ops)
		for i, op := range plan.Ops {
			entry := map[string]any{
				"op":   op.Op,
				"path": op.PathAbs,
				"done": done[i],
			}
			switch op.Op {
			case "modify":
				entry["from"] = op.From
				entry["to"] = op.To
			case "jsonSetDelete":
				entry["key"] = op.Key
			case "appendRemove":
				entry["marker"] = op.Marker
			case "blockRemove":
				entry["startMarker"] = op.StartMarker
				entry["endMarker"] = op.EndMarker
			}
			steps = append(steps, entry)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"agent":    plan.Agent,
			"manifest": plan.Manifest.Version,
			"steps":    steps,
		})
	})

	ws.RegisterHandler("/api/agent/update", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Agent string `json:"agent"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Agent == "" {
			writeJSONError(w, http.StatusBadRequest, "agent required")
			return
		}
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(inErr))
			return
		}
		// Update = uninstall via the installed manifest, then install the
		// latest manifest the repo ships.
		newVersion, err := updateAgentToLatest(in, req.Agent)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(err))
			return
		}
		if req.Agent == "chatgpt" {
			client, clientErr := codexhooks.New()
			if clientErr != nil {
				writeJSONError(w, http.StatusServiceUnavailable, clientErr.Error())
				return
			}
			if err := client.SyncPlugin(r.Context()); err != nil {
				writeJSONError(w, http.StatusBadGateway, err.Error())
				return
			}
		}
		resp := map[string]any{"ok": true, "message": "已更新至 " + newVersion}
		if req.Agent == "chatgpt" {
			resp["hookAuthorizationRequired"] = true
			resp["restartRequired"] = true
			resp["message"] = "插件文件和 Codex cache 已更新。请重新审核 OpenBoss hooks，并完整退出后重新打开 ChatGPT。"
		}
		if plan, planErr := installer.BuildPlan(in, req.Agent); planErr == nil &&
			plan.Manifest.Restart != nil && plan.Manifest.Restart.Process != "" {
			var logBuf strings.Builder
			restartErr := installer.RestartDeclared(installer.DefaultRunner(), log.New(&logBuf, "", 0), plan.Manifest.Restart.Process)
			if restartErr != nil {
				resp["warning"] = "安装成功但重启 " + plan.Manifest.Restart.Process + " 失败: " + restartErr.Error()
			} else if msg := strings.TrimSpace(logBuf.String()); msg != "" {
				resp["warning"] = msg
			}
		}
		_ = json.NewEncoder(w).Encode(resp)
	})

	// Courier installer download for remote takeover:
	// GET /api/courier/download?platform=mac|win — streams the prebuilt
	// OpenBoss Courier package from courier/build/bin/. The button exists
	// only on the full (non-Courier) UI: the user downloads the appropriate
	// build, runs it on the target machine, and that machine becomes the
	// remote endpoint.
	ws.RegisterHandler("/api/courier/download", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		platform := r.URL.Query().Get("platform")
		if platform != "mac" && platform != "win" {
			writeJSONError(w, http.StatusBadRequest, `platform must be "mac" or "win"`)
			return
		}
		dir := filepath.Join(mustRepoRoot(), "courier", "build", "bin")
		var filename string
		switch platform {
		case "win":
			filename = "OpenBossCourier.exe"
		default:
			filename = "OpenBossCourier-" + Version + ".dmg"
		}
		full := filepath.Join(dir, filename)
		f, err := os.Open(full)
		if err != nil {
			writeJSONError(w, http.StatusNotFound, "Courier 安装包未找到（"+filename+"）。请先在项目根目录运行 ./pack.sh courier-mac 或 ./pack.sh courier-win。")
			return
		}
		defer f.Close()
		stat, err := f.Stat()
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filename))
		w.Header().Set("Content-Length", fmt.Sprintf("%d", stat.Size()))
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, f)
	})
}

// mustRepoRoot resolves the source checkout root so the courier download
// endpoint can locate prebuilt packages. The server may run from a packaged
// app (build/bin) or from the repo (./bin/boss); walk up from the executable
// until either courier/build/bin exists. Falls back to the user home so the
// endpoint degrades to a 404 instead of panicking.
func mustRepoRoot() string {
	exe, err := os.Executable()
	if err == nil {
		dir := filepath.Dir(exe)
		for i := 0; i < 6; i++ {
			if fileExists(filepath.Join(dir, "courier", "build", "bin")) {
				return dir
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	home, _ := os.UserHomeDir()
	return home
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// updateAgentToLatest uninstalls the agent's currently installed plugin using
// its on-disk manifest and then applies the latest manifest from the repo.
func updateAgentToLatest(in installer.DetectInput, agent string) (string, error) {
	// Version gate first, against the NEW manifest: never uninstall the
	// working install and then discover the latest manifest cannot be
	// installed because the installed agent version is outside its
	// agentCompatible range.
	if err := installer.CheckAgentCompatible(in, agent); err != nil {
		return "", err
	}
	// Uninstall from the current (installed) manifest first so old-version
	// operations that the latest manifest no longer carries are still undone.
	plan, err := installer.BuildUninstallPlan(in, agent)
	if err != nil {
		return "", err
	}
	if _, err := installer.ApplyUninstall(plan); err != nil {
		return "", err
	}
	newPlan, err := installer.BuildPlan(in, agent)
	if err != nil {
		return "", err
	}
	if err := installer.ApplyManifest(newPlan); err != nil {
		return "", err
	}
	return newPlan.Manifest.Version, nil
}
