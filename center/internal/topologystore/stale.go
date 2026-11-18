// Stale-canvas safeguard: the browser canvas owns a set of lifecycle branches
// (deleted分流 / 冷冻倒计时 / 静默截止触发) that Go no longer falls back to.
// A canvas stored by a build that predates those branches would silently stop
// maintaining the deleted flag and the freeze arm/gates and never fire the
// quiet-deadline reminder — so every canvas saved from now on declares the
// branches it carries (`features`), and a stored canvas missing any required
// one is backed up and rebuilt from the embedded factory default on load.
//
// 冷冻倒计时的分工：画布只保留两端——终态写入值把 Freezing 置 5、静默门限读
// Freezing = 0；每秒递减在 sheet 服务里（SweepFreezing）。freeze-countdown
// 标记照旧必需：老画布既不置 5 也不读 0，倒计时就没有可递减/可放行的对象。
//
// trigger-scopes plugs into the same mechanism: the engine now recognizes
// triggers by role (触发器容器 Trigger: Timer / Trigger: Eye Event) and the
// standalone Timer/EyeEvent node types are gone. A canvas still wired the old
// way would run nothing, so it must be rebuilt like any other stale canvas.
//
// Why a `features` array instead of another layoutV bump: today's stale saves
// and today's good saves can share layoutV 82 (the version where the promote
// work landed), so the version number alone cannot tell them apart. The
// feature list names the canvas capabilities the engine depends on; a later
// capability gets appended here (and to the web FLOW_FEATURES list in
// web/src/components/node/layout.ts) without churning layoutV for saves that
// do not need data migration.
package topologystore

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"
)

// requiredCanvasFeatures are the canvas branches the node engine relies on.
// Kept in sync with FLOW_FEATURES in web/src/components/node/layout.ts.
var requiredCanvasFeatures = []string{
	"deleted-branch",
	"freeze-countdown",
	"deadline-trigger",
	"trigger-scopes",
	// remind-failed-terminal: 发送失败达上限写入的 remind_failed 是终态——不在
	// 查询请求常量（不再轮询、不再被 poll ok 复活，恢复靠 EYE 上报）。旧画布
	// 每 30 秒把它写回 working、静默链随即重提醒再失败，形成僵尸循环。
	"remind-failed-terminal",
	// poll-heal-system-error-only: poll ok 只证明「EYE 查得到该会话」，因此只
	// 解除查询故障态 system_error；sick（投递失败封顶）/deleted/archived/
	// parent_archived 不再被 poll ok 写回 working。旧画布会把可服务故障态与
	// 查询故障态混在一个复活名单里，一处 poll ok 就把所有故障态洗回工作态。
	"poll-heal-system-error-only",
}

// RequiredCanvasFeatures returns a copy of the canvas feature markers the node
// engine depends on. Exported so the embedded web UI's build stamp can be
// checked against it at startup (app.webuiBuildInfoWarning) and in tests.
func RequiredCanvasFeatures() []string {
	return append([]string(nil), requiredCanvasFeatures...)
}

// missingCanvasFeatures returns the required features absent from a canvas
// document. A blank flow has nothing to check (nil). A document that cannot be
// parsed lacks every feature by definition — the engine could not run it
// either, so it is rebuilt like any other stale canvas.
func missingCanvasFeatures(flow string) []string {
	if strings.TrimSpace(flow) == "" {
		return nil
	}
	var doc struct {
		Features []string `json:"features"`
	}
	have := map[string]bool{}
	if err := json.Unmarshal([]byte(flow), &doc); err == nil {
		for _, f := range doc.Features {
			have[strings.TrimSpace(f)] = true
		}
	}
	var missing []string
	for _, want := range requiredCanvasFeatures {
		if !have[want] {
			missing = append(missing, want)
		}
	}
	return missing
}

// canvasFeaturesSaveReason is the 422 body for a save rejected because the
// incoming canvas lacks required feature branches (see missingCanvasFeatures).
// The browser surfaces the response body verbatim as
// 「画布保存失败：<body>」, so it names the missing modules and the one user
// action that fixes the situation (reload to load the current canvas build).
func canvasFeaturesSaveReason(missing []string) string {
	return fmt.Sprintf("画布缺少必需模块：%s（请刷新页面以载入新版画布）", strings.Join(missing, "、"))
}

// writeCanvasBackup copies the prior topology.json bytes to a dated sibling
// (<path>.bak-<YYYYMMDD-HHMMSS>, with a numeric suffix when two rebuilds share
// a second) so the stale canvas is never silently destroyed.
func writeCanvasBackup(path string, raw []byte) (string, error) {
	base := fmt.Sprintf("%s.bak-%s", path, time.Now().Format("20060102-150405"))
	target := base
	for i := 2; ; i++ {
		_, err := os.Stat(target)
		if err == nil {
			target = fmt.Sprintf("%s-%d", base, i)
			continue
		}
		if !os.IsNotExist(err) {
			return "", fmt.Errorf("stat backup %q: %w", target, err)
		}
		break
	}
	if err := os.WriteFile(target, raw, 0o600); err != nil {
		return "", fmt.Errorf("write backup %q: %w", target, err)
	}
	return target, nil
}

// rebuildStaleCanvasesLocked is the LoadFrom-time safeguard. It rebuilds any
// stored canvas slot missing a required feature:
//
//   - flow (live canvas)      → replaced with the embedded factory default;
//   - defaultFlow (user「设为默认拓扑」snapshot) → cleared, so the factory
//     default takes over (same effective canvas, without pretending the user
//     saved it).
//
// The whole prior file is backed up first; if the backup cannot be written the
// safeguard aborts and the stale canvas stays in place (losing user data to a
// failed backup would be worse than running one more startup with the old
// canvas). A successful rebuild is persisted immediately, so the next load
// sees the factory default and does nothing (no rebuild churn).
func (s *Store) rebuildStaleCanvasesLocked(raw []byte) {
	flowMissing := missingCanvasFeatures(s.flow)
	defaultMissing := missingCanvasFeatures(s.defaultFlow)
	if len(flowMissing) == 0 && len(defaultMissing) == 0 {
		return
	}
	backup, err := writeCanvasBackup(s.path, raw)
	if err != nil {
		s.staleErr = err
		return
	}
	if len(flowMissing) > 0 {
		s.flow = string(builtinDefaultFlow)
		s.staleNotes = append(s.staleNotes, fmt.Sprintf(
			"stored canvas lacks %s, rebuilt from factory default (backup: %s)",
			strings.Join(flowMissing, ", "), backup))
	}
	if len(defaultMissing) > 0 {
		s.defaultFlow = ""
		s.staleNotes = append(s.staleNotes, fmt.Sprintf(
			"stored default canvas lacks %s, rebuilt from factory default (backup: %s)",
			strings.Join(defaultMissing, ", "), backup))
	}
	if err := s.persistLocked(); err != nil {
		s.staleErr = fmt.Errorf("persist rebuilt canvas: %w", err)
	}
}

// StaleCanvasNotes returns one line per canvas slot rebuilt by the load-time
// stale-canvas safeguard, already formatted for logf("topology: %s", line).
// Empty when the stored canvases were fine (the normal case).
func (s *Store) StaleCanvasNotes() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]string(nil), s.staleNotes...)
}

// StaleCanvasRebuildErr reports why the safeguard left a stale canvas in
// place (backup or persist failure). nil on the normal path.
func (s *Store) StaleCanvasRebuildErr() error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.staleErr
}
