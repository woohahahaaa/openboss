package sheet

import (
	"sync"
	"testing"
)

// fakeOverrides is a QuietLookup backed by a map.
type fakeOverrides map[string]int

func (f fakeOverrides) Lookup(id string) (int, bool) {
	v, ok := f[id]
	return v, ok
}

func TestUpsertActiveCreatesRootWithDefaultQuiet(t *testing.T) {
	s := New(300, nil)
	n := s.UpsertActive("a", "", 1000)
	if n == nil {
		t.Fatal("UpsertActive returned nil")
	}
	if n.SessionID != "a" || n.QuietSeconds != 300 {
		t.Fatalf("unexpected node: %+v", n)
	}
	if n.LastQueryStatus != StatusOK {
		t.Fatalf("status = %q, want %q", n.LastQueryStatus, StatusOK)
	}
	if got := s.Len(); got != 1 {
		t.Fatalf("Len = %d, want 1", got)
	}
}

func TestUpsertActiveUsesOverride(t *testing.T) {
	s := New(300, fakeOverrides{"a": 60})
	n := s.UpsertActive("a", "", 1000)
	if n.QuietSeconds != 60 {
		t.Fatalf("QuietSeconds = %d, want 60", n.QuietSeconds)
	}
	if q, ok := s.LookupQuiet("a"); !ok || q != 60 {
		t.Fatalf("LookupQuiet = (%d,%v)", q, ok)
	}
	if _, ok := s.LookupQuiet("zz"); ok {
		t.Fatal("LookupQuiet found a missing id")
	}
}

func TestUpsertActiveBuildsParentAndResetsAncestors(t *testing.T) {
	s := New(300, nil)
	root := s.UpsertActive("root", "", 1000)
	s.MarkPollResult("root", "error", false)
	root.ReminderedCount = 5

	child := s.UpsertActive("child", "root", 2000)
	if child.Parent == nil || child.Parent.SessionID != "root" {
		t.Fatalf("child parent not wired: %+v", child.Parent)
	}
	if len(root.Children) != 1 {
		t.Fatalf("root children = %d, want 1", len(root.Children))
	}
	if root.ReminderedCount != 0 || root.QueryFailureCount != 0 || root.LastQueryStatus != StatusOK {
		t.Fatalf("ancestor not reset: %+v", root)
	}
}

func TestUpsertActiveCreatesMissingParentAsRoot(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("child", "ghost", 1000)
	roots := s.Snapshot()
	if len(roots) != 1 || roots[0].SessionID != "ghost" {
		t.Fatalf("unexpected roots: %+v", roots)
	}
	if len(roots[0].Children) != 1 || roots[0].Children[0].SessionID != "child" {
		t.Fatalf("child not attached: %+v", roots[0].Children)
	}
}

func TestMarkPollResult(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)

	s.MarkPollResult("a", "error", false)
	s.MarkPollResult("a", "error", false)
	n, _ := s.Find("a")
	if n.QueryFailureCount != 2 || n.LastQueryStatus != "error" {
		t.Fatalf("after failures: %+v", n)
	}

	s.MarkPollResult("a", "ok", true)
	if n.QueryFailureCount != 0 || n.LastQueryStatus != "ok" {
		t.Fatalf("after success: %+v", n)
	}

	// Unknown IDs must be a no-op, not a panic.
	s.MarkPollResult("missing", "error", false)
}

func TestUpdateSessionNameAndIncRemindered(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.UpdateSessionName("a", "Build the thing")
	n, ok := s.Find("a")
	if !ok || n.SessionName != "Build the thing" {
		t.Fatalf("name not set: %+v", n)
	}
	if got := s.IncReminderedCount("a"); got != 1 {
		t.Fatalf("IncReminderedCount = %d, want 1", got)
	}
	if got := s.IncReminderedCount("a"); got != 2 {
		t.Fatalf("IncReminderedCount = %d, want 2", got)
	}
	if got := s.IncReminderedCount("missing"); got != 0 {
		t.Fatalf("IncReminderedCount(missing) = %d, want 0", got)
	}
}

