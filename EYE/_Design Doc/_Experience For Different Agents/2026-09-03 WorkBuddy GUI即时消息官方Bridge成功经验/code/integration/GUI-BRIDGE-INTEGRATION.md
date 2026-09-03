# EYE Integration Files

The working sources are deliberately kept in the application package, not duplicated in full here:

| Source | GUI bridge responsibility |
| --- | --- |
| `EYE/workbuddy/src/workbuddy.ts` | `promptAsync()` reads `~/.workbuddy/openboss-eye-bridge.json`, calls the bridge first, falls back to precise ACP with target cwd. |
| `EYE/workbuddy/src/workbuddy.test.ts` | Regression test: bridge call preempts ACP and sends `{sessionId,text}`. |
| `EYE/workbuddy/src/manifest/manifest-source.ts` | Installs the extension into `~/.workbuddy/extensions-dev/openboss-eye-bridge`. |
| `EYE/workbuddy/scripts/stage-payload.ts` | Includes `extension/` in the WorkBuddy plugin install payload. |
| `EYE/workbuddy/src/version.ts` | EYE version `0.1.12`. |

The exact bridge source used by the installed package is archived in `../bridge/`.
