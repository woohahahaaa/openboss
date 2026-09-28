// Dev-build plugin management.
//
// An agent whose eye plugin version carries a ".dev" suffix is a dev build:
// unstable, possibly half-finished. Unless the user explicitly enables it in
// 系统设置 → Dev 版本插件管理, Center hides such an agent from the UI and
// exempts it from the quiet-watch machinery (reminder enqueue, quiet
// deadlines, progress reminders). Existence polling keeps running — the
// session sheet still updates, only the silent-watch pieces are gated.
//
// The per-agent switch lives in the uiprefs store under the "devmode" view
// (persisted to ~/.openboss/uiprefs.json), so a browser toggle written via
// the existing /api/ui/prefs/ endpoint is read live by the server-side gate
// — no restart needed. A missing switch means off (default), so dev builds
// start hidden and unmonitored.
package app

import (
	"encoding/json"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/uiprefs"
)

// devmodeView is the uiprefs view holding per-agent dev-build switches.
// Values are "1"/"0" strings written by the settings UI (fetchUiPrefs /
// putUiPrefs), stored as raw JSON in the store.
const devmodeView = "devmode"

// isDevVersion reports whether a plugin version marks a dev build: the
// version ends with the ".dev" suffix.
func isDevVersion(version string) bool {
	return strings.HasSuffix(strings.TrimSpace(version), ".dev")
}

// devSwitchOn reads the user's switch for one agent from the devmode view.
// The switch only exists for agents whose plugin is a dev build; a missing
// key means off (default).
func devSwitchOn(prefs *uiprefs.Store, agent string) bool {
	if prefs == nil {
		return false
	}
	raw, ok := prefs.View(devmodeView)[agent]
	if !ok {
		return false
	}
	var b bool
	if err := json.Unmarshal(raw, &b); err == nil {
		return b
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s == "1" || strings.EqualFold(s, "true")
	}
	return false
}

// devEnabledFor reports whether the agent may appear in the UI and be
// quiet-monitored: non-dev builds always are; dev builds only when the user
// flipped the switch on in the settings page.
func devEnabledFor(prefs *uiprefs.Store, versions map[string]string, agent string) bool {
	if !isDevVersion(versions[agent]) {
		return true
	}
	return devSwitchOn(prefs, agent)
}
