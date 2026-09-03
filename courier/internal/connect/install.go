// Install helpers for the Courier remote-machine flow: build the per-agent
// catalog/status/install logic using the center module's installer, exactly
// like the full Center build does, but served from the Courier shell (no
// running Center needed).
package connect

import (
	"fmt"

	cbridge "github.com/woohahahaaa/wogo/center/courier"
)

// CatalogEntry is the /courier/catalog item (mirrors /api/agent/catalog).
type CatalogEntry struct {
	Agent   string `json:"agent"`
	Version string `json:"version,omitempty"`
}

// StatusStep is one install step with its current applied state
// (mirrors /api/agent/status steps).
type StatusStep struct {
	Op    string `json:"op"`
	Path  string `json:"path,omitempty"`
	Key   string `json:"key,omitempty"`
	Done  bool   `json:"done"`
	Value any    `json:"value,omitempty"`
}

// AgentStatus mirrors the Center's AgentInstallStatus payload.
type AgentStatus struct {
	Installed    bool         `json:"installed"`
	Version      string       `json:"version"`
	InstallPath  string       `json:"installPath"`
	Capabilities []string     `json:"capabilities"`
	Steps        []StatusStep `json:"steps"`
}

// Catalog lists every EYE agent bundled into Courier with its version.
func Catalog() ([]CatalogEntry, error) {
	agents, err := ListAgentsWithVersions()
	if err != nil {
		return nil, err
	}
	out := make([]CatalogEntry, 0, len(agents))
	for _, a := range agents {
		out = append(out, CatalogEntry{Agent: a.Name, Version: a.Version})
	}
	return out, nil
}

// Status resolves an agent's install plan and evaluates each step's current
// state (powering the 已安装/未完成 column), plus the installed bool.
func Status(agent string) (*AgentStatus, error) {
	in, err := installInput()
	if err != nil {
		return nil, err
	}
	found, version := cbridge.CheckInstalled(in, agent)
	st := &AgentStatus{Installed: found, Version: version, Capabilities: []string{}}
	plan, err := cbridge.BuildPlan(in, agent)
	if err != nil {
		return nil, fmt.Errorf("build plan: %w", err)
	}
	done := cbridge.CheckOpsApplied(plan.Ops)
	for i, op := range plan.Ops {
		step := StatusStep{Op: op.Op, Done: i < len(done) && done[i]}
		switch op.Op {
		case "copy", "copyDir", "toolGuide":
			step.Path = op.DstAbs
		case "jsonSet":
			step.Path = op.PathAbs
			step.Key = op.Key
			step.Value = op.Value
		case "modify", "append", "blockReplace", "blockRemove", "fetchAgentMd":
			step.Path = op.PathAbs
		case "remove", "jsonSetDelete", "appendRemove":
			step.Path = op.PathAbs
			step.Key = op.Key
		}
		if step.Path == "" && op.SrcAbs != "" {
			step.Path = op.SrcAbs
		}
		st.Steps = append(st.Steps, step)
	}
	return st, nil
}

// Install applies the agent's manifest install plan locally. Success means
// every op was applied; the returned steps (re-checked after install) show
// the fresh state.
func Install(agent string) (*AgentStatus, error) {
	in, err := installInput()
	if err != nil {
		return nil, err
	}
	plan, err := cbridge.BuildPlan(in, agent)
	if err != nil {
		return nil, fmt.Errorf("build plan: %w", err)
	}
	if err := cbridge.ApplyManifest(plan); err != nil {
		return nil, fmt.Errorf("install: %w", err)
	}
	return Status(agent)
}