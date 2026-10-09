// Legacy canvas migration for the boss-tool nodes.
//
// The original canvas had a single 「调用 boss 工具」node (BossTool) fed by one
// Condition rule matching `eventType ∈ {boss_quiet, boss_stop, boss_progress}`.
// Boss is now three separate concerns with separate outputs:
//
//	bossQuiet    → BossQuiet
//	bossProgress → BossProgress
//	bossStop     → Session Sheet(State=stopped;EndAt=now)
//
// So the migration splits the one classifier rule into three named rules and
// wires each output to its target. BossStop is gone: stopping a session is a
// plain sheet write — Center only records the stop and never aborts the
// remote agent session, so every historical 「Send Abort」 node is stripped
// from stored canvases too.
//
// The rewrite is idempotent: it triggers only while a BossTool/BossStop or a
// SendAbort node remains, and the target graph contains none.
package app

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// sessionSheetStopValues mark a session stopped with the same sheet fields
// sheet.Stop() writes (EndAt anchors the stop grace window).
var sessionSheetStopValues = map[string]string{
	"op":          "write",
	"matchFields": "sessionID",
	"writeFields": "State;EndAt",
	"newValues":   "stopped;now",
}

const (
	datatableFile = "center/internal/nodelogic/datatable.go"
	executorFile  = "center/internal/nodelogic/executor.go"
)

// migrateBossNodes rewrites the stored canvas if it still carries a BossTool /
// BossStop node or a historical SendAbort node. It is the only load-time
// canvas migration and is safe to call on every startup.
func migrateBossNodes(store *topologystore.Store, logf func(string, ...interface{})) {
	if store == nil {
		return
	}
	flow := store.Flow()
	if len(flow) == 0 {
		return
	}
	out, changed := splitBossNodes(flow)
	if stripped, c := stripSendAbortNodes(out); c {
		out, changed = stripped, true
	}
	if !changed {
		return
	}
	store.SetFlow(out)
	logf("topology: boss node migration (sheet stop only; SendAbort stripped)")
}

// migrateCanvasValues re-applies two entry-2 canvas value fixes that were
// originally made on the live canvas by hand, so a reset/redraw does not
// silently revert them. Both are matched by their exact legacy value, so the
// rewrite is idempotent and never fights a deliberate later change:
//
//	entry-2 poll filter:     append deleted;archived to the state list
//	entry-2 ok-revive write: stopped;0;0 -> working;0;0
func migrateCanvasValues(store *topologystore.Store, logf func(string, ...interface{})) {
	if store == nil {
		return
	}
	flow := store.Flow()
	if len(flow) == 0 {
		return
	}
	out, changed := fixEntry2Values(flow)
	if next, c := migrateStateToken(out); c {
		out, changed = next, true
	}
	if !changed {
		return
	}
	store.SetFlow(out)
	logf("topology: normalized entry-2 poll filter / ok-revive / system_error state values")
}

const (
	legacyPollFilter   = "working;subsession_working;stopped;error;sick;remind_failed"
	pollFilterWithTerm = legacyPollFilter + ";deleted;archived"
	legacyReviveValues = "stopped;0;0"
	reviveValues       = "working;0;0"
	reviveWriteFields  = "State;NotFoundStreak;NotFoundStreakAt"
)

// fixEntry2Values performs the in-memory rewrite. Returns (flow, false) when
// neither legacy value is present or the document cannot be understood.
func fixEntry2Values(flow []byte) ([]byte, bool) {
	var doc map[string]any
	if err := json.Unmarshal(flow, &doc); err != nil {
		return flow, false
	}
	rawNodes, _ := doc["nodes"].([]any)
	if len(rawNodes) == 0 {
		return flow, false
	}
	changed := false
	for _, raw := range rawNodes {
		n, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		data, _ := n["data"].(map[string]any)
		values, _ := data["values"].(map[string]any)
		if values == nil {
			continue
		}
		if v, _ := values["value"].(string); v == legacyPollFilter {
			values["value"] = pollFilterWithTerm
			changed = true
		}
		wf, _ := values["writeFields"].(string)
		nv, _ := values["newValues"].(string)
		if wf == reviveWriteFields && nv == legacyReviveValues {
			values["newValues"] = reviveValues
			changed = true
		}
	}
	if !changed {
		return flow, false
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return flow, false
	}
	return out, true
}

