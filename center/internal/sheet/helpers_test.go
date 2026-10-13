package sheet

// Test fixtures that replaced the deleted Go activity writer family
// (UpsertActive*/EnsureFor*): production activity writes belong to the canvas
// node flow, so tests build their own rows here. seedActive wires the
// node/ancestor chain through the live EnsureNodeForHost and stamps the
// activity clock (the state-neutral observer never moves it).

// seedActive ensures id (and its ancestors) exist as sheet nodes and stamps
// the activity clock on the whole chain.
func seedActive(s *Sheet, id string, ancestors []string, now int64) *Node {
	return seedActiveForHost(s, "", "", id, ancestors, now)
}

// seedActiveFor is seedActive with the reporting agent recorded.
func seedActiveFor(s *Sheet, agent, id string, ancestors []string, now int64) *Node {
	return seedActiveForHost(s, agent, "", id, ancestors, now)
}

// seedActiveForHost is seedActiveFor with the reporting host recorded.
func seedActiveForHost(s *Sheet, agent, hostID, id string, ancestors []string, now int64) *Node {
	n := s.EnsureNodeForHost(agent, hostID, id, ancestors)
	if n == nil {
		return nil
	}
	s.SetLastActivityAt(id, now)
	for _, a := range ancestors {
		if a == "" || a == id {
			break
		}
		s.SetLastActivityAt(a, now)
	}
	return n
}

// stopFreezeSec mirrors the anti-revive countdown the canvas's stop/pause write
// values arm ("Freezing":"5" in 停止写入值 / 兜底停止写入值 / sick 写入值 /
// remind_failed 写入值). It is a canvas literal — Go writes no lifecycle field
// — so it lives with the fixtures that stamp a canvas-written row.
const stopFreezeSec = 5

// stopNode stamps the canvas 停止写入值 contract on a seeded row: state
// "stopped" + terminal class + the EndAt anchor + the freezing countdown. The
// Go-side stop writer (StopOrSubsession / applyStopLocked) was deleted — the
// canvas's stop branch owns that write — so fixtures that need a stopped row
// stamp the same fields here.
func stopNode(s *Sheet, id string, now int64) {
	writeState(s, id, "stopped", StateClassTerminal, now, stopFreezeSec)
}

// writeState stamps a lifecycle state directly onto a seeded row. Go declares
// no state name at all (the production constants are deleted — the canvas owns
// the vocabulary), so fixtures that need such a row use the literal they want
// and stamp the same fields the matching canvas 写入值 writes. class="" clears
// the class.
func writeState(s *Sheet, id, state, class string, endAt int64, freezing int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.State = state
		n.StateClass = class
		n.EndAt = endAt
		n.Freezing = freezing
	}
}
