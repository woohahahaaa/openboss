package config

import (
	"strings"
	"testing"
)

// TestPromptsAreSelfContained guards the wording rule behind these templates:
// an agent must be able to act from the text itself. Pointing it at the boss
// tool description ("re-read the description") does not work — models do not
// re-read tool descriptions mid-session, and some hosts truncate them — so the
// call shape has to be in the prompt.
func TestPromptsAreSelfContained(t *testing.T) {
	bodies := map[string]string{
		"agentmd":   EmbeddedAgentMdText(),
		"reminder":  EmbeddedReminderText(),
		"progress":  EmbeddedProgressReportText(),
		"merged":    EmbeddedMergedReminderText(),
		"toolguide": EmbeddedToolGuideText(),
	}
	for name, body := range bodies {
		lower := strings.ToLower(body)
		for _, banned := range []string{"tool description", "re-read", "reread"} {
			if strings.Contains(lower, banned) {
				t.Errorf("%s must not point at the tool description (found %q)", name, banned)
			}
		}
	}

	for _, name := range []string{"agentmd", "reminder", "progress", "merged"} {
		if !strings.Contains(bodies[name], `boss({action:"stop"})`) {
			t.Errorf("%s must spell out the stop call", name)
		}
	}
}
