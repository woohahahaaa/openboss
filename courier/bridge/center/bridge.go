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

// Plan mirrors installer.Plan (the resolved install plan).
type Plan = installer.Plan

// OpExec mirrors installer.OpExec.
type OpExec = installer.OpExec

// BuildPlan resolves an agent's install plan (steps + source/dest paths)
// against the current machine, same as the Center's installer does.
func BuildPlan(in DetectInput, agent string) (*Plan, error) {
	return installer.BuildPlan(in, agent)
}

// CheckOpsApplied reports per-op whether the installed state is in place,
// powering the install wizard's 已安装/未完成 status column.
func CheckOpsApplied(ops []OpExec) []bool {
	return installer.CheckOpsApplied(ops)
}

// ApplyManifest executes an install plan on this machine.
func ApplyManifest(plan *Plan) error {
	return installer.ApplyManifest(plan)
}

// CheckInstalled reports whether an agent already has any install artifact.
func CheckInstalled(in DetectInput, agent string) (bool, string) {
	inst, err := installer.CheckInstalled(in, agent)
	if err != nil {
		return false, ""
	}
	return inst.Found, inst.Version
}