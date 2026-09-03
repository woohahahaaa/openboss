# EYE Integration Files

The working sources are deliberately kept in the application package, not duplicated in full here:

| Source | GUI bridge responsibility |
| --- | --- |
| `EYE/workbuddy/src/workbuddy.ts` | `promptAsync()` reads `~/.workbuddy/openboss-eye-bridge.json`, calls the bridge first; direct ACP is only used when no bridge endpoint exists. |
| `EYE/workbuddy/src/workbuddy.test.ts` | Regression tests: bridge call preempts ACP; a present-but-failed bridge throws instead of silently falling back. |
| `EYE/workbuddy/src/manifest/manifest-source.ts` | Installs the extension into `~/.workbuddy/extensions-dev/openboss-eye-bridge`. |
| `EYE/workbuddy/scripts/stage-payload.ts` | Includes `extension/` in the WorkBuddy plugin install payload. |
| `EYE/workbuddy/src/version.ts` | EYE version `0.1.13`. |

The exact bridge source used by the installed package is archived in `../bridge/`.

The 0.1.13 critical-code snapshot is in `0.1.13-key-code.md`.
