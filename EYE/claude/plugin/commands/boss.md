---
description: Set or stop the OpenBoss quiet window for this session
argument-hint: [minutes|stop]
---

The user ran this command with arguments: $ARGUMENTS

Call the `boss` MCP tool from the `openboss-eye` server now:

- If the arguments are a number N (1..1440), call `boss` with
  `action = "quiet"`, `minutes = N`.
- If the arguments say `stop`, call `boss` with `action = "stop"`.
- If the arguments are empty or unparseable, explain the expected usage
  (`/boss <minutes>` or `/boss stop`) without calling the tool.

Reply with one short confirmation line after the tool returns.
