---
name: wogo
description: WOGO quiet threshold control. Use when the user types "/wogo <minutes>" or "wogo <minutes>" (e.g. "/wogo 30"), or asks to set/pause the WOGO quiet window, or says "wogo_pause". Set the quiet threshold for the current session in minutes ([1, 1440]) or pause this session.
---

# WOGO quiet threshold control

The WOGO watchdog watches active agent sessions and flags ones that have gone
quiet longer than their threshold. This skill controls the threshold for the
current ChatGPT session.

## When to use

- The user types `/wogo <N>` or `wogo <N>` (e.g. `/wogo 30`) — set the quiet
  threshold to N minutes.
- The user asks to set or adjust the WOGO quiet window / threshold.
- The user types `wogo_pause` (alone on a line) or asks to pause / stop
  monitoring this session.

## How to do it

Both actions are performed by calling the `wogo` and `wogo_pause` MCP tools
exposed by the wogo-bridge server:

1. `/wogo <N>` or a request to set the threshold → call **`wogo`** with
   `minutes = N`. N must be an integer in `[1, 1440]`.
2. `wogo_pause` or "pause the session" → call **`wogo_pause`** with no
   arguments.

## Notes

- If the tool is unavailable, reply that the wogo-bridge MCP server is not
  running (check ChatGPT Settings → MCP servers → wogo) and offer to retry
  after it starts.
- Keep tool arguments exactly as parsed from the user's input; do not round
  or coerce N outside `[1, 1440]` — return an error message instead.