func TestUpdateSessionModel(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.UpdateSessionModel("a", "wooh-openai-c/deepseek-v4-flash")
	n, ok := s.Find("a")
	if !ok || n.Model != "wooh-openai-c/deepseek-v4-flash" {
		t.Fatalf("model not set: %+v", n)
	}
	// Unknown IDs must be a no-op, not a panic.
	s.UpdateSessionModel("missing", "x")
}

func TestRemoveDropsSubtree(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("root", "", 1000)
	s.UpsertActive("mid", "root", 1000)
	s.UpsertActive("leaf", "mid", 1000)
	if s.Len() != 3 {
		t.Fatalf("Len = %d, want 3", s.Len())
	}

	s.Remove("mid")
	if s.Len() != 1 {
		t.Fatalf("Len after remove = %d, want 1", s.Len())
	}
	if _, ok := s.Find("leaf"); ok {
		t.Fatal("leaf survived subtree removal")
	}
	root, ok := s.Find("root")
	if !ok || len(root.Children) != 0 {
		t.Fatalf("root children not detached: %+v", root)
	}

	s.Remove("root")
	if len(s.Snapshot()) != 0 {
		t.Fatal("root not removed from top level")
	}
	s.Remove("missing")
}

func TestAllReturnsDFSOrder(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("r1", "", 1000)
	s.UpsertActive("c1", "r1", 1000)
	s.UpsertActive("c2", "r1", 1000)
	s.UpsertActive("r2", "", 1000)

	var got []string
	for _, n := range s.All() {
		got = append(got, n.SessionID)
	}
	want := []string{"r1", "c1", "c2", "r2"}
	if len(got) != len(want) {
		t.Fatalf("All = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("All = %v, want %v", got, want)
		}
	}
}

func TestSnapshotIsDeepClone(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("root", "", 1000)
	s.UpsertActive("child", "root", 1000)

	snap := s.Snapshot()
	snap[0].SessionName = "mutated"
	snap[0].Children[0].ReminderedCount = 99

	live, _ := s.Find("root")
	if live.SessionName == "mutated" {
		t.Fatal("snapshot mutation leaked into live node")
	}
	leaf, _ := s.Find("child")
	if leaf.ReminderedCount != 0 {
		t.Fatal("snapshot child mutation leaked into live node")
	}
	if snap[0].Children[0].Parent != snap[0] {
		t.Fatal("cloned child parent should point at the cloned parent")
	}
}

func TestSnapshotComputesIdleAge(t *testing.T) {
	s := New(300, nil)
	s.nowFn = func() int64 { return 1000 }
	s.UpsertActive("a", "", 1000)
	s.nowFn = func() int64 { return 1120 }

	snap := s.Snapshot()
	if snap[0].LastActivityAgo != 120 {
		t.Fatalf("LastActivityAgo = %d, want 120", snap[0].LastActivityAgo)
	}
}

func TestSetDefaultQuietAndSetLookupQuiet(t *testing.T) {
	s := New(300, nil)
	s.SetDefaultQuiet(func() int { return 42 })
	if n := s.UpsertActive("a", "", 1000); n.QuietSeconds != 42 {
		t.Fatalf("QuietSeconds = %d, want 42", n.QuietSeconds)
	}
	s.SetLookupQuiet(func(id string) (int, bool) { return 7, id == "b" })
	if n := s.UpsertActive("b", "", 1000); n.QuietSeconds != 7 {
		t.Fatalf("QuietSeconds = %d, want 7", n.QuietSeconds)
	}
	s.SetDefaultQuiet(nil) // ignored
	s.SetLookupQuiet(nil)
	if _, ok := s.LookupQuiet("b"); ok {
		t.Fatal("lookup should be cleared")
	}
}

func TestConcurrentAccessIsRaceFree(t *testing.T) {
	s := New(300, nil)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				s.UpsertActive("a", "", 1000)
				s.UpsertActive("b", "a", 1000)
				s.MarkPollResult("b", "ok", true)
				s.IncReminderedCount("b")
				_ = s.Snapshot()
				_ = s.All()
				s.UpdateSessionName("a", "x")
				s.Remove("b")
			}
		}(i)
	}
	wg.Wait()
}

func TestPauseMarksNode(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.Pause("a", 2000)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after Pause")
	}
	if n.PausedAt != 2000 {
		t.Fatalf("PausedAt = %d, want 2000", n.PausedAt)
	}
	s.Pause("ghost", 2000) // no-op, must not panic or create
	if s.Len() != 1 {
		t.Fatalf("Len = %d, want 1", s.Len())
	}
}

