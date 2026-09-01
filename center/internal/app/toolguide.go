// Tool-guide snapshot: the settings page compares the live ToolGuideText
// against the copy deployed at the last plugin install. A mismatch means the
// installed plugins still teach the OLD tool description — the UI then asks
// the user to reinstall. One global snapshot (per user's decision): it only
// records "what the deployed guide was last time", not per-agent history.
package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/statepath"
)

// toolGuideSnapshot is the on-disk record of the guide body at the last
// successful install that carried a toolGuide op.
type toolGuideSnapshot struct {
	// Hash is the sha256 (hex) of the deployed guide text.
	Hash string `json:"hash"`
	// InstalledAt is the unix timestamp of that install.
	InstalledAt int64 `json:"installedAt"`
}

func snapshotPath(home string) string {
	return statepath.Path(home, "tool-guide-snapshot.json")
}

// currentToolGuideText returns the live guide body: the user-configured text,
// falling back to the embedded default when unset.
func currentToolGuideText() (string, error) {
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	if cfg.ToolGuideText != "" {
		return cfg.ToolGuideText, nil
	}
	return config.EmbeddedToolGuideText(), nil
}

func hashToolGuide(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

// writeToolGuideSnapshot records the hash of the current guide text as "the
// deployed version". Called after a successful plugin install that included
// a toolGuide op.
func writeToolGuideSnapshot() error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	body, err := currentToolGuideText()
	if err != nil {
		return err
	}
	snap := toolGuideSnapshot{Hash: hashToolGuide(body), InstalledAt: time.Now().Unix()}
	data, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(snapshotPath(home), data, 0o644)
}

// toolGuideStaleness reports whether the live guide text differs from the
// last deployed snapshot. A missing snapshot (never installed with a
// toolGuide op) counts as fresh — there is nothing deployed to be stale.
func toolGuideStaleness() (stale bool, installedAt int64, err error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return false, 0, err
	}
	raw, err := os.ReadFile(snapshotPath(home))
	if err != nil {
		if os.IsNotExist(err) {
			return false, 0, nil
		}
		return false, 0, err
	}
	var snap toolGuideSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		// Corrupt snapshot: treat as fresh rather than nagging forever.
		return false, 0, nil
	}
	body, err := currentToolGuideText()
	if err != nil {
		return false, snap.InstalledAt, err
	}
	return hashToolGuide(body) != snap.Hash, snap.InstalledAt, nil
}
