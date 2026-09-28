// Legacy canvas migration: the single 「调用 boss 工具」node (BossTool) is split
// into three typed nodes (BossQuiet / BossStop / BossProgress), one per boss
// tool type. Old saved canvases still point at BossTool; rather than wiping the
// hand-drawn graph (bumping LAYOUT_VERSION replays the empty default), we rewrite
// the stored flow in place on startup.
//
// Fan-out, not rule-splitting: every incoming edge of the old node is cloned to
// the three new nodes (the classifier's `out:bossTool` handle is untouched). Each
// new node claims exactly one eventType and passes nothing through for the other
// two, so the fan-out never runs a boss action twice. The migration is
// idempotent — once no BossTool node remains it is a no-op.
package app

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// bossNodeName is the legacy node name being replaced.
const bossNodeName = "BossTool"

// bossSplitNodeNames are the typed replacements, in stacking order.
var bossSplitNodeNames = []string{"BossQuiet", "BossStop", "BossProgress"}

// migrateBossNodes rewrites the stored canvas if it still carries a BossTool
// node. It is the only load-time canvas migration and is safe to call on every
// startup.
func migrateBossNodes(store *topologystore.Store, logf func(string, ...interface{})) {
	if store == nil {
		return
	}
	flow := store.Flow()
	if len(flow) == 0 {
		return
	}
	out, changed := splitBossNodes(flow)
	if !changed {
		return
	}
	store.SetFlow(out)
	logf("topology: migrated legacy %s node into %s", bossNodeName, strings.Join(bossSplitNodeNames, " / "))
}

// splitBossNodes performs the in-memory rewrite. Returns (flow, false) unchanged
// when there is nothing to migrate or the document cannot be understood.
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

	// Index existing node ids and locate every legacy BossTool node.
	existing := map[string]bool{}
	oldIDs := map[string]bool{}
	for _, raw := range rawNodes {
		n, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if id, _ := n["id"].(string); id != "" {
			existing[id] = true
		}
		if canvasNodeName(n) == bossNodeName {
			if id, _ := n["id"].(string); id != "" {
				oldIDs[id] = true
			}
		}
	}
	if len(oldIDs) == 0 {
		return flow, false
	}

	// Rebuild the node list, expanding each legacy node into three.
	replacement := map[string][]string{}
	newNodes := make([]any, 0, len(rawNodes)+2*len(oldIDs))
	for _, raw := range rawNodes {
		n, ok := raw.(map[string]any)
		if !ok {
			newNodes = append(newNodes, raw)
			continue
		}
		id, _ := n["id"].(string)
		if !oldIDs[id] {
			newNodes = append(newNodes, n)
			continue
		}
		ids := make([]string, 0, len(bossSplitNodeNames))
		for i, name := range bossSplitNodeNames {
			nid := uniqueNodeID(baseNodeID(n, name), existing)
			existing[nid] = true
			ids = append(ids, nid)
			newNodes = append(newNodes, cloneBossNode(n, nid, name, i))
		}
		replacement[id] = ids
	}

	// Clone edges: every edge touching a legacy node fans out to the three.
	newEdges := make([]any, 0, len(rawEdges)+4*len(oldIDs))
	for _, raw := range rawEdges {
		e, ok := raw.(map[string]any)
		if !ok {
			newEdges = append(newEdges, raw)
			continue
		}
		src, _ := e["source"].(string)
		tgt, _ := e["target"].(string)
		srcOld, tgtOld := oldIDs[src], oldIDs[tgt]
		switch {
		case srcOld && tgtOld:
			// A legacy-to-legacy edge cannot be routed by type; fan out full cross
			// product so both endpoints keep a connection.
			for si, s := range replacement[src] {
				for ti, d := range replacement[tgt] {
					ne := cloneJSON(e)
					ne["source"], ne["target"] = s, d
					ne["id"] = edgeID(e, fmt.Sprintf("mig%d-%d", si, ti))
					newEdges = append(newEdges, ne)
				}
			}
		case tgtOld:
			for i, d := range replacement[tgt] {
				ne := cloneJSON(e)
				ne["target"] = d
				ne["id"] = edgeID(e, fmt.Sprintf("mig%d", i))
				newEdges = append(newEdges, ne)
			}
		case srcOld:
			for i, s := range replacement[src] {
				ne := cloneJSON(e)
				ne["source"] = s
				ne["id"] = edgeID(e, fmt.Sprintf("mig%d", i))
				newEdges = append(newEdges, ne)
			}
		default:
			newEdges = append(newEdges, e)
		}
	}

	// Group membership (`data.children`) must point at the new node ids.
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
		updated := make([]any, 0, len(children))
		for _, c := range children {
			cs, _ := c.(string)
			if reps, ok := replacement[cs]; ok {
				for _, r := range reps {
					updated = append(updated, r)
				}
				continue
			}
			updated = append(updated, c)
		}
		data["children"] = updated
	}

	doc["nodes"] = newNodes
	doc["edges"] = newEdges
	out, err := json.Marshal(doc)
	if err != nil {
		return flow, false
	}
	return out, true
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

// baseNodeID builds the scanned-style node id (filePath#FuncName) for a
// replacement, preferring the legacy node's own filePath.
func baseNodeID(old map[string]any, name string) string {
	data, _ := old["data"].(map[string]any)
	if data != nil {
		if node, _ := data["node"].(map[string]any); node != nil {
			if fp, _ := node["filePath"].(string); fp != "" {
				return fp + "#" + name
			}
		}
	}
	if id, _ := old["id"].(string); id != "" {
		if i := strings.LastIndex(id, "#"); i > 0 {
			return id[:i] + "#" + name
		}
	}
	return "center/internal/nodelogic/executor.go#" + name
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

// cloneBossNode copies a legacy node and retargets its identity/position. The
// scanned snapshot in data.node is left for the browser to refresh from the
// latest scan; only id/name must be right for the engine's name dispatch.
func cloneBossNode(old map[string]any, id, name string, idx int) map[string]any {
	n := cloneJSON(old)
	n["id"] = id
	if pos, _ := n["position"].(map[string]any); pos != nil {
		x, _ := pos["x"].(float64)
		y, _ := pos["y"].(float64)
		n["position"] = map[string]any{"x": x, "y": y + float64(idx)*200}
	}
	data, _ := n["data"].(map[string]any)
	if data == nil {
		data = map[string]any{}
		n["data"] = data
	}
	node, _ := data["node"].(map[string]any)
	if node == nil {
		node = map[string]any{}
		data["node"] = node
	}
	node["id"] = id
	node["name"] = name
	return n
}

func edgeID(e map[string]any, suffix string) string {
	if id, _ := e["id"].(string); id != "" {
		return id + "-" + suffix
	}
	src, _ := e["source"].(string)
	tgt, _ := e["target"].(string)
	return src + "->" + tgt + "-" + suffix
}

// cloneJSON deep-copies a JSON-shaped map.
func cloneJSON(m map[string]any) map[string]any {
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