func TestUpsertActiveRevivesPausedImmediatelyByDefault(t *testing.T) {
	// With the default pauseHoldSec=0 (window disabled), any active event —
	// which the bridge only forwards for user messages — revives a paused
	// session immediately, even 1 second after the pause.
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.Pause("a", 2000)
	s.UpsertActive("a", "", 2001)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after revive")
	}
	if n.PausedAt != 0 {
		t.Fatalf("PausedAt = %d, want 0 (immediate revive)", n.PausedAt)
	}
}

func TestUpsertActiveRevivesPaused(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.Pause("a", 2000)
	s.UpsertActive("a", "", 3000)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after revive")
	}
	if n.PausedAt != 0 {
		t.Fatalf("PausedAt = %d, want 0 (revived)", n.PausedAt)
	}
}

func TestUpsertActiveHoldsPauseWithinWindow(t *testing.T) {
	s := New(300, nil)
	s.SetPauseHoldSec(10)
	s.UpsertActive("a", "", 1000)
	s.Pause("a", 2000)
	n := s.UpsertActive("a", "", 2005) // 5s after pause, inside hold
	if n.PausedAt != 2000 {
		t.Fatalf("PausedAt = %d, want 2000 (held inside window)", n.PausedAt)
	}
	// Activity time still refreshes so idle timing stays correct.
	if n.lastActivityAt != 2005 {
		t.Fatalf("lastActivityAt = %d, want 2005", n.lastActivityAt)
	}
	// Reminder bookkeeping still resets despite the pause being held.
	n.ReminderedCount = 3
	s.UpsertActive("a", "", 2007)
	got, _ := s.Find("a")
	if got.ReminderedCount != 0 {
		t.Fatalf("ReminderedCount = %d, want 0", got.ReminderedCount)
	}
	if got.PausedAt != 2000 {
		t.Fatalf("PausedAt = %d, want 2000 (still held)", got.PausedAt)
	}
}

func TestUpsertActiveRevivesAfterPauseWindow(t *testing.T) {
	s := New(300, nil)
	s.SetPauseHoldSec(10)
	s.UpsertActive("a", "", 1000)
	s.Pause("a", 2000)
	s.UpsertActive("a", "", 2010) // exactly at window expiry
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after revive")
	}
	if n.PausedAt != 0 {
		t.Fatalf("PausedAt = %d, want 0 (revived after window)", n.PausedAt)
	}
}

func TestSnapshotExposesPausedAt(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.Pause("a", 2000)
	roots := s.Snapshot()
	if len(roots) != 1 || roots[0].PausedAt != 2000 {
		t.Fatalf("snapshot does not carry paused state: %+v", roots)
	}
}

func TestMarkPollResultSetsAndClearsMissingAt(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)

	s.MarkPollResult("a", "not_found", false)
	n, _ := s.Find("a")
	if n.MissingAt == 0 {
		t.Fatal("MissingAt not stamped on first not_found")
	}
	first := n.MissingAt

	// Repeated failures keep the original timestamp (no reset).
	s.MarkPollResult("a", "not_found", false)
	n, _ = s.Find("a")
	if n.MissingAt != first {
		t.Fatalf("MissingAt = %d, want %d (kept on repeated failures)", n.MissingAt, first)
	}

	// A successful poll revives the session.
	s.MarkPollResult("a", "ok", true)
	n, _ = s.Find("a")
	if n.MissingAt != 0 {
		t.Fatalf("MissingAt = %d, want 0 after revival", n.MissingAt)
	}
}

func TestMarkPollResultArchivedAlsoStampsMissingAt(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.MarkPollResult("a", "archived", false)
	n, _ := s.Find("a")
	if n.MissingAt == 0 {
		t.Fatal("archived should stamp MissingAt")
	}
}

func TestMarkPollResultErrorDoesNotStampMissingAt(t *testing.T) {
	s := New(300, nil)
	s.UpsertActive("a", "", 1000)
	s.MarkPollResult("a", "error", false)
	n, _ := s.Find("a")
	if n.MissingAt != 0 {
		t.Fatalf("error should not stamp MissingAt, got %d", n.MissingAt)
	}
}
