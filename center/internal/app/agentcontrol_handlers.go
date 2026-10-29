package app

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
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
		version := r.URL.Query().Get("version")
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(inErr))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		inst, _ := installer.CheckInstalled(in, agent, version)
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
		restartHint := ""
		if plan, err := installer.BuildPlan(in, agent, version); err == nil {
			restartHint = plan.Manifest.RestartHint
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
			// Runtime-cache hosts finish with a step that is not an operation:
			// the payload must also land in the host's own cache and its
			// install record must point there, otherwise the host keeps
			// running the previous version after the marketplace update.
			if plan.Runtime != nil {
				steps = append(steps, map[string]any{
					"op":   "runtimeCache",
					"path": filepath.Join(plan.Runtime.CacheRoot, plan.Manifest.Version),
					"done": installer.RuntimeCacheApplied(plan),
				})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"installed":      inst.Found,
			"nameOK":         inst.NameOK,
			"version":        inst.Version,
			"versionLabel":   inst.VersionLabel,
			"installPath":    inst.InstallPath,
			"contentChecked": inst.ContentChecked,
			"contentMatched": inst.ContentMatched,
			"archiveVersion": inst.ArchiveVersion,
			"restartHint":    restartHint,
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
			Agent   string `json:"agent"`
			Version string `json:"version"`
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
		plan, err := installer.BuildUninstallPlan(in, req.Agent, req.Version)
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
		version := r.URL.Query().Get("version")
		in, inErr := gatherInstallInputs()
		if inErr != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(inErr))
			return
		}
		plan, err := installer.BuildUninstallPlan(in, agent, version)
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
			Agent   string `json:"agent"`
			Version string `json:"version"`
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
		// Update = uninstall the installed version via its manifest, then
		// reinstall the same version package (labels are never switched
		// automatically — that stays a manual choice in the version table).
		newVersion, err := updateAgentToLatest(in, req.Agent, req.Version)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, pluginErrorText(err))
			return
		}
		var (
			hookCount   int
			hookAuthErr error
		)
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
			// 更新会换掉 hook 命令，旧 trusted_hash 随之失效：跟着装完就重新
			// 授信一次，跟首次安装同一套（失败不拦更新，交给 UI 显示）。
			inspection, authErr := client.AutoAuthorize(r.Context(), "")
			hookCount, hookAuthErr = len(inspection.Hooks), authErr
		}
		resp := map[string]any{"ok": true, "message": "已更新至 " + newVersion}
		if req.Agent == "chatgpt" {
			resp["restartRequired"] = true
			resp["hookCount"] = hookCount
			if hookAuthErr != nil {
				resp["hookAuthorization"] = "failed"
				resp["hookAuthorizationError"] = hookAuthErr.Error()
				resp["message"] = "插件已更新，但 hooks 自动授权失败。请展开「Hooks 授权」这一步手动授权，再完整退出后重新打开 ChatGPT。"
			} else {
				resp["hookAuthorization"] = "done"
				resp["message"] = fmt.Sprintf("插件已更新，%d 条 hooks 已重新授权。请完整退出后重新打开 ChatGPT。", hookCount)
			}
		}
		if plan, planErr := installer.BuildPlan(in, req.Agent, req.Version); planErr == nil &&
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

}

// updateAgentToLatest uninstalls the agent's currently installed plugin using
// its on-disk manifest and then reapplies the same version package from the
// repo (explicit version label when given, else the detected installed
// version, else the package default).
func updateAgentToLatest(in installer.DetectInput, agent, version string) (string, error) {
	label := version
	if label == "" {
		if inst, err := installer.CheckInstalled(in, agent, ""); err == nil {
			label = inst.VersionLabel
		}
	}
	// Uninstall from the current (installed) manifest first so old-version
	// operations that the latest manifest no longer carries are still undone.
	plan, err := installer.BuildUninstallPlan(in, agent, label)
	if err != nil {
		return "", err
	}
	if _, err := installer.ApplyUninstall(plan); err != nil {
		return "", err
	}
	newPlan, err := installer.BuildPlan(in, agent, label)
	if err != nil {
		return "", err
	}
	if err := installer.ApplyManifest(newPlan); err != nil {
		return "", err
	}
	return newPlan.Manifest.Version, nil
}
