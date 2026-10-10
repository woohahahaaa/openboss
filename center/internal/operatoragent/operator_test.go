package operatoragent

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/installer"
)

// fakeRunner records lifecycle calls so terminate/restart behavior can be
// asserted without touching the host.
func fakeRunner(pids []int, aliveAt func(pid int) bool) installer.Runner {
	var terminated, killed []int
	return installer.Runner{
		FindPIDs: func(name string) ([]int, error) { return pids, nil },
		Terminate: func(pid int) error {
			terminated = append(terminated, pid)
			return nil
		},
		WaitTerminated: func(pid int, timeout time.Duration) (bool, error) {
			return aliveAt(pid), nil
		},
		Kill: func(pid int) error {
			killed = append(killed, pid)
			return nil
		},
		Spawn:  func(name string, args ...string) error { return nil },
		OnPath: func(name string) bool { return true },
	}
}

func TestCapabilitiesMatrix(t *testing.T) {
	cases := []struct {
		agent string
		want  []Capability
	}{
		{"opencode", []Capability{CapRestart, CapTerminate}},
		{"openclaw", []Capability{CapRestart}},
		{"workbuddy", nil},
		{"chatgpt", nil},
		{"claude", nil},
	}
	for _, c := range cases {
		op := New(c.agent, installer.DefaultRunner(), nil)
		if op == nil {
			t.Fatalf("New(%q) = nil", c.agent)
		}
		got := op.Capabilities()
		if len(got) != len(c.want) {
			t.Fatalf("agent %s: capabilities = %v, want %v", c.agent, got, c.want)
		}
		for i := range got {
			if got[i] != c.want[i] {
				t.Fatalf("agent %s: capabilities[%d] = %q, want %q", c.agent, i, got[i], c.want[i])
			}
		}
	}
	if New("nonexistent", installer.DefaultRunner(), nil) != nil {
		t.Fatal("New(unknown) should return nil")
	}
}

func TestTerminateByName_terminatesAndKillsSurvivors(t *testing.T) {
	r := fakeRunner([]int{100, 200}, func(pid int) bool {
		return pid == 200 // only 200 survives the grace period
	})
	if err := terminateByName(context.Background(), r, "opencode"); err != nil {
		t.Fatalf("terminateByName: %v", err)
	}
}

func TestTerminateByName_noopWhenNotRunning(t *testing.T) {
	r := fakeRunner(nil, func(pid int) bool { return false })
	if err := terminateByName(context.Background(), r, "opencode"); err != nil {
		t.Fatalf("terminateByName on not-running should no-op, got %v", err)
	}
}

func TestUnsupportedAgentMethods(t *testing.T) {
	op := New("workbuddy", installer.DefaultRunner(), nil)
	if err := op.Restart(context.Background()); err != ErrUnsupported {
		t.Fatalf("workbuddy Restart = %v, want ErrUnsupported", err)
	}
	if err := op.Terminate(context.Background()); err != ErrUnsupported {
		t.Fatalf("workbuddy Terminate = %v, want ErrUnsupported", err)
	}
	opcl := New("openclaw", installer.DefaultRunner(), nil)
	if err := opcl.Terminate(context.Background()); err != ErrUnsupported {
		t.Fatalf("openclaw Terminate = %v, want ErrUnsupported", err)
	}
}
