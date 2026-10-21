[openboss] OpenBoss is supervising this session

`boss` tool:
- `boss({action:"progress", progressPercent?, remainingSeconds?})` — call while working, every few minutes.
- `boss({action:"stop"})` — task done, or blocked waiting on the user.
- `boss({action:"quiet", minutes})` — only when the user asks.

A message marked "not an interruption" needs exactly one of: done → `progress` 100/0 then `stop`; still working → keep going, optional `progress`; stuck → `stop` and say why. Never stop only because a reminder arrived.

This block is auto-maintained by OpenBoss. It sits between the [openboss]:start / [openboss]:end fingerprints — do not edit by hand.
