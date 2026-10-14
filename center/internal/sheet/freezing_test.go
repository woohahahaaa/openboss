package sheet

import (
	"path/filepath"
	"sync"
	"testing"
)

// TestSweepFreezingDecrementsAndClamps: the 1s sweep decrements every row with
// Freezing > 0 by one and stops at 0 — zero and negative values are untouched
// (the countdown never goes negative).
func TestSweepFreezingDecrementsAndClamps(t *testing.T) {
	s := New(5, nil)
	seedActive(s, "a", nil, 1000)
	seedActive(s, "b", nil, 1000)
	seedActive(s, "zero", nil, 1000)
	seedActive(s, "neg", nil, 1000)
	writeState(s, "a", "stopped", 1000, 3)
	writeState(s, "b", "stopped", 1000, 1)
	writeState(s, "zero", "stopped", 1000, 0)
	writeState(s, "neg", "stopped", 1000, -2)

	if got := s.SweepFreezing(); got != 2 {
		t.Fatalf("first sweep decremented %d rows, want 2 (a, b)", got)
	}
	if n, _ := s.Find("a"); n.Freezing != 2 {
		t.Fatalf("a.Freezing = %d, want 2", n.Freezing)
	}
	if n, _ := s.Find("b"); n.Freezing != 0 {
		t.Fatalf("b.Freezing = %d, want 0", n.Freezing)
	}

	if got := s.SweepFreezing(); got != 1 {
		t.Fatalf("second sweep decremented %d rows, want 1 (a only)", got)
	}
	if got := s.SweepFreezing(); got != 1 {
		t.Fatalf("third sweep decremented %d rows, want 1 (a reaching 0)", got)
	}
	if n, _ := s.Find("a"); n.Freezing != 0 {
		t.Fatalf("a.Freezing = %d, want 0", n.Freezing)
	}

	// 0 / negative values stay put: no row is decremented any more.
	if got := s.SweepFreezing(); got != 0 {
		t.Fatalf("sweep at rest decremented %d rows, want 0", got)
	}
	for _, tc := range []struct {
		id   string
		want int
	}{{"a", 0}, {"b", 0}, {"zero", 0}, {"neg", -2}} {
		if n, _ := s.Find(tc.id); n.Freezing != tc.want {
			t.Fatalf("%s.Freezing = %d, want %d", tc.id, n.Freezing, tc.want)
		}
	}
}

// TestSweepFreezingSurvivesRestart: the countdown travels with the sheet
// mirror. A restart resumes from the persisted value (continues — it neither
// recomputes from a start timestamp nor resets to the armed value), and the
// resumed countdown still clamps at 0.
func TestSweepFreezingSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	s := New(5, nil)
	seedActive(s, "S", nil, 1000)
	writeState(s, "S", "stopped", 1000, stopFreezeSec)

	s.SweepFreezing()
	s.SweepFreezing() // 5 -> 3
	if err := s.Save(path); err != nil {
		t.Fatalf("Save: %v", err)
	}

	restarted := New(5, nil)
	if err := restarted.LoadInto(path); err != nil {
		t.Fatalf("LoadInto: %v", err)
	}
	n, ok := restarted.Find("S")
	if !ok {
		t.Fatal("row did not survive the restart")
	}
	if n.Freezing != 3 {
		t.Fatalf("restarted Freezing = %d, want persisted 3 (continue, not reset)", n.Freezing)
	}
	if got := restarted.SweepFreezing(); got != 1 {
		t.Fatalf("resumed sweep decremented %d rows, want 1", got)
	}
	restarted.SweepFreezing()
	restarted.SweepFreezing()
	if n, _ := restarted.Find("S"); n.Freezing != 0 {
		t.Fatalf("resumed countdown Freezing = %d, want 0", n.Freezing)
	}
	if got := restarted.SweepFreezing(); got != 0 {
		t.Fatalf("sweep past zero decremented %d rows, want 0", got)
	}
}

// TestSweepFreezingConcurrentSafe hammers the sweep from many goroutines next
// to reads and other sheet mutations: the countdown never goes negative and no
// row disappears (run under -race for the full data-race check).
func TestSweepFreezingConcurrentSafe(t *testing.T) {
	s := New(5, nil)
	seedActive(s, "a", nil, 1000)
	seedActive(s, "b", nil, 1000)
	writeState(s, "a", "stopped", 1000, 50)
	writeState(s, "b", "stopped", 1000, 50)

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				s.SweepFreezing()
				_ = s.Snapshot()
				if n, ok := s.Find("a"); ok && n.Freezing < 0 {
					t.Errorf("concurrent sweep drove Freezing negative: %d", n.Freezing)
				}
			}
		}()
	}
	wg.Wait()
	for _, id := range []string{"a", "b"} {
		n, ok := s.Find(id)
		if !ok {
			t.Fatalf("%s disappeared", id)
		}
		if n.Freezing < 0 {
			t.Fatalf("%s.Freezing = %d, want >= 0", id, n.Freezing)
		}
	}
}