// migrateStateToken folds the retired state token "error" onto its replacement
// "system_error" across a stored canvas: Condition State conditions, Constant
// values (state-list filters and `{"State":"error"}` write values) and legacy
// per-field writes. Query-result values (`item.result = "error"`) are not
// states and stay untouched. Idempotent: a fully migrated canvas has no
// standalone "error" state token left.
func migrateStateToken(flow []byte) ([]byte, bool) {
	var doc map[string]any
	if err := json.Unmarshal(flow, &doc); err != nil {
		return flow, false
	}
	rawNodes, _ := doc["nodes"].([]any)
	if len(rawNodes) == 0 {
		return flow, false
	}
	changed := false
	for _, raw := range rawNodes {
		n, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		data, _ := n["data"].(map[string]any)
		values, _ := data["values"].(map[string]any)
		if values == nil {
			continue
		}
		name := ""
		if node, ok := data["node"].(map[string]any); ok {
			name, _ = node["name"].(string)
		}
		switch name {
		case "Condition":
			if rules, ok := values["rules"].(string); ok {
				if next, ok := rewriteStateListRules(rules); ok {
					values["rules"] = next
					changed = true
				}
			}
		case "Constant":
			if v, ok := values["value"].(string); ok {
				if next, ok := rewriteStateConstantValue(v); ok {
					values["value"] = next
					changed = true
				}
			}
		}
		if wf, ok := values["writeFields"].(string); ok {
			if nv, ok := values["newValues"].(string); ok {
				if next, ok := rewriteStateFieldWrite(wf, nv); ok {
					values["newValues"] = next
					changed = true
				}
			}
		}
	}
	if !changed {
		return flow, false
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return flow, false
	}
	return out, true
}

// rewriteStateTokenList replaces a standalone "error" token with
// "system_error" in a semicolon-separated state list.
func rewriteStateTokenList(value string) (string, bool) {
	if value == "" {
		return value, false
	}
	tokens := strings.Split(value, ";")
	changed := false
	for i, t := range tokens {
		if strings.TrimSpace(t) == "error" {
			tokens[i] = "system_error"
			changed = true
		}
	}
	if !changed {
		return value, false
	}
	return strings.Join(tokens, ";"), true
}

// rewriteStateConstantValue rewrites a Constant node's value: either a JSON
// object carrying `State == "error"`, or a bare state-list token string.
func rewriteStateConstantValue(value string) (string, bool) {
	if strings.HasPrefix(strings.TrimSpace(value), "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(value)), &obj); err != nil {
			return value, false
		}
		if state, _ := obj["State"].(string); strings.TrimSpace(state) != "error" {
			return value, false
		}
		obj["State"] = "system_error"
		out, err := json.Marshal(obj)
		if err != nil {
			return value, false
		}
		return string(out), true
	}
	return rewriteStateTokenList(value)
}

// rewriteStateListRules rewrites the "error" token inside every State condition
// of a Condition node's rules JSON.
func rewriteStateListRules(rules string) (string, bool) {
	var parsed []map[string]any
	if err := json.Unmarshal([]byte(rules), &parsed); err != nil {
		return rules, false
	}
	changed := false
	for _, rule := range parsed {
		conds, _ := rule["conds"].([]any)
		for _, raw := range conds {
			cond, _ := raw.(map[string]any)
			if cond == nil {
				continue
			}
			if field, _ := cond["field"].(string); strings.TrimSpace(field) != "State" {
				continue
			}
			value, _ := cond["value"].(string)
			if next, ok := rewriteStateTokenList(value); ok {
				cond["value"] = next
				changed = true
			}
		}
	}
	if !changed {
		return rules, false
	}
	out, err := json.Marshal(parsed)
	if err != nil {
		return rules, false
	}
	return string(out), true
}

// rewriteStateFieldWrite rewrites the legacy per-field pair
// `writeFields=...;State;...` / `newValues=...;error;...`.
func rewriteStateFieldWrite(writeFields, newValues string) (string, bool) {
	fields := strings.Split(writeFields, ";")
	values := strings.Split(newValues, ";")
	for i, f := range fields {
		if strings.TrimSpace(f) != "State" || i >= len(values) {
			continue
		}
		if strings.TrimSpace(values[i]) == "error" {
			values[i] = "system_error"
			return strings.Join(values, ";"), true
		}
	}
	return newValues, false
}

