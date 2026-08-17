package app

import (
	"sync"
	"time"
)

// Event log limits for the "session test" feature.
const (
	// eventLogCap is the max entries kept per session; the oldest are evicted
	// beyond this so a chatty session cannot grow the buffer unboundedly.
	eventLogCap = 200
	// eventLogMaxSessions is the map size at which an idle-prune sweep runs.
	eventLogMaxSessions = 512
	// eventLogIdleSecs is the per-session idle window (1 hour): sessions not
	// touched by any event within this window are pruned on the next sweep.
	eventLogIdleSecs = 3600
	// eventLogGlobalKey buckets bridge errors that carry no session context.
	eventLogGlobalKey = "__global__"
)

// EventEntry is one classified event in a session's log.
type EventEntry struct {
	ID   int64  `json:"id"`
	TS   int64  `json:"ts"`
	Kind string `json:"kind"`
	Text string `json:"text"`
}

// sessionLog is the ring buffer for one session plus its last-touch stamp.
type sessionLog struct {
	buf      []EventEntry
	lastSeen int64 // unix seconds of the most recent event
}

// EventLog is an in-memory, per-session ring buffer of classified events for
// the session-test feature. It is keyed by sessionID and is INDEPENDENT of the
// activity sheet: events keep accumulating even if a session was removed from
// the sheet, as long as the bridge still reports them. A plain map + mutex is
// sufficient — the workload is a handful of event frames per session.
type EventLog struct {
	mu       sync.Mutex
	nextID   int64 // monotonic global counter across all sessions
	sessions map[string]*sessionLog
}

// NewEventLog constructs an empty event log.
func NewEventLog() *EventLog {
	return &EventLog{sessions: make(map[string]*sessionLog)}
}

// Add appends a classified event for a session, evicting the oldest entry
// beyond the per-session cap and lazily pruning sessions idle for over an hour.
func (l *EventLog) Add(sessionID, kind, text string) {
	if sessionID == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.maybePruneLocked()
	now := time.Now().Unix()
	l.nextID++
	s := l.sessions[sessionID]
	if s == nil {
		s = &sessionLog{}
		l.sessions[sessionID] = s
	}
	s.lastSeen = now
	s.buf = append(s.buf, EventEntry{ID: l.nextID, TS: now, Kind: kind, Text: text})
	if len(s.buf) > eventLogCap {
		s.buf = append([]EventEntry(nil), s.buf[len(s.buf)-eventLogCap:]...)
	}
}

// Entries returns the log for a session, newest last. The returned slice is
// never nil so the JSON shape stays `entries: []` when the log is empty.
func (l *EventLog) Entries(sessionID string) []EventEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.sessions[sessionID]
	if s == nil || len(s.buf) == 0 {
		return []EventEntry{}
	}
	out := make([]EventEntry, len(s.buf))
	copy(out, s.buf)
	return out
}

// Clear removes the entries for one session without resetting the global event
// ID sequence.
func (l *EventLog) Clear(sessionID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.sessions, sessionID)
}

// maybePruneLocked drops sessions whose last event is older than the idle
// window, but only once the map has grown large enough to make a sweep worth
// it. Caller must hold l.mu.
func (l *EventLog) maybePruneLocked() {
	if len(l.sessions) < eventLogMaxSessions {
		return
	}
	cutoff := time.Now().Unix() - eventLogIdleSecs
	for id, s := range l.sessions {
		if s.lastSeen < cutoff {
			delete(l.sessions, id)
		}
	}
}
