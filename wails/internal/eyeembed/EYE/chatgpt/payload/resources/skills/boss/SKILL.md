---
name: boss
description: OpenBoss quiet threshold control. Use when the user types "/boss <minutes>" or "boss <minutes>" (e.g. "/boss 30"), or asks to set/stop the OpenBoss quiet window, or says "boss_stop". Set the quiet threshold for the current ChatGPT session in minutes ([1, 1440]) or stop this session.
---

# OpenBoss quiet threshold control

The OpenBoss watchdog watches active agent sessions and flags ones that have gone
quiet longer than their threshold. This skill controls the threshold for the
current ChatGPT session.

## When to use

- The user types `/boss <N>` or `boss <N>` (e.g. `/boss 30`) — set the quiet
  threshold to N minutes.
- The user asks to set or adjust the OpenBoss quiet window / threshold.
- The user types `boss_stop` (alone on a line) or asks to stop / stop
  monitoring this session.

## How to do it

Both actions are performed by calling the `boss` and `boss_stop` MCP tools
exposed by the openboss-eye server:

1. `/boss <N>` or a request to set the threshold → call **`boss`** with
   `minutes = N`. N must be an integer in `[1, 1440]`.
2. `boss_stop` or "stop the session" → call **`boss_stop`** with no
   arguments.

## Notes

- If the tool is unavailable, reply that the openboss-eye MCP server is not
  connected (check ChatGPT Settings → MCP servers → openboss-eye) and offer to
  retry after it starts.
- Keep tool arguments exactly as parsed from the user's input; do not round
  or coerce N outside `[1, 1440]` — return an error message instead.
- `boss_stop` must be sent as a single standalone line when typed by hand;
  the boss_stop tool achieves the same result.