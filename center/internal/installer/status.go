package installer

import (
	"encoding/json"
	"os"
	"strings"
)

// CheckOpsApplied evaluates each expanded install op against the filesystem
// and reports whether the step is already in place. It powers the install
// wizard's per-step status column (已安装 / 未完成). Per-op semantics:
//
//	copy / copyDir → destination exists
//	remove         → target is gone (a missing target counts as done)
//	modify         → target contains the replacement `to`
//	jsonSet        → target JSON holds the dotted key
//	append         → target contains the marker
//	blockReplace   → target contains the start marker
//	fetchAgentMd   → target contains the start marker
//	blockRemove    → target is missing or no longer contains the markers
func CheckOpsApplied(ops []OpExec) []bool {
	out := make([]bool, len(ops))
	for i, op := range ops {
		out[i] = checkOpApplied(op)
	}
	return out
}

func checkOpApplied(op OpExec) bool {
	switch op.Op {
	case "copy", "copyDir", "toolGuide":
		_, err := os.Stat(op.DstAbs)
		return err == nil
	case "remove":
		_, err := os.Stat(op.PathAbs)
		return err != nil
	case "modify":
		data, err := os.ReadFile(op.PathAbs)
		if err != nil {
			return false
		}
		return strings.Contains(string(data), op.To)
	case "jsonSet":
		data, err := os.ReadFile(op.PathAbs)
		if err != nil {
			return false
		}
		return jsonKeyExists(data, op.Key)
	case "append":
		data, err := os.ReadFile(op.PathAbs)
		if err != nil {
			return false
		}
		return strings.Contains(string(data), op.Marker)
	case "blockReplace", "fetchAgentMd":
		data, err := os.ReadFile(op.PathAbs)
		if err != nil {
			return false
		}
		return strings.Contains(string(data), op.StartMarker)
	case "blockRemove":
		_, err := os.Stat(op.PathAbs)
		if err != nil {
			return true
		}
		data, readErr := os.ReadFile(op.PathAbs)
		if readErr != nil {
			return false
		}
		return !strings.Contains(string(data), op.StartMarker) && !strings.Contains(string(data), op.EndMarker)
	default:
		return false
	}
}

// jsonKeyExists reports whether the dotted key path exists in a JSON document.
func jsonKeyExists(data []byte, key string) bool {
	if strings.TrimSpace(string(data)) == "" || key == "" {
		return false
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		return false
	}
	segments := strings.Split(key, ".")
	cur := doc
	for i, seg := range segments {
		if seg == "" {
			return false
		}
		if i == len(segments)-1 {
			_, ok := cur[seg]
			return ok
		}
		next, ok := cur[seg].(map[string]any)
		if !ok {
			return false
		}
		cur = next
	}
	return false
}
