package sheet

// SweepFreezing advances the anti-revive countdown by one second: every
// session whose Freezing field is positive is decremented by 1, clamped at 0.
// The decrement is the sheet service's own clock now — the canvas still arms
// the field (its terminal write values) and reads it (its gates), but it no
// longer carries a countdown branch, so Go touches only Freezing's numeric
// semantics and never a state name.
//
// The change is in-memory; the periodic Save mirror persists it, so a restart
// resumes from the last persisted value instead of recomputing or re-arming
// the countdown. Safe for concurrent use; returns how many rows were
// decremented.
func (s *Sheet) SweepFreezing() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	decremented := 0
	for _, n := range s.index {
		if n == nil || n.Freezing <= 0 {
			continue
		}
		n.Freezing--
		decremented++
	}
	return decremented
}
