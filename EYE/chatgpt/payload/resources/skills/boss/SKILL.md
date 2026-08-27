---
name: boss
description: OpenBoss quiet threshold control. Use when the user types "/boss <minutes>" or "boss <minutes>" (e.g. "/boss 30"), or asks to set/pause the OpenBoss quiet window, or says "boss_pause". Set the quiet threshold for the current ChatGPT session in minutes ([1, 1440]) or pause this session.
---

# OpenBoss quiet threshold control

The OpenBoss watchdog watches active agent sessions and flags ones that have gone
quiet longer than their threshold. This skill controls the threshold for the
current ChatGPT session.

## When to use

- The user types `/boss <N>` or `boss <N>` (e.g. `/boss 30`) — set the quiet
  threshold to N minutes.
- The user asks to set or adjust the OpenBoss quiet window / threshold.
- The user types `boss_pause` (alone on a line) or asks to pause / stop
  monitoring this session.

## How to do it

Both actions are performed by calling the `boss` and `boss_pause` MCP tools
exposed by the boss-bridge server:

1. `/boss <N>` or a request to set the threshold → call **`boss`** with
   `minutes = N`. N must be an integer in `[1, 1440]`.
2. `boss_pause` or "pause the session" → call **`boss_pause`** with no
   arguments.

## Notes

- If the tool is unavailable, reply that the boss-bridge MCP server is not
  connected (check ChatGPT Settings → MCP servers → boss-bridge) and offer to
  retry after it starts.
- Keep tool arguments exactly as parsed from the user's input; do not round
  or coerce N outside `[1, 1440]` — return an error message instead.
- `boss_pause` must be sent as a single standalone line when typed by hand;
  the boss_pause tool achieves the same result.