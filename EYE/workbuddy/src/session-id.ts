// WorkBuddy's placeholder run id.
//
// Newer WorkBuddy spawns pooled `codebuddy --prewarm` hosts (and some hosts
// whose command line carries no --session-id) without a session id, and its
// CLI leaves a stray empty transcript named `workbuddy-session.jsonl` on disk.
// The id is NEVER a real run:
//   - host tools fall back to it when the command line gives nothing, so it
//     must not be used as the session of an outgoing tool frame (Center would
//     create a phantom session row), and
//   - the disk scan must not surface the stray transcript as a session.
// Both sides import this constant so the sentinel can never drift.
export const PLACEHOLDER_SESSION_ID = "workbuddy-session";