// splitBossNodes performs the in-memory rewrite. Returns (flow, false) unchanged
// when there is nothing to migrate, the classifier rule cannot be found, or the
// document cannot be understood.
func splitBossNodes(flow []byte) ([]byte, bool) {
	var doc map[string]any
	if err := json.Unmarshal(flow, &doc); err != nil {
		return flow, false
	}
	rawNodes, _ := doc["nodes"].([]any)
	rawEdges, _ := doc["edges"].([]any)
	if len(rawNodes) == 0 {
		return flow, false
	}

	remove := map[string]bool{} // ids of BossTool/BossStop nodes to drop
	keep := map[string]string{} // name -> id of existing BossQuiet/BossProgress
	family := map[string]bool{} // ids of every boss-family node (removed + kept)
	existing := map[string]bool{}
	var base map[string]any // first removed node, for position/parent/file
	// The Condition node owning the combined boss rule: split in place.
	condNode := map[string]any(nil)
	condID := ""
	splitDone := false
	for _, raw := range rawNodes {
		n, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := n["id"].(string)
		if id != "" {
			existing[id] = true
		}
		switch canvasNodeName(n) {
		case "BossTool", "BossStop":
			if id == "" {
				continue
			}
			remove[id] = true
			family[id] = true
			if base == nil {
				base = n
			}
		case "BossQuiet", "BossProgress":
			if id != "" {
				keep[canvasNodeName(n)] = id
				family[id] = true
			}
		case "Condition":
			if !splitDone && splitBossRule(n) {
				condNode, condID, splitDone = n, id, true
			}
		}
	}
	if len(remove) == 0 {
		return flow, false
	}
	if condNode == nil {
		// No classifier rule to split: leave the canvas alone (runner keeps a
		// BossTool/BossStop compatibility dispatch so it still executes).
		return flow, false
	}

	baseX, baseY := nodePos(base)
	parentGroup := nodeParent(base)
	filePath := nodeFilePath(base)
	if filePath == "" {
		filePath = executorFile
	}

	// Rebuild the node list: drop removed, ensure quiet/progress, add the stop
	// chain (sheet write + abort).
	newNodes := make([]any, 0, len(rawNodes)+2)
	var added []string
	for _, raw := range rawNodes {
		n, _ := raw.(map[string]any)
		if n != nil {
			if id, _ := n["id"].(string); remove[id] {
				continue
			}
		}
		newNodes = append(newNodes, raw)
	}
	add := func(n map[string]any) {
		id, _ := n["id"].(string)
		newNodes = append(newNodes, n)
		added = append(added, id)
	}

	quietID := keep["BossQuiet"]
	if quietID == "" {
		quietID = uniqueNodeID(filePath+"#BossQuiet", existing)
		existing[quietID] = true
		add(mkCanvasNode(quietID, "Boss Quiet", filePath, baseX, baseY-160, parentGroup, nil))
	}
	progressID := keep["BossProgress"]
	if progressID == "" {
		progressID = uniqueNodeID(filePath+"#BossProgress", existing)
		existing[progressID] = true
		add(mkCanvasNode(progressID, "Boss Progress", filePath, baseX, baseY+160, parentGroup, nil))
	}
	sheetID := uniqueNodeID(datatableFile+"#SessionSheet", existing)
	existing[sheetID] = true
	add(mkCanvasNode(sheetID, "Session Sheet", datatableFile, baseX+220, baseY, parentGroup, sessionSheetStopValues))

	// Rebuild edges: drop every family edge, then wire the three split rule
	// outputs. Conditional/other edges (not touching the family) are kept.
	newEdges := make([]any, 0, len(rawEdges)+3)
	for _, raw := range rawEdges {
		e, ok := raw.(map[string]any)
		if !ok {
			newEdges = append(newEdges, raw)
			continue
		}
		src, _ := e["source"].(string)
		tgt, _ := e["target"].(string)
		if family[src] || family[tgt] {
			continue
		}
		newEdges = append(newEdges, e)
	}
	seq := 0
	link := func(source, target, handle string) {
		newEdges = append(newEdges, map[string]any{
			"id":           fmt.Sprintf("boss-mig-%d", seq),
			"source":       source,
			"target":       target,
			"sourceHandle": handle,
			"targetHandle": "in:data",
		})
		seq++
	}
	link(condID, quietID, "out:bossQuiet")
	link(condID, progressID, "out:bossProgress")
	link(condID, sheetID, "out:bossStop")

	// Group membership: drop removed ids, append the new nodes to the group that
	// hosted the removed node.
	for _, raw := range newNodes {
		n, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		data, _ := n["data"].(map[string]any)
		if data == nil {
			continue
		}
		children, ok := data["children"].([]any)
		if !ok {
			continue
		}
		out := make([]any, 0, len(children)+len(added))
		present := map[string]bool{}
		for _, c := range children {
			cs, _ := c.(string)
			if remove[cs] {
				continue
			}
			out = append(out, c)
			present[cs] = true
		}
		if gid, _ := n["id"].(string); gid == parentGroup {
			for _, a := range added {
				if !present[a] {
					out = append(out, a)
					present[a] = true
				}
			}
		}
		data["children"] = out
	}

	doc["nodes"] = newNodes
	doc["edges"] = newEdges
	out, err := json.Marshal(doc)
	if err != nil {
		return flow, false
	}
	return out, true
}

