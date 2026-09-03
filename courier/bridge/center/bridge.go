// Package courier is the public re-export surface that lets the OpenBoss
// Courier module reuse the center module's pure installer logic — eye-root
// discovery, supported-agent listing and manifest loading — without
// violating Go's internal-package rule. It lives in its own nested module
// whose import path sits under github.com/woohahahaaa/wogo/center, so
// center/ itself stays untouched.
package courier

import (
	"github.com/woohahahaaa/wogo/center/internal/installer"
)

// DetectInput mirrors installer.DetectInput.
type DetectInput = installer.DetectInput

// Manifest mirrors installer.Manifest (carries Agent and Version).
type Manifest = installer.Manifest

// SupportedAgents returns the sorted names of agents shipping a manifest
// in the resolved EYE root.
func SupportedAgents(in DetectInput) ([]string, error) {
	return installer.SupportedAgents(in)
}

// AgentDir resolves a supported agent's directory inside the EYE root.
func AgentDir(in DetectInput, agent string) (string, error) {
	return installer.AgentDir(in, agent)
}

// LoadManifest reads and validates an agent's manifest.json.
func LoadManifest(dir string) (*Manifest, error) {
	return installer.LoadManifest(dir)
}