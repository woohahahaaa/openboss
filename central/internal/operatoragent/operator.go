// Package operatoragent owns the per-agent process operations for OpenBoss
// Central: restarting and terminating an agent software process. Each agent
// gets one Operator implementation that declares the capabilities it supports;
// capabilities are the single source of truth for the UI's button visibility.
//
// Install/uninstall are manifest-driven and common to every agent — they stay
// in the installer package and the app layer, not here.
package operatoragent

import (
	"context"
	"errors"
	"io"
	"log"

	"github.com/woohahahaaa/wogo/central/internal/installer"
)

// Capability is one process operation an agent operator can perform.
type Capability string

const (
	// CapRestart restarts the agent software itself.
	CapRestart Capability = "restart"
	// CapTerminate terminates the agent software itself without respawning it.
	CapTerminate Capability = "terminate"
)

// ErrUnsupported is returned by Restart/Terminate when the agent's operator
// does not declare the matching capability. Callers should check
// Capabilities() instead of relying on this, but it backs any fallback path.
var ErrUnsupported = errors.New("operatoragent: capability not supported by this agent")

// Operator performs per-agent process operations.
type Operator interface {
	// Agent returns the agent name this operator serves ("opencode", ...).
	Agent() string
	// Capabilities lists the operations this agent's operator supports.
	// An empty slice hides the restart/terminate buttons in the UI.
	Capabilities() []Capability
	// Restart restarts the agent software itself. It is best-effort and
	// idempotent: not running is a valid no-op.
	Restart(ctx context.Context) error
	// Terminate terminates the agent software itself (no respawn).
	// Not running is a valid no-op.
	Terminate(ctx context.Context) error
}

// base holds the shared fields every operator needs: a process Runner for
// lifecycle operations and a logger for best-effort restart/terminate output.
type base struct {
	runner installer.Runner
	logger *log.Logger
}

// newBase builds the shared operator fields from a runner and optional logger.
func newBase(runner installer.Runner, logger *log.Logger) base {
	if runner.FindPIDs == nil {
		runner = installer.DefaultRunner()
	}
	if logger == nil {
		logger = log.New(io.Discard, "", 0)
	}
	return base{runner: runner, logger: logger}
}