// stripSendAbortNodes removes every historical 「发送中止」(SendAbort) node,
// the edges touching it and its id from group children. Center only records a
// stop on its own sheet and never aborts the remote agent session, so canvases
// migrated before that decision must not keep the node alive. Idempotent.
func stripSendAbortNodes(flow []byte) ([]byte, bool) {
	var doc map[string]any
	if err := json.Unmarshal(flow, &doc); err != nil {
		return flow, false
	}
	rawNodes, _ := doc["nodes"].([]any)
	if len(rawNodes) == 0 {
		return flow, false
	}
	removed := map[string]bool{}
	nodes := make([]any, 0, len(rawNodes))
	for _, raw := range rawNodes {
		n, _ := raw.(map[string]any)
		if n != nil && sendAbortNodeName(canvasNodeName(n)) {
			if id, _ := n["id"].(string); id != "" {
				removed[id] = true
			}
			continue
		}
		nodes = append(nodes, raw)
	}
	if len(removed) == 0 {
		return flow, false
	}

	rawEdges, _ := doc["edges"].([]any)
	edges := make([]any, 0, len(rawEdges))
	for _, raw := range rawEdges {
		e, _ := raw.(map[string]any)
		if e != nil {
			src, _ := e["source"].(string)
			tgt, _ := e["target"].(string)
			if removed[src] || removed[tgt] {
				continue
			}
		}
		edges = append(edges, raw)
	}
	// Drop removed ids from group / container children lists.
	for _, raw := range nodes {
		n, _ := raw.(map[string]any)
		if n == nil {
			continue
		}
		data, _ := n["data"].(map[string]any)
		if data == nil {
			continue
		}
		children, ok := data["children"].([]any)
		if !ok {
			continue
		}
		out := make([]any, 0, len(children))
		for _, c := range children {
			id, _ := c.(string)
			if !removed[id] {
				out = append(out, c)
			}
		}
		data["children"] = out
	}

	doc["nodes"] = nodes
	doc["edges"] = edges
	out, err := json.Marshal(doc)
	if err != nil {
		return flow, false
	}
	return out, true
}

// sendAbortNodeName matches the retired 「发送中止」 function by its display
// name, including the pre-rename spelling seen in old canvases.
func sendAbortNodeName(name string) bool {
	return name == "Send Abort" || name == "SendAbort"
}

