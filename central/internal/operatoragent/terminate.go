package operatoragent

import (
	"context"
	"fmt"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/installer"
)

// terminateGrace is how long Terminate waits between SIGTERM and SIGKILL,
// mirroring installer's restart grace.
const terminateGrace = 3 * time.Second

// terminateByName terminates every live process whose comm name matches name:
// SIGTERM, wait for the grace period, then SIGKILL survivors. It never
// respawns. Not running is a valid no-op.
func terminateByName(ctx context.Context, r installer.Runner, name string) error {
	_ = ctx // reserved for future cancellation hooks

	pids, err := r.FindPIDs(name)
	if err != nil {
		return fmt.Errorf("operatoragent: detect %s: %w", name, err)
	}
	if len(pids) == 0 {
		return nil
	}
	for _, pid := range pids {
		if err := r.Terminate(pid); err != nil {
			return fmt.Errorf("operatoragent: SIGTERM %s pid %d: %w", name, pid, err)
		}
	}
	for _, pid := range pids {
		alive, err := r.WaitTerminated(pid, terminateGrace)
		if err != nil {
			return fmt.Errorf("operatoragent: wait %s pid %d: %w", name, pid, err)
		}
		if alive {
			if err := r.Kill(pid); err != nil {
				return fmt.Errorf("operatoragent: SIGKILL %s pid %d: %w", name, pid, err)
			}
		}
	}
	return nil
}
