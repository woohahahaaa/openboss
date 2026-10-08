package topologystore

import _ "embed"

// builtinDefaultFlow is the factory canvas shipped in the binary.
//
// Why it must exist: Session Sheet rows are created only by the canvas node
// chain（「无记录则新建」）—— an install with an empty store therefore shows an
// empty sheet until some browser opens the topology page and seeds the default
// canvas. The engine instead falls back to this embedded canvas from the very
// first activity, so a fresh install works out of the box (and keeps working
// when the dashboard is closed).
//
// Regeneration: the file is a snapshot of the current default canvas, the same
// data the web layout defaults build. Regenerate it together with
// web/src/components/node/layout.ts via the exporter script (it fetches the
// live canvas from a running Center), e.g.:
//
//	python3 web/scripts/gen-default-graph.py --write
//	# then refresh this file from the running canvas:
//	python3 - <<'PY'
//	import json, urllib.request
//	flow = json.loads(urllib.request.urlopen("http://127.0.0.1:18799/api/ui/topology/flow", timeout=10).read())
//	json.dump(flow, open("center/internal/topologystore/default-flow.json", "w"), ensure_ascii=False, indent=2)
//	PY
//
//go:embed default-flow.json
var builtinDefaultFlow []byte

// BuiltinDefaultFlow returns the factory canvas document (never empty).
func BuiltinDefaultFlow() []byte {
	return builtinDefaultFlow
}

// EffectiveFlow returns the canvas the node engine should run:
//   - the saved live canvas when one exists (what the user sees/edits);
//   - otherwise the user's「设为默认拓扑」snapshot;
//   - otherwise the factory canvas embedded in the binary.
//
// Only the first is persisted state; the last two are fallbacks that keep the
// engine (and therefore sheet-row creation) alive before any canvas was saved.
func (s *Store) EffectiveFlow() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.flow != "" {
		return []byte(s.flow)
	}
	if s.defaultFlow != "" {
		return []byte(s.defaultFlow)
	}
	return builtinDefaultFlow
}