// splitBossRule finds the combined boss rule in a Condition node's `rules` and
// replaces it with bossQuiet/bossStop/bossProgress rules (each keeping the other
// conditions). Returns false when no such rule exists. Mutates the node in place.
func splitBossRule(cond map[string]any) bool {
	data, _ := cond["data"].(map[string]any)
	if data == nil {
		return false
	}
	values, _ := data["values"].(map[string]any)
	if values == nil {
		return false
	}
	rulesStr, _ := values["rules"].(string)
	if rulesStr == "" {
		return false
	}
	var rules []map[string]any
	if err := json.Unmarshal([]byte(rulesStr), &rules); err != nil {
		return false
	}
	for i, r := range rules {
		conds, _ := r["conds"].([]any)
		condIdx := -1
		for j, c := range conds {
			cm, _ := c.(map[string]any)
			if cm == nil {
				continue
			}
			if f, _ := cm["field"].(string); f != "eventType" {
				continue
			}
			if v, _ := cm["value"].(string); bossEventType(v) {
				condIdx = j
				break
			}
		}
		if condIdx < 0 {
			continue
		}
		out := make([]map[string]any, 0, len(rules)+2)
		out = append(out, rules[:i]...)
		for _, spec := range []struct{ name, value string }{
			{"bossQuiet", "boss_quiet"},
			{"bossStop", "boss_stop"},
			{"bossProgress", "boss_progress"},
		} {
			clone := cloneJSONMap(r)
			rc, _ := clone["conds"].([]any)
			cm, _ := rc[condIdx].(map[string]any)
			cm["value"] = spec.value
			clone["name"] = spec.name
			out = append(out, clone)
		}
		out = append(out, rules[i+1:]...)
		b, err := json.Marshal(out)
		if err != nil {
			return false
		}
		values["rules"] = string(b)
		return true
	}
	return false
}

// bossEventType reports whether a semicolon-separated rule value names any boss
// event type.
func bossEventType(value string) bool {
	for _, part := range strings.Split(value, ";") {
		switch strings.TrimSpace(part) {
		case "boss_quiet", "boss_stop", "boss_progress":
			return true
		}
	}
	return false
}

// canvasNodeName reads data.node.name from a flow node.
func canvasNodeName(n map[string]any) string {
	data, _ := n["data"].(map[string]any)
	if data == nil {
		return ""
	}
	node, _ := data["node"].(map[string]any)
	if node == nil {
		return ""
	}
	name, _ := node["name"].(string)
	return name
}

func nodePos(n map[string]any) (float64, float64) {
	pos, _ := n["position"].(map[string]any)
	if pos == nil {
		return 0, 0
	}
	x, _ := pos["x"].(float64)
	y, _ := pos["y"].(float64)
	return x, y
}

func nodeParent(n map[string]any) string {
	data, _ := n["data"].(map[string]any)
	if data == nil {
		return ""
	}
	p, _ := data["parent"].(string)
	return p
}

func nodeFilePath(n map[string]any) string {
	data, _ := n["data"].(map[string]any)
	if data == nil {
		return ""
	}
	node, _ := data["node"].(map[string]any)
	if node == nil {
		return ""
	}
	fp, _ := node["filePath"].(string)
	return fp
}

// uniqueNodeID appends the scanner's instance suffix when the id is taken.
func uniqueNodeID(base string, existing map[string]bool) string {
	if !existing[base] {
		return base
	}
	for i := 1; ; i++ {
		cand := fmt.Sprintf("%s#%d", base, i)
		if !existing[cand] {
			return cand
		}
	}
}

// mkCanvasNode builds a fresh function node. The scanned snapshot in data.node
// is minimal: the browser refreshes it from the latest scan (findScanned), so
// only id/name must be right for the engine's name dispatch.
func mkCanvasNode(id, name, filePath string, x, y float64, parent string, values map[string]string) map[string]any {
	if values == nil {
		values = map[string]string{}
	}
	data := map[string]any{
		"node": map[string]any{
			"id":         id,
			"name":       name,
			"language":   "go",
			"filePath":   filePath,
			"params":     []any{},
			"returnType": "JSON",
		},
		"values": values,
	}
	if parent != "" {
		data["parent"] = parent
	}
	return map[string]any{
		"id":       id,
		"type":     "function",
		"position": map[string]any{"x": x, "y": y},
		"data":     data,
	}
}

// cloneJSONMap deep-copies a JSON-shaped map (used to clone a rule before edits).
func cloneJSONMap(m map[string]any) map[string]any {
	b, err := json.Marshal(m)
	if err != nil {
		return map[string]any{}
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return map[string]any{}
	}
	return out
}
