package operatoragent

import (
	"context"
	"log"

	"github.com/woohahahaaa/wogo/center/internal/installer"
)

// opencodeOperator restarts/terminates the opencode process. Restart reuses
// the installer's battle-tested procedure (SIGTERM → SIGKILL → respawn from
// PATH); Terminate stops every opencode PID without respawning.
type opencodeOperator struct {
	base
}

func (o *opencodeOperator) Agent() string { return "opencode" }

func (o *opencodeOperator) Capabilities() []Capability {
	return []Capability{CapRestart, CapTerminate}
}

func (o *opencodeOperator) Restart(ctx context.Context) error {
	return installer.RestartOpenCode(o.runner, o.logger)
}

func (o *opencodeOperator) Terminate(ctx context.Context) error {
	return terminateByName(ctx, o.runner, "opencode")
}

// openclawOperator restarts the openclaw gateway through its supervisor.
// Terminate is intentionally unsupported: the gateway is respawned by launchd
// / the user's launcher, so terminating it without a restart path would leave
// a dead gateway behind.
type openclawOperator struct {
	base
}

func (o *openclawOperator) Agent() string { return "openclaw" }

func (o *openclawOperator) Capabilities() []Capability {
	return []Capability{CapRestart}
}

func (o *openclawOperator) Restart(ctx context.Context) error {
	return installer.RestartOpenClaw(o.runner, o.logger)
}

func (o *openclawOperator) Terminate(ctx context.Context) error {
	return ErrUnsupported
}

// unsupportedOperator is the placeholder for agents whose process topology
// makes restart/terminate unsafe (workbuddy, chatgpt spawn one process per
// session). It declares no capabilities, so the UI hides both buttons.
type unsupportedOperator struct {
	base
	agent string
}

func (o *unsupportedOperator) Agent() string { return o.agent }

func (o *unsupportedOperator) Capabilities() []Capability { return nil }

func (o *unsupportedOperator) Restart(ctx context.Context) error { return ErrUnsupported }

func (o *unsupportedOperator) Terminate(ctx context.Context) error { return ErrUnsupported }

// New returns the operator for name, or nil when no operator is registered.
func New(name string, runner installer.Runner, logger *log.Logger) Operator {
	b := newBase(runner, logger)
	switch name {
	case "opencode":
		return &opencodeOperator{base: b}
	case "openclaw":
		return &openclawOperator{base: b}
	case "workbuddy":
		return &unsupportedOperator{base: b, agent: "workbuddy"}
	case "chatgpt":
		return &unsupportedOperator{base: b, agent: "chatgpt"}
	case "claude":
		return &unsupportedOperator{base: b, agent: "claude"}
	}
	return nil
}
