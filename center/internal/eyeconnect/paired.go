package eyeconnect

// TypePaired method — used by host software whose eyes observe sessions over a
// live WebSocket: opencode / openclaw plugins (in-process) and workbuddy
// (run-stream activity translated into session.active frames).
//
// How it connects and routes:
//   - the eye registers over WS and reports activity frames for its sessions;
//   - Center pairs each session to the first eye that observes it and refreshes
//     the pair while the same eye keeps observing (60s keep-alive window);
//   - delivery goes through that recorded pair, migrating to a live eye of the
//     same group when the pair's connection drops or selection moves — this is
//     what stops a multi-workspace process from injecting one message N times.
//
// The paired routing itself lives in center/internal/wsserver (it owns the
// arbitration state: observations, keep-alive, group takeover). This file only
// classifies the method so the server can dispatch on it; treat it as the
// preserved reference of the working behaviour.