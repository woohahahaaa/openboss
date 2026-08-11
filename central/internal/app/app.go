// Package app wires together the WOGO Central binary: config loading,
// dynamic port discovery, the WebSocket server, the session activity sheet,
// the polling engine, the reminder queue, and the TUI front-end.
package app

import (
	"errors"
	"flag"
	"fmt"
)

// Run is the top-level entry point. It is intentionally small so individual
// subsystems can be exercised from tests; the wiring is built incrementally
// in later milestones.
func Run(args []string) error {
	fs := flag.NewFlagSet("wogo", flag.ContinueOnError)
	devMode := fs.Bool("dev", false, "enable development logging")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	_ = devMode

	// Milestones 2+ will replace this stub with real wiring:
	//   1. load config (config.Load)
	//   2. start wsserver on dynamically chosen port (port.Allocate)
	//   3. start poller that talks to the bridge via wsserver
	//   4. start reminder queue
	//   5. start tui front-end
	return fmt.Errorf("wogo: not yet implemented")
}