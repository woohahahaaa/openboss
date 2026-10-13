package eyeconnect

// TypePaired method — used by host software whose eyes observe sessions over a
// live WebSocket: opencode plugins (in-process) and workbuddy (run-stream
// activity translated into session.active frames).
//
// How it connects and routes:
//   - the eye registers over WS and reports activity frames for its sessions;
//   - Center binds each session to the eye that reported it last and moves the
//     binding whenever another eye reports the session (60s keep-alive window);
//   - delivery goes through that binding, migrating to a live eye of the
//     same group when the bound eye's connection drops or selection moves — this is
//     what stops a multi-workspace process from injecting one message N times.
//
// The paired routing itself lives in center/internal/wsserver (it owns the
// arbitration state: observations, keep-alive, group takeover). This file only
// classifies the method so the server can dispatch on it; treat it as the
// preserved reference of the working behaviour.