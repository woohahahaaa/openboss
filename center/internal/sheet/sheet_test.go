package sheet

import (
	"encoding/json"
	"sync"
	"testing"
)

func TestLifecycleStateAndValidActivity(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 2000 })
	n := s.UpsertActive("a", nil, 1000)
	if n.State != StateWorking || n.LastValidAt != 1000 {
		t.Fatalf("initial lifecycle = (%q,%d)", n.State, n.LastValidAt)
	}
	s.MarkInactivityError("a")
	if n.State != StateError || n.LastValidAt != 1000 {
		t.Fatalf("error lifecycle = (%q,%d)", n.State, n.LastValidAt)
	}
	s.Revive("a")
	s.UpsertActive("a", nil, 1800)
	if n.State != StateWorking || n.LastValidAt != 1800 {
		t.Fatalf("revived lifecycle = (%q,%d)", n.State, n.LastValidAt)
	}
	s.Stop("a", 1900)
	s.UpsertActive("a", nil, 2000)
	if n.State != StateStopped {
		t.Fatalf("activity cleared stopped state: %q", n.State)
	}
	data, err := json.Marshal(n)
	if err != nil || string(data) == "" {
		t.Fatalf("marshal node: %v", err)
	}
}

func TestStopDoesNotTouchActivityClock(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 2000 })
	s.UpsertActive("a", nil, 1000)
	s.Stop("a", 1500)
	n, _ := s.Find("a")
	if n.LastValidAt != 1000 {
		t.Fatalf("LastValidAt = %d, want 1000 (stop must not touch the clock)", n.LastValidAt)
	}
}

func TestRecomputeFrozen_transitions_parent_through_subsession_lifecycle(t *testing.T) {
	// Given
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1001)

	// When
	s.RecomputeFrozen()

	// Then
	parent, _ := s.Find("parent")
	if parent.State != StateSubsessionWorking {
		t.Fatalf("parent state = %q, want %q", parent.State, StateSubsessionWorking)
	}

	// When
	s.Stop("child", 1002)
	s.RecomputeFrozen()

	// Then
	if parent.State != StateWorking {
		t.Fatalf("parent state = %q, want %q after child finishes", parent.State, StateWorking)
	}
}

// fakeOverrides is a QuietLookup backed by a map.
type fakeOverrides map[string]int

func (f fakeOverrides) Lookup(id string) (int, bool) {
	v, ok := f[id]
	return v, ok
}

func TestUpsertActiveCreatesRootWithDefaultQuiet(t *testing.T) {
	s := New(5, nil)
	n := s.UpsertActive("a", nil, 1000)
	if n == nil {
		t.Fatal("UpsertActive returned nil")
	}
	// 新设计：入表不再填默认静默阈值（空），由入口3 画布链用常量节点填写。
	if n.SessionID != "a" || n.QuietSeconds != 0 {
		t.Fatalf("unexpected node: %+v", n)
	}
	if n.State != StateWorking || n.LastValidAt != 1000 {
		t.Fatalf("lifecycle = state:%q lastValidAt:%d, want working:1000", n.State, n.LastValidAt)
	}
	if got := s.Len(); got != 1 {
		t.Fatalf("Len = %d, want 1", got)
	}
}

func TestUpsertActiveRevivesErrorDeletedButNotStoppedOrSick(t *testing.T) {
	// Given
	s := New(5, nil)
	s.UpsertActive("error", nil, 1000)
	s.UpsertActive("deleted", nil, 1000)
	s.UpsertActive("stopped", nil, 1000)
	s.UpsertActive("sick", nil, 1000)
	s.MarkInactivityError("error")
	s.MarkDeleted("deleted")
	s.Stop("stopped", 1100)
	s.MarkSick("sick", 1100)

	// When — ordinary activity arrives for all of them.
	for _, id := range []string{"error", "deleted", "stopped", "sick"} {
		s.UpsertActive(id, nil, 1200)
	}

	// Then — live activity revives terminal-looking states (the user is using
	// the session again), while stopped/sick lifecycle states are preserved.
	for _, id := range []string{"error", "deleted"} {
		n, _ := s.Find(id)
		if n.State != StateWorking {
			t.Fatalf("%s not revived by activity: %+v", id, n)
		}
		if n.LastValidAt != 1200 {
			t.Fatalf("%s lastValidAt=%d, want 1200", id, n.LastValidAt)
		}
	}
	for _, id := range []string{"stopped", "sick"} {
		n, _ := s.Find(id)
		if n.State == StateWorking {
			t.Fatalf("%s was revived by ordinary activity", id)
		}
	}
}

func TestReviveRecoversStoppedErrorAndSickButNotDeletedOrSubsession(t *testing.T) {
	s := New(5, nil)
	for _, id := range []string{"stopped", "error", "sick", "deleted", "subsession"} {
		s.UpsertActive(id, nil, 1000)
	}
	s.Stop("stopped", 1100)
	s.MarkInactivityError("error")
	s.MarkSick("sick", 1100)
	s.MarkDeleted("deleted")
	s.MarkPollResult("subsession", true, 100)
	s.UpsertActive("child", []string{"subsession"}, 1000)
	s.RecomputeFrozen()

	for _, id := range []string{"stopped", "error", "sick", "deleted", "subsession"} {
		s.Revive(id)
	}

	for _, id := range []string{"stopped", "error", "sick"} {
		n, _ := s.Find(id)
		if n.State != StateWorking {
			t.Fatalf("%s state=%q, want working", id, n.State)
		}
	}
	for _, id := range []string{"deleted", "subsession"} {
		n, _ := s.Find(id)
		want := StateDeleted
		if id == "subsession" {
			want = StateSubsessionWorking
		}
		if n.State != want {
			t.Fatalf("%s state=%q, want %q", id, n.State, want)
		}
	}
}

func TestNonWorkingNodeAgeIsZeroAndDoesNotFreezeParent(t *testing.T) {
	// Given
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 2000 })
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1000)
	s.MarkDeleted("child")

	// When
	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if child, ok := s.Find("child"); !ok || child.State != StateDeleted {
		t.Fatalf("deleted child must stay on the sheet: %+v", child)
	}

	// Then
	if parent.Frozen {
		t.Fatal("deleted child must not freeze parent")
	}
}

func TestUpsertActiveUsesOverride(t *testing.T) {
	s := New(5, fakeOverrides{"a": 60})
	n := s.UpsertActive("a", nil, 1000)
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

func TestUpsertActiveBuildsParentAndPreservesReminderCount(t *testing.T) {
	s := New(5, nil)
	root := s.UpsertActive("root", nil, 1000)
	s.MarkPollResult("root", false, 100)
	root.ReminderedCount = 5

	child := s.UpsertActive("child", []string{"root"}, 2000)
	if child.Parent == nil || child.Parent.SessionID != "root" {
		t.Fatalf("child parent not wired: %+v", child.Parent)
	}
	if len(root.Children) != 1 {
		t.Fatalf("root children = %d, want 1", len(root.Children))
	}
	// Activity stamps the chain but does NOT reset the reminder episode;
	// ResetReminder is a separate action with its own trigger conditions.
	if root.ReminderedCount != 5 {
		t.Fatalf("ancestor ReminderedCount = %d, want preserved 5", root.ReminderedCount)
	}
}

func TestUpsertActiveCreatesMissingParentAsRoot(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("child", []string{"ghost"}, 1000)
	snap := s.Snapshot()
	// 平铺快照：两行独立节点，父子关系由子节点自己的 parentSessionID
	// （主机直报的向上关系）表达；父节点不会被反算出 childSessionID。
	if len(snap) != 2 {
		t.Fatalf("snapshot size = %d, want 2: %+v", len(snap), snap)
	}
	var ghost, child *Node
	for _, n := range snap {
		switch n.SessionID {
		case "ghost":
			ghost = n
		case "child":
			child = n
		}
	}
	if ghost == nil || child == nil {
		t.Fatal("missing nodes in flat snapshot")
	}
	if ghost.Children != nil || child.Children != nil || ghost.Parent != nil {
		t.Fatal("flat snapshot must not carry nested children/parents")
	}
	if child.ParentSessionID != "ghost" {
		t.Fatalf("child.parentSessionID = %q, want %q", child.ParentSessionID, "ghost")
	}
	if ghost.ChildSessionID != "" {
		t.Fatalf("ghost.childSessionID = %q, want empty (never synthesized)", ghost.ChildSessionID)
	}
}

func TestUpsertActiveBuildsMultiLevelAncestorChain(t *testing.T) {
	s := New(5, nil)
	// No prior knowledge of root or mid: only the grandchild fires first.
	gc := s.UpsertActive("gc", []string{"root", "mid"}, 1000)
	if gc == nil || gc.SessionID != "gc" {
		t.Fatalf("UpsertActive returned %+v", gc)
	}
	if gc.Parent == nil || gc.Parent.SessionID != "mid" {
		t.Fatalf("grandchild parent not wired to mid: %+v", gc.Parent)
	}
	mid := gc.Parent
	if mid.Parent == nil || mid.Parent.SessionID != "root" {
		t.Fatalf("mid parent not wired to root: %+v", mid.Parent)
	}
	root := mid.Parent
	if root.Parent != nil {
		t.Fatalf("root must be a top-level node, got parent %+v", root.Parent)
	}
	if len(root.Children) != 1 || root.Children[0] != mid {
		t.Fatalf("root children not wired: %+v", root.Children)
	}
	if len(mid.Children) != 1 || mid.Children[0] != gc {
		t.Fatalf("mid children not wired: %+v", mid.Children)
	}
	if s.Len() != 3 {
		t.Fatalf("Len = %d, want 3", s.Len())
	}
	// Every node in the chain must be stamped with the same activity time.
	for _, id := range []string{"root", "mid", "gc"} {
		n, ok := s.Find(id)
		if !ok {
			t.Fatalf("missing node %s", id)
		}
		if n.LastValidAt != 1000 {
			t.Fatalf("%s activity not stamped: %+v", id, n)
		}
	}
}

func TestUpsertActiveTruncatesAtSelfReference(t *testing.T) {
	s := New(5, nil)
	// A self-reference is a malformed payload: the chain is truncated there,
	// so "a" becomes a root and nothing after the self-reference is built.
	n := s.UpsertActive("a", []string{"a", "ghost"}, 1000)
	if n.Parent != nil {
		t.Fatalf("self-reference leaked into parent chain: %+v", n.Parent)
	}
	if _, ok := s.Find("ghost"); ok {
		t.Fatal("ghost should not be created after a self-reference")
	}
}

func TestMarkPollResult(t *testing.T) {
	// Given
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)

	// When — a failed poll (ok=false) only advances the not_found debounce;
	// it must NOT change lifecycle (State/LastValidAt).
	s.MarkPollResult("a", false, 100)
	s.MarkPollResult("a", false, 100)
	n, _ := s.Find("a")

	// Then
	if n.State != StateWorking || n.LastValidAt != 1000 {
		t.Fatalf("failed polls mutated node: %+v", n)
	}
	if n.NotFoundStreak != 2 || n.NotFoundStreakAt != 100 {
		t.Fatalf("streak not recorded: count=%d at=%d", n.NotFoundStreak, n.NotFoundStreakAt)
	}

	s.MarkPollResult("a", true, 100)
	if n.NotFoundStreak != 0 || n.NotFoundStreakAt != 0 {
		t.Fatalf("success did not reset streak: %+v", n)
	}

	// Unknown IDs must be a no-op, not a panic.
	s.MarkPollResult("missing", false, 100)
}

// parent_archived (canvas 父级归档判定) is a terminal state beside archived:
// it counts as finished garbage for purge and is revived by a successful poll
// exactly like archived.
func TestParentArchivedBehavesLikeArchived(t *testing.T) {
	if !isFinishedState(StateParentArchived) {
		t.Fatalf("parent_archived must count as a finished state")
	}
	s := New(5, nil)
	n := s.UpsertActive("p", nil, 1000)
	n.State = StateParentArchived
	s.MarkPollResult("p", true, 100)
	if n.State != StateWorking {
		t.Fatalf("successful poll revived to %q, want working", n.State)
	}
}

func TestMarkPollResultNotFoundDebounce(t *testing.T) {
	// A single bad query (transient serve blip, malformed response, plugin
	// restart) must NOT delete a live session: the poller must see
	// consecutive not_found polls AND the streak must span the configured
	// window before the session is marked deleted.
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	n, _ := s.Find("a")

	// Single not_found at t=100 — not enough on its own.
	s.MarkPollResult("a", false, 100)
	if n.State == StateDeleted {
		t.Fatalf("one not_found marked deleted: %+v", n)
	}
	if n.NotFoundStreak != 1 || n.NotFoundStreakAt != 100 {
		t.Fatalf("streak not recorded: count=%d at=%d", n.NotFoundStreak, n.NotFoundStreakAt)
	}

	// Second not_found still inside the 3-second window — still not deleted.
	s.MarkPollResult("a", false, 101)
	if n.State == StateDeleted {
		t.Fatalf("two not_found within window marked deleted: %+v", n)
	}
	if n.NotFoundStreak != 2 {
		t.Fatalf("streak not advanced: %d", n.NotFoundStreak)
	}

	// Third not_found crosses the 3-second window — now deleted.
	s.MarkPollResult("a", false, 103)
	if n.State != StateDeleted {
		t.Fatalf("three not_found crossing window: want deleted, got %q (%+v)", n.State, n)
	}

	// Successful poll clears the streak and revives a previously-deleted
	// node only when it was in an error/sick/deleted/archived state (see
	// MarkPollResult). Cover the streak-reset path on a fresh node.
	s2 := New(5, nil)
	s2.UpsertActive("b", nil, 2000)
	n2, _ := s2.Find("b")
	s2.MarkPollResult("b", false, 300)
	s2.MarkPollResult("b", false, 301)
	if n2.NotFoundStreak != 2 {
		t.Fatalf("streak not 2 before ok: %d", n2.NotFoundStreak)
	}
	s2.MarkPollResult("b", true, 310)
	if n2.NotFoundStreak != 0 || n2.NotFoundStreakAt != 0 {
		t.Fatalf("ok did not reset streak: %+v", n2)
	}
}

func TestUpdateSessionNameAndIncRemindered(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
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
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.UpdateSessionModel("a", "wooh-openai-c/deepseek-v4-flash")
	n, ok := s.Find("a")
	if !ok || n.Model != "wooh-openai-c/deepseek-v4-flash" {
		t.Fatalf("model not set: %+v", n)
	}
	// Unknown IDs must be a no-op, not a panic.
	s.UpdateSessionModel("missing", "x")
}

func TestUpdateProgress(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.SetNowFn(func() int64 { return 5000 })
	s.UpdateProgress("a", intPtr(42), int64Ptr(3600))
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("session missing")
	}
	if n.ProgressPercent == nil || *n.ProgressPercent != 42 || n.RemainingSeconds == nil || *n.RemainingSeconds != 3600 || n.ProgressReportedAt != 5000 {
		t.Fatalf("progress not stored: %+v", n)
	}
	if n.ProgressRemindedAt != 0 {
		t.Fatalf("a report must not move the reminder clock: %+v", n)
	}
	// Unknown IDs must be a no-op, not a panic.
	s.UpdateProgress("missing", intPtr(1), int64Ptr(1))
}

func TestUpdateProgressPartialPercentOnly(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.SetNowFn(func() int64 { return 5000 })
	s.UpdateProgress("a", intPtr(42), nil)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("session missing")
	}
	if n.ProgressPercent == nil || *n.ProgressPercent != 42 {
		t.Fatalf("percent not stored: %+v", n)
	}
	if n.RemainingSeconds != nil {
		t.Fatalf("remaining must be cleared on partial report, got %+v", n.RemainingSeconds)
	}
	if n.ProgressReportedAt != 5000 {
		t.Fatalf("ProgressReportedAt = %d, want 5000 (partial report still renders)", n.ProgressReportedAt)
	}
}

func TestUpdateProgressPartialRemainingOnly(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.SetNowFn(func() int64 { return 5000 })
	s.UpdateProgress("a", nil, int64Ptr(3600))
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("session missing")
	}
	if n.ProgressPercent != nil {
		t.Fatalf("percent must be cleared on partial report, got %+v", n.ProgressPercent)
	}
	if n.RemainingSeconds == nil || *n.RemainingSeconds != 3600 {
		t.Fatalf("remaining not stored: %+v", n)
	}
	if n.ProgressReportedAt != 5000 {
		t.Fatalf("ProgressReportedAt = %d, want 5000 (partial report still renders)", n.ProgressReportedAt)
	}
}

func TestUpdateProgressSkip(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.SetNowFn(func() int64 { return 5000 })
	s.UpdateProgress("a", nil, nil)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("session missing")
	}
	if n.ProgressPercent != nil || n.RemainingSeconds != nil {
		t.Fatalf("skip must clear values: %+v", n)
	}
	if n.ProgressReportedAt != 5000 {
		t.Fatalf("ProgressReportedAt = %d, want 5000 (every report refreshes A)", n.ProgressReportedAt)
	}
	if n.ProgressRemindedAt != 0 {
		t.Fatalf("ProgressRemindedAt = %d, want 0 (only a reminder moves D)", n.ProgressRemindedAt)
	}
}

func intPtr(v int) *int       { return &v }
func int64Ptr(v int64) *int64 { return &v }

func TestSaveLoadIntoRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/sheet.json"
	s := New(5, nil)
	s.UpsertActive("root", nil, 1000)
	s.UpsertActive("mid", []string{"root"}, 1000)
	s.UpsertActive("leaf", []string{"mid"}, 1000)
	s.UpdateSessionName("root", "标题")
	s.UpdateProgress("root", intPtr(42), int64Ptr(3600))
	s.Stop("mid", 1100)
	if err := s.Save(path); err != nil {
		t.Fatal(err)
	}

	s2 := New(5, nil)
	if err := s2.LoadInto(path); err != nil {
		t.Fatal(err)
	}
	s2.RecomputeFrozen()
	if s2.Len() != 3 {
		t.Fatalf("Len after load = %d, want 3", s2.Len())
	}
	root, ok := s2.Find("root")
	if !ok {
		t.Fatal("root missing after load")
	}
	if root.SessionName != "标题" || root.ProgressPercent == nil || *root.ProgressPercent != 42 || root.RemainingSeconds == nil || *root.RemainingSeconds != 3600 {
		t.Fatalf("root fields not restored: %+v", root)
	}
	mid, ok := s2.Find("mid")
	if !ok {
		t.Fatal("mid missing after load")
	}
	if mid.State != StateSubsessionWorking {
		t.Fatalf("mid state not rescued by live child: %+v", mid)
	}
	if len(root.Children) != 1 || root.Children[0].SessionID != "mid" {
		t.Fatalf("children tree not restored: %+v", root.Children)
	}
	if leaf, ok := s2.Find("leaf"); !ok || leaf.Parent == nil || leaf.Parent.SessionID != "mid" {
		t.Fatalf("leaf parent not rebuilt: %+v", leaf)
	}

	// Missing file is a no-op.
	if err := s2.LoadInto(dir + "/nope.json"); err != nil {
		t.Fatal(err)
	}
}

func TestRemoveAll(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.UpsertActive("b", nil, 1000)
	if got := s.RemoveAll(); got != 2 {
		t.Fatalf("removed = %d, want 2", got)
	}
	if s.Len() != 0 {
		t.Fatalf("Len after RemoveAll = %d, want 0", s.Len())
	}
}

func TestRemoveFinishedClearsStoppedAndRemindFailed(t *testing.T) {
	s := New(5, nil)
	// Dead agent tree whose working child must survive the purge.
	s.UpsertActive("root", nil, 1000)
	s.UpsertActive("workingChild", []string{"root"}, 1000)
	s.UpsertActive("stoppedChild", []string{"root"}, 1000)
	s.UpsertActive("failedChild", []string{"root"}, 1000)
	// Standalone sessions: stopped root, remind-failed root, working root,
	// and a stopped root hiding a working child.
	s.UpsertActive("stoppedRoot", nil, 1000)
	s.UpsertActive("stoppedNested", []string{"stoppedRoot"}, 1000)
	s.UpsertActive("failedRoot", nil, 1000)
	s.UpsertActive("workingRoot", nil, 1000)

	s.MarkPollError("root", 2000)
	s.Stop("stoppedChild", 2000)
	s.MarkRemindFailed("failedChild", 2000)
	s.Stop("stoppedRoot", 2000)
	s.MarkRemindFailed("failedRoot", 2000)

	removed := s.RemoveFinished("")
	if removed != 3 { // root, stoppedRoot, failedRoot; tree children are dropped with their parent
		t.Fatalf("removed = %d, want 3", removed)
	}
	// Finished sessions are gone; live sessions survive, hoisted to the root level.
	for _, id := range []string{"root", "stoppedChild", "failedChild", "stoppedRoot", "failedRoot"} {
		if _, ok := s.Find(id); ok {
			t.Fatalf("%s survived RemoveFinished", id)
		}
	}
	for _, id := range []string{"workingChild", "stoppedNested", "workingRoot"} {
		if _, ok := s.Find(id); !ok {
			t.Fatalf("%s was cleared by RemoveFinished", id)
		}
	}
	// The hoisted children lost their dead parent and stand alone.
	rc, _ := s.Find("workingChild")
	if rc.Parent != nil {
		t.Fatalf("workingChild still attached to removed parent: %+v", rc)
	}
	sn, _ := s.Find("stoppedNested")
	if sn.Parent != nil {
		t.Fatalf("stoppedNested still attached to removed parent: %+v", sn)
	}
}

func TestRemoveFinishedAgentScopingKeepsOtherAgent(t *testing.T) {
	s := New(5, nil)
	s.UpsertActiveFor("agentA", "aRoot", nil, 1000)
	s.UpsertActiveFor("agentB", "bRoot", nil, 1000)
	s.Stop("bRoot", 2000)
	s.MarkDeleted("aRoot")

	removed := s.RemoveFinished("agentA")
	if removed != 1 {
		t.Fatalf("removed = %d, want 1", removed)
	}
	if _, ok := s.Find("bRoot"); !ok {
		t.Fatal("bRoot (stopped, other agent) was cleared")
	}
	if _, ok := s.Find("aRoot"); ok {
		t.Fatal("aRoot (deleted) survived")
	}
}

func TestRemoveAllForScopedToAgent(t *testing.T) {
	s := New(5, nil)
	s.UpsertActiveFor("agentA", "aRoot", nil, 1000)
	s.UpsertActive("aChild", []string{"aRoot"}, 1000)
	s.UpsertActiveFor("agentB", "bRoot", nil, 1000)
	s.UpsertActive("bChild", []string{"bRoot"}, 1000)
	// A stopped session is cleared too: RemoveAllFor drops data only.
	s.Stop("bChild", 2000)

	if got := s.RemoveAllFor("agentA"); got != 2 {
		t.Fatalf("removed = %d, want 2 (aRoot + aChild)", got)
	}
	for _, id := range []string{"aRoot", "aChild"} {
		if _, ok := s.Find(id); ok {
			t.Fatalf("%s survived RemoveAllFor(agentA)", id)
		}
	}
	for _, id := range []string{"bRoot", "bChild"} {
		if _, ok := s.Find(id); !ok {
			t.Fatalf("%s was cleared by RemoveAllFor(agentA)", id)
		}
	}

	if got := s.RemoveAllFor(""); got != 2 {
		t.Fatalf("removed(all) = %d, want 2", got)
	}
	if s.Len() != 0 {
		t.Fatalf("Len = %d, want 0", s.Len())
	}
}

func TestRemoveDropsSubtree(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("root", nil, 1000)
	s.UpsertActive("mid", []string{"root"}, 1000)
	s.UpsertActive("leaf", []string{"mid"}, 1000)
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
	s := New(5, nil)
	s.UpsertActive("r1", nil, 1000)
	s.UpsertActive("c1", []string{"r1"}, 1000)
	s.UpsertActive("c2", []string{"r1"}, 1000)
	s.UpsertActive("r2", nil, 1000)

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
	s := New(5, nil)
	s.UpsertActive("root", nil, 1000)
	s.UpsertActive("child", []string{"root"}, 1000)

	snap := s.Snapshot()
	// 平铺快照：按 ID 找到两行再改动，任何改动不得泄漏到活节点。
	var rootSnap, childSnap *Node
	for _, n := range snap {
		switch n.SessionID {
		case "root":
			rootSnap = n
		case "child":
			childSnap = n
		}
	}
	if rootSnap == nil || childSnap == nil {
		t.Fatal("flat snapshot missing rows")
	}
	rootSnap.SessionName = "mutated"
	childSnap.ReminderedCount = 99
	if rootSnap.Parent != nil || rootSnap.Children != nil {
		t.Fatal("clone rows must not carry parent/nested children")
	}

	live, _ := s.Find("root")
	if live.SessionName == "mutated" {
		t.Fatal("snapshot mutation leaked into live node")
	}
	leaf, _ := s.Find("child")
	if leaf.ReminderedCount != 0 {
		t.Fatal("snapshot child mutation leaked into live node")
	}
}

func TestSetDefaultQuietAndSetLookupQuiet(t *testing.T) {
	// 新设计：入表默认阈值为空；每会话显式覆盖仍生效。
	s := New(5, nil)
	if n := s.UpsertActive("a", nil, 1000); n.QuietSeconds != 0 {
		t.Fatalf("QuietSeconds = %d, want 0 (空，由画布常量填写)", n.QuietSeconds)
	}
	s.SetLookupQuiet(func(id string) (int, bool) { return 7, id == "b" })
	if n := s.UpsertActive("b", nil, 1000); n.QuietSeconds != 7 {
		t.Fatalf("QuietSeconds = %d, want 7", n.QuietSeconds)
	}
	s.SetLookupQuiet(nil)
	if _, ok := s.LookupQuiet("b"); ok {
		t.Fatal("lookup should be cleared")
	}
}

func TestConcurrentAccessIsRaceFree(t *testing.T) {
	s := New(5, nil)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				s.UpsertActive("a", nil, 1000)
				s.UpsertActive("b", []string{"a"}, 1000)
				s.MarkPollResult("b", true, 100)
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

func TestStopMarksNode(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.Stop("a", 2000)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after Stop")
	}
	if n.EndAt != 2000 {
		t.Fatalf("EndAt = %d, want 2000", n.EndAt)
	}
	s.Stop("ghost", 2000) // no-op, must not panic or create
	if s.Len() != 1 {
		t.Fatalf("Len = %d, want 1", s.Len())
	}
}

func TestUpsertActivePreservesStopByDefault(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.Stop("a", 2000)
	s.UpsertActive("a", nil, 2001)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after activity")
	}
	if n.EndAt != 2000 {
		t.Fatalf("EndAt = %d, want 2000", n.EndAt)
	}
}

func TestUpsertActivePreservesStopAfterHoldWindow(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.Stop("a", 2000)
	s.UpsertActive("a", nil, 3000)
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after activity")
	}
	if n.EndAt != 2000 {
		t.Fatalf("EndAt = %d, want 2000", n.EndAt)
	}
}

func TestUpsertActiveHoldsStopWithinWindow(t *testing.T) {
	s := New(5, nil)
	s.SetStopHoldSec(10)
	s.UpsertActive("a", nil, 1000)
	s.Stop("a", 2000)
	n := s.UpsertActive("a", nil, 2005) // 5s after stop, inside hold
	if n.EndAt != 2000 {
		t.Fatalf("EndAt = %d, want 2000 (held inside window)", n.EndAt)
	}
	// Activity time still refreshes so idle timing stays correct.
	if n.LastValidAt != 2005 {
		t.Fatalf("lastValidAt = %d, want 2005", n.LastValidAt)
	}
	n.ReminderedCount = 3
	s.UpsertActive("a", nil, 2007)
	got, _ := s.Find("a")
	if got.ReminderedCount != 3 {
		t.Fatalf("ReminderedCount = %d, want preserved 3 (activity no longer resets it)", got.ReminderedCount)
	}
	if got.EndAt != 2000 {
		t.Fatalf("EndAt = %d, want 2000 (still held)", got.EndAt)
	}
}

func TestUpsertActiveRevivesAfterStopWindow(t *testing.T) {
	s := New(5, nil)
	s.SetStopHoldSec(10)
	s.UpsertActive("a", nil, 1000)
	s.Stop("a", 2000)
	s.UpsertActive("a", nil, 2010) // exactly at window expiry
	n, ok := s.Find("a")
	if !ok {
		t.Fatal("node missing after revive")
	}
	if n.EndAt != 2000 {
		t.Fatalf("EndAt = %d, want 2000 (assistant activity must not revive)", n.EndAt)
	}
}

func TestStopDoesNotOverwriteSickReason(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 3000 })
	s.UpsertActive("S1", nil, 1000)
	s.MarkSick("S1", 2000)

	s.Stop("S1", 2100)
	n, ok := s.Find("S1")
	if !ok {
		t.Fatal("sick node missing after stop")
	}
	if n.EndAt != 2000 {
		t.Fatalf("stop after sick must keep the sick reason: endAt=%d, want 2000", n.EndAt)
	}
}

func TestStopBeforeSickThenMarkSickUpgradesReason(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 3000 })
	s.UpsertActive("S1", nil, 1000)
	s.Stop("S1", 1500)

	s.MarkSick("S1", 2000)
	n, ok := s.Find("S1")
	if !ok {
		t.Fatal("node missing after MarkSick")
	}
	if n.EndAt != 2000 {
		t.Fatalf("MarkSick after stop must upgrade the reason: endAt=%d, want 2000", n.EndAt)
	}
}

func TestMarkSickRetainsNodeAndReviveClearsState(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 3000 })
	s.UpsertActive("S1", nil, 1000)
	s.IncReminderedCount("S1")

	s.MarkSick("S1", 2000)
	n, ok := s.Find("S1")
	if !ok || n.EndAt != 2000 {
		t.Fatalf("sick node missing or EndAt=%d, want 2000", n.EndAt)
	}
	if n.ReminderedCount != 1 {
		t.Fatalf("sick node reminderedCount=%d, want preserved 1", n.ReminderedCount)
	}

	s.Revive("S1")
	n, _ = s.Find("S1")
	if n.EndAt != 0 {
		t.Fatalf("revive must clear the terminal timestamp: endAt=%d, want 0", n.EndAt)
	}
	// Revive does NOT reset the reminder count — ResetReminder does.
	if n.ReminderedCount != 1 {
		t.Fatalf("revived node reminderedCount=%d, want preserved 1", n.ReminderedCount)
	}

	s.ResetReminder("S1")
	n, _ = s.Find("S1")
	if n.ReminderedCount != 0 {
		t.Fatalf("after ResetReminder reminderedCount=%d, want 0", n.ReminderedCount)
	}
}

func TestMarkRemindFailedIsStoppedSubstate(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 3000 })
	s.UpsertActive("S1", nil, 1000)

	s.MarkRemindFailed("S1", 2000)
	n, ok := s.Find("S1")
	if !ok {
		t.Fatal("remind-failed node missing")
	}
	if n.State != StateRemindFailed || n.EndAt != 2000 {
		t.Fatalf("remind-failed = state:%s endAt:%d, want remind_failed/2000",
			n.State, n.EndAt)
	}

	s.Revive("S1")
	n, _ = s.Find("S1")
	if n.State != StateWorking || n.EndAt != 0 {
		t.Fatalf("revive after remind-failed = state:%s endAt:%d, want working/0",
			n.State, n.EndAt)
	}
}

func TestSnapshotExposesEndAt(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.Stop("a", 2000)
	roots := s.Snapshot()
	if len(roots) != 1 || roots[0].EndAt != 2000 {
		t.Fatalf("snapshot does not carry the terminal timestamp: %+v", roots)
	}
}

func TestMarkPollResultDeletesOnlyConfirmedNotFound(t *testing.T) {
	// A single not_found no longer deletes — it takes 3 consecutive
	// not_found polls spanning at least 3 seconds. The defensive coverage
	// lives in TestMarkPollResultNotFoundDebounce; this test now verifies
	// the recovery path (deleted → ok revives, activity revives).
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 2000 })
	s.UpsertActive("a", nil, 1000)

	// First not_found alone must NOT delete the session.
	s.MarkPollResult("a", false, 100)
	n, _ := s.Find("a")
	if n.State == StateDeleted {
		t.Fatalf("first not_found marked deleted: %+v", n)
	}
	if n.LastValidAt != 1000 {
		t.Fatalf("lastValidAt = %d, want unchanged 1000", n.LastValidAt)
	}

	// Force deletion via the explicit API, then verify the recovery paths.
	s.MarkDeleted("a")
	s.MarkPollResult("a", true, 100)
	n, _ = s.Find("a")
	if n.State != StateWorking || n.LastValidAt != 1000 {
		t.Fatalf("successful poll did not recover deleted session: %+v", n)
	}

	s.MarkDeleted("a")
	s.UpsertActive("a", nil, 3000)
	n, _ = s.Find("a")
	if n.State != StateWorking || n.LastValidAt != 3000 {
		t.Fatalf("activity must revive deleted session: %+v", n)
	}
}

func TestMarkPollResultRecoversErrorAndSickButPreservesStoppedAndSubsession(t *testing.T) {
	s := New(5, nil)
	for _, id := range []string{"error", "sick", "stopped", "subsession"} {
		s.UpsertActive(id, nil, 1000)
	}
	s.MarkInactivityError("error")
	s.MarkSick("sick", 1100)
	s.Stop("stopped", 1100)
	s.UpsertActive("child", []string{"subsession"}, 1000)
	s.RecomputeFrozen()

	for _, id := range []string{"error", "sick", "stopped", "subsession"} {
		s.MarkPollResult(id, true, 100)
	}

	for _, id := range []string{"error", "sick"} {
		n, _ := s.Find(id)
		if n.State != StateWorking {
			t.Fatalf("%s state=%q, want working", id, n.State)
		}
	}
	for _, id := range []string{"stopped", "subsession"} {
		n, _ := s.Find(id)
		want := StateStopped
		if id == "subsession" {
			want = StateSubsessionWorking
		}
		if n.State != want {
			t.Fatalf("%s state=%q, want %q", id, n.State, want)
		}
	}
}

func TestUpsertActiveForRecordsAgent(t *testing.T) {
	s := New(5, nil)
	s.UpsertActiveFor("openclaw", "s1", nil, 1000)
	n, _ := s.Find("s1")
	if n == nil || n.Agent != "openclaw" {
		t.Fatalf("agent not recorded: %+v", n)
	}
}

func TestUpsertActiveForHostRecordsHostAndKeepsFirst(t *testing.T) {
	s := New(5, nil)
	s.UpsertActiveForHost("opencode", "host-a", "s1", nil, 1000)
	n, _ := s.Find("s1")
	if n == nil || n.HostID != "host-a" {
		t.Fatalf("host not recorded: %+v", n)
	}
	// A second report from another host must not overwrite the first host.
	s.UpsertActiveForHost("opencode", "host-b", "s1", nil, 2000)
	n, _ = s.Find("s1")
	if n.HostID != "host-a" {
		t.Fatalf("host overwritten: %+v", n)
	}
	// Ancestors created along the way also get the host.
	s.UpsertActiveForHost("opencode", "host-a", "child", []string{"root"}, 3000)
	r, _ := s.Find("root")
	if r == nil || r.HostID != "host-a" {
		t.Fatalf("ancestor host not recorded: %+v", r)
	}
	// The plain variant never stamps a host.
	s.UpsertActiveFor("opencode", "s2", nil, 1000)
	n2, _ := s.Find("s2")
	if n2.HostID != "" {
		t.Fatalf("plain upsert stamped host: %+v", n2)
	}
}

func TestHostSurvivesSaveLoad(t *testing.T) {
	s := New(5, nil)
	s.UpsertActiveForHost("opencode", "host-a", "s1", nil, 1000)
	path := t.TempDir() + "/sheet.json"
	if err := s.Save(path); err != nil {
		t.Fatalf("save: %v", err)
	}
	s2 := New(5, nil)
	if err := s2.LoadInto(path); err != nil {
		t.Fatalf("load: %v", err)
	}
	n, _ := s2.Find("s1")
	if n == nil || n.HostID != "host-a" {
		t.Fatalf("host lost across persist: %+v", n)
	}
}

func TestUpsertActiveRevivesDeletedSession(t *testing.T) {
	// Given — a session previously marked deleted (e.g. by another eye's
	// reconcile) that the user is now actively using again.
	s := New(5, nil)
	s.UpsertActiveFor("opencode", "x", nil, 1000)
	s.MarkDeleted("x")

	// When — fresh activity arrives for it.
	s.UpsertActiveFor("opencode", "x", nil, 2000)

	// Then — the activity revives the session instead of being ignored.
	n, _ := s.Find("x")
	if n.State != StateWorking || n.LastValidAt != 2000 {
		t.Fatalf("revived session = state:%q lastValidAt:%d, want working:2000", n.State, n.LastValidAt)
	}
}

func TestEnsureForRevivesErrorAndDeletedWithoutTouchingClock(t *testing.T) {
	// Given — an error session (poll timeout) and a deleted session, both with
	// a clock anchored at 1000.
	s := New(5, nil)
	s.UpsertActiveFor("opencode", "err", nil, 1000)
	s.MarkInactivityError("err")
	s.UpsertActiveFor("opencode", "del", nil, 1000)
	s.MarkDeleted("del")
	s.UpsertActiveFor("opencode", "stopped", nil, 1000)
	s.Stop("stopped", 1100)

	// When — agent-side activity (output/tool) arrives, which must not be
	// treated as user activity (clock untouched).
	for _, id := range []string{"err", "del", "stopped"} {
		s.EnsureFor("opencode", id, nil, 2000)
	}

	// Then — terminal-looking states are cleared (the agent is clearly
	// working) while the activity clock and stop survive.
	err, _ := s.Find("err")
	if err.State != StateWorking || err.LastValidAt != 1000 {
		t.Fatalf("error session = state:%q lastValidAt:%d, want working:1000", err.State, err.LastValidAt)
	}
	del, _ := s.Find("del")
	if del.State != StateWorking {
		t.Fatalf("deleted session state = %q, want working", del.State)
	}
	stopped, _ := s.Find("stopped")
	if stopped.State != StateStopped {
		t.Fatalf("stopped session state = %q, want stopped (only user messages revive)", stopped.State)
	}
}

func TestSnapshotForAgentFiltersTrees(t *testing.T) {
	s := New(5, nil)
	s.UpsertActiveFor("opencode", "oc-root", nil, 1000)
	s.UpsertActiveFor("opencode", "oc-child", []string{"oc-root"}, 1001)
	s.UpsertActiveFor("openclaw", "cl-root", nil, 1002)
	s.UpsertActiveFor("openclaw", "cl-child", []string{"cl-root"}, 1003)

	// 平铺快照：每个 agent 的快照里只有自己的节点，父子关系在 childSessionID。
	ids := func(nodes []*Node) []string {
		out := make([]string, 0, len(nodes))
		for _, n := range nodes {
			out = append(out, n.SessionID)
		}
		return out
	}
	ocIDs := ids(s.SnapshotForAgent("opencode"))
	if len(ocIDs) != 2 {
		t.Fatalf("opencode snapshot wrong: %v", ocIDs)
	}
	contains := func(list []string, id string) bool {
		for _, x := range list {
			if x == id {
				return true
			}
		}
		return false
	}
	if !contains(ocIDs, "oc-root") || !contains(ocIDs, "oc-child") {
		t.Fatalf("opencode snapshot missing members: %v", ocIDs)
	}
	if sn := s.SnapshotForAgent("openclaw"); len(sn) != 2 {
		t.Fatalf("openclaw snapshot wrong: %v", ids(sn))
	}
}

// TestRecomputeFrozenMarksWorkingParent asserts that a parent with a direct
// Normal child is marked Frozen, and a root with no children is left
// unfrozen so its idle clock keeps ticking.
func TestRecomputeFrozenMarksWorkingParent(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1100)

	s.RecomputeFrozen()

	parent, _ := s.Find("parent")
	child, _ := s.Find("child")
	if !parent.Frozen {
		t.Fatalf("parent with working child must be frozen, got Frozen=%v", parent.Frozen)
	}
	if child.Frozen {
		t.Fatalf("child has no children and must not be frozen, got Frozen=%v", child.Frozen)
	}
}

// TestRecomputeFrozenUnfreezesWhenChildrenLeave asserts the parent becomes
// unfrozen once every direct child has been removed from the activity
// stream, so the poller resumes ticking its idle clock.
func TestRecomputeFrozenUnfreezesWhenChildrenLeave(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1100)

	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if !parent.Frozen {
		t.Fatal("parent should be frozen while child is alive")
	}

	s.Remove("child")
	s.RecomputeFrozen()
	parent, _ = s.Find("parent")
	if parent.Frozen {
		t.Fatalf("parent should unfreeze after child removed, got Frozen=%v", parent.Frozen)
	}
}

// TestRecomputeFrozenIgnoresDeadChildren asserts a stopped child does not
// keep its parent frozen: the parent has to wait on a child that is still
// active, not one that has already been stopped.
func TestRecomputeFrozenIgnoresDeadChildren(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1000)

	s.Stop("child", 1200)

	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if parent.Frozen {
		t.Fatalf("stopped child must not freeze parent, got Frozen=%v", parent.Frozen)
	}
}

// TestRecomputeFrozenIgnoresSickChildren asserts a child marked sick (the
// abnormal counterpart of stopped) no longer counts as live, so the parent
// unfreezes and resumes its normal lifecycle instead of waiting forever on a
// child whose reminder sends can never be delivered.
func TestRecomputeFrozenIgnoresSickChildren(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1100)

	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if !parent.Frozen {
		t.Fatal("precondition: parent must be frozen while child is alive")
	}

	s.MarkSick("child", 1200)
	s.RecomputeFrozen()

	parent, _ = s.Find("parent")
	if parent.Frozen {
		t.Fatalf("sick child must not freeze parent, got Frozen=%v", parent.Frozen)
	}
	if parent.State == StateSubsessionWorking {
		t.Fatalf("parent state = %s, want back to %s after child went sick", parent.State, StateWorking)
	}
}

// TestUpsertActiveLeavesFrozenParentUntouched asserts a child event stops
// at the first frozen ancestor instead of walking all the way up to the
// root, so a parent that is already waiting on its children does not get
// its idle clock reset by their activity.
func TestUpsertActiveLeavesFrozenParentUntouched(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1100)

	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if !parent.Frozen {
		t.Fatal("precondition: parent must be frozen")
	}
	// Rewind the parent so we can detect that the active event would
	// otherwise have reset its clock.
	parent.LastValidAt = 500
	parent.ReminderedCount = 7

	s.UpsertActive("grandchild", []string{"child"}, 2000)

	if parent.LastValidAt != 500 {
		t.Fatalf("frozen parent LastValidAt = %d, want 500 (untouched)", parent.LastValidAt)
	}
	if parent.ReminderedCount != 7 {
		t.Fatalf("frozen parent reminderedCount = %d, want preserved 7", parent.ReminderedCount)
	}
}

// TestRecomputeFrozenRescuesStoppedParentWithWorkingChild asserts that a
// parent which called boss_stop while delegating to a still-working child
// is promoted back to subsession_working on the next cycle. RecomputeFrozen
// reads only the current state — the original EndAt is kept for when
// the sub-tasks finish and the parent eventually reverts to working, at
// which point the original eviction timer resumes.
func TestRecomputeFrozenRescuesStoppedParentWithWorkingChild(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1001)

	s.Stop("parent", 1100)
	parent, _ := s.Find("parent")
	if parent.State != StateStopped {
		t.Fatalf("precondition: parent state = %q, want %q", parent.State, StateStopped)
	}

	s.RecomputeFrozen()

	parent, _ = s.Find("parent")
	if parent.State != StateSubsessionWorking {
		t.Fatalf("parent state = %q, want %q (rescued by live child)",
			parent.State, StateSubsessionWorking)
	}
}

// TestRecomputeFrozenRescuesSickParentWithWorkingChild mirrors the stopped
// rescue for the abnormal-stop case (reminder cap reached).
func TestRecomputeFrozenRescuesSickParentWithWorkingChild(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1001)

	s.MarkSick("parent", 1100)
	parent, _ := s.Find("parent")
	if parent.State != StateSick {
		t.Fatalf("precondition: parent state = %q, want %q", parent.State, StateSick)
	}

	s.RecomputeFrozen()

	parent, _ = s.Find("parent")
	if parent.State != StateSubsessionWorking {
		t.Fatalf("parent state = %q, want %q (rescued by live child)",
			parent.State, StateSubsessionWorking)
	}
}

// TestRecomputeFrozenCountsSubsessionWorkingChildAsLive asserts that a
// child in subsession_working state keeps its parent alive too, so the
// rescue cascades through a chain of sub-agents in a single cycle.
func TestRecomputeFrozenCountsSubsessionWorkingChildAsLive(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("grandparent", nil, 1000)
	s.UpsertActive("parent", []string{"grandparent"}, 1001)
	s.UpsertActive("child", []string{"parent"}, 1002)

	s.RecomputeFrozen()

	grandparent, _ := s.Find("grandparent")
	parent, _ := s.Find("parent")
	if grandparent.State != StateSubsessionWorking {
		t.Fatalf("grandparent state = %q, want %q (cascade via parent)",
			grandparent.State, StateSubsessionWorking)
	}
	if parent.State != StateSubsessionWorking {
		t.Fatalf("parent state = %q, want %q", parent.State, StateSubsessionWorking)
	}
}

// TestRecomputeFrozenDoesNotRescueTerminalParents asserts that deleted,
// archived, and error parents stay where they are even when they still
// have live children: those states are terminal.
func TestRecomputeFrozenDoesNotRescueTerminalParents(t *testing.T) {
	s := New(5, nil)

	s.UpsertActive("delParent", nil, 1000)
	s.UpsertActive("delChild", []string{"delParent"}, 1001)
	s.MarkDeleted("delParent")
	s.RecomputeFrozen()
	del, _ := s.Find("delParent")
	if del.State != StateDeleted {
		t.Fatalf("deleted parent state = %q, want %q", del.State, StateDeleted)
	}

	s.UpsertActive("archParent", nil, 1000)
	s.UpsertActive("archChild", []string{"archParent"}, 1001)
	s.MarkArchived("archParent")
	s.RecomputeFrozen()
	arch, _ := s.Find("archParent")
	if arch.State != StateArchived {
		t.Fatalf("archived parent state = %q, want %q", arch.State, StateArchived)
	}

	s.UpsertActive("errParent", nil, 1000)
	s.UpsertActive("errChild", []string{"errParent"}, 1001)
	s.MarkInactivityError("errParent")
	s.RecomputeFrozen()
	er, _ := s.Find("errParent")
	if er.State != StateError {
		t.Fatalf("error parent state = %q, want %q", er.State, StateError)
	}
}

// TestRecomputeFrozenDemotesSubsessionWorkingWithNoLiveChild asserts the
// inverse: once the last live child leaves, a subsession_working parent
// reverts to working rather than staying frozen.
func TestRecomputeFrozenDemotesSubsessionWorkingWithNoLiveChild(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1001)

	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if parent.State != StateSubsessionWorking {
		t.Fatalf("precondition: parent state = %q, want %q", parent.State, StateSubsessionWorking)
	}

	s.Stop("child", 1100)
	s.RecomputeFrozen()

	parent, _ = s.Find("parent")
	if parent.State != StateWorking {
		t.Fatalf("parent state = %q, want %q after child stopped",
			parent.State, StateWorking)
	}
}

// TestRecomputeFrozenRescuesRemindFailedParentWithWorkingChild mirrors the
// stopped/sick rescue for the remind-failed substate: a parent whose reminder
// sends failed while a child is still working is still promoted.
func TestRecomputeFrozenRescuesRemindFailedParentWithWorkingChild(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1001)

	s.MarkRemindFailed("parent", 1100)
	parent, _ := s.Find("parent")
	if parent.State != StateRemindFailed {
		t.Fatalf("precondition: parent state = %q, want %q", parent.State, StateRemindFailed)
	}

	s.RecomputeFrozen()

	parent, _ = s.Find("parent")
	if parent.State != StateSubsessionWorking {
		t.Fatalf("parent state = %q, want %q (rescued by live child)",
			parent.State, StateSubsessionWorking)
	}
}

// TestRecomputeFrozenKeepsParentWhileAnyDirectChildLives covers multiple
// direct children: one stopped child must not revert the promotion while a
// sibling is still live; only when the last live child stops does the parent
// fall back to working.
func TestRecomputeFrozenKeepsParentWhileAnyDirectChildLives(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("stoppedChild", []string{"parent"}, 1001)
	s.UpsertActive("liveChild", []string{"parent"}, 1002)

	s.Stop("stoppedChild", 1100)
	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if parent.State != StateSubsessionWorking {
		t.Fatalf("parent state = %q, want %q while one child still lives",
			parent.State, StateSubsessionWorking)
	}
	if !parent.Frozen {
		t.Fatal("parent with a live direct child must be frozen")
	}

	s.Stop("liveChild", 1200)
	s.RecomputeFrozen()
	parent, _ = s.Find("parent")
	if parent.State != StateWorking {
		t.Fatalf("parent state = %q, want %q after the last live child stopped",
			parent.State, StateWorking)
	}
	if parent.Frozen {
		t.Fatal("parent with no live direct child must not be frozen")
	}
}

// TestRecomputeFrozenAttrsLeavesStateToCanvas asserts the canvas-takeover
// variant: Frozen is recomputed exactly like RecomputeFrozen, but State is
// never promoted nor demoted — the canvas node flow owns that decision.
func TestRecomputeFrozenAttrsLeavesStateToCanvas(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1001)

	// Promotion must not happen: a working parent with a live child keeps its
	// canvas-decided state while still being marked Frozen.
	s.RecomputeFrozenAttrs()
	parent, _ := s.Find("parent")
	if parent.State != StateWorking {
		t.Fatalf("attrs-only promoted parent state to %q, want %q",
			parent.State, StateWorking)
	}
	if !parent.Frozen {
		t.Fatal("attrs-only must still mark a parent with a live child Frozen")
	}

	// Demotion must not happen either: a subsession_working parent whose child
	// stopped keeps the canvas-decided state.
	s.Stop("child", 1100)
	parent.State = StateSubsessionWorking
	s.RecomputeFrozenAttrs()
	parent, _ = s.Find("parent")
	if parent.State != StateSubsessionWorking {
		t.Fatalf("attrs-only demoted parent state to %q, want %q",
			parent.State, StateSubsessionWorking)
	}
	if parent.Frozen {
		t.Fatal("attrs-only must clear Frozen once no live child remains")
	}
}

// TestSetHierarchyAttachesParentAndArbitratesByUpdatedAt covers the upward
// hierarchy input: it attaches the child, records UpdatedAt, ignores a stale
// claim and lets a newer one win.
func TestSetHierarchyAttachesParentAndArbitratesByUpdatedAt(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 9000 })
	s.UpsertActive("child", nil, 1000)
	s.UpsertActive("p1", nil, 1000)
	s.UpsertActive("p2", nil, 1000)

	s.SetHierarchy("child", "p1", 2000)
	child, _ := s.Find("child")
	if child.ParentSessionID != "p1" || child.Parent == nil || child.Parent.SessionID != "p1" {
		t.Fatalf("child not attached to p1: %+v", child)
	}
	if child.UpdatedAt != 2000 {
		t.Fatalf("UpdatedAt = %d, want 2000", child.UpdatedAt)
	}
	// A stale claim (older UpdatedAt) must not re-parent.
	s.SetHierarchy("child", "p2", 1500)
	if child.Parent == nil || child.Parent.SessionID != "p1" {
		t.Fatalf("stale claim re-parented child: %+v", child.Parent)
	}
	// A newer claim wins.
	s.SetHierarchy("child", "p2", 3000)
	if child.Parent == nil || child.Parent.SessionID != "p2" {
		t.Fatalf("newer claim did not re-parent: %+v", child.Parent)
	}
	if child.UpdatedAt != 3000 {
		t.Fatalf("UpdatedAt = %d, want 3000", child.UpdatedAt)
	}
	// Parent materialized on demand when the parent has not reported yet.
	s.UpsertActive("orphan", nil, 1000)
	s.SetHierarchy("orphan", "ghost", 100)
	ghost, ok := s.Find("ghost")
	if !ok {
		t.Fatal("ghost parent not materialized")
	}
	orphan, _ := s.Find("orphan")
	if orphan.Parent != ghost {
		t.Fatalf("orphan not attached to materialized parent")
	}
}

// TestSetHierarchyGuardsCycles ensures a parent/child claim pair that would
// form a cycle is refused.
func TestSetHierarchyGuardsCycles(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.UpsertActive("b", nil, 1000)
	s.SetHierarchy("b", "a", 2000)
	s.SetHierarchy("a", "b", 3000) // would close a cycle
	a, _ := s.Find("a")
	steps := 0
	for cur := a; cur != nil; cur = cur.Parent {
		steps++
		if steps > 5 {
			t.Fatal("cycle detected via Parent pointers")
		}
	}
}

// TestSaveLoadPersistsParentSessionID asserts the upward link and its
// UpdatedAt survive a save/load round trip and rebuild the pointer tree.
func TestSaveLoadPersistsParentSessionID(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/sheet.json"
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 9000 })
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", nil, 1000)
	s.SetHierarchy("child", "parent", 7777)
	if err := s.Save(path); err != nil {
		t.Fatal(err)
	}

	s2 := New(5, nil)
	if err := s2.LoadInto(path); err != nil {
		t.Fatal(err)
	}
	child, ok := s2.Find("child")
	if !ok {
		t.Fatal("child missing after load")
	}
	if child.Parent == nil || child.Parent.SessionID != "parent" {
		t.Fatalf("child parent not rebuilt from parentSessionID: %+v", child.Parent)
	}
	if child.ParentSessionID != "parent" || child.UpdatedAt != 7777 {
		t.Fatalf("hierarchy inputs not restored: parentSessionID=%q updatedAt=%d",
			child.ParentSessionID, child.UpdatedAt)
	}
	parent, _ := s2.Find("parent")
	if parent.ChildSessionID != "" {
		t.Fatalf("parent childSessionID = %q, want empty (never synthesized from the child's link)", parent.ChildSessionID)
	}
}

// TestUpdateEyeIDRecordsLatestReporter pins the owner-eye column: UpdateEyeID
// stores the reporting eye and EyeIDOf reads it back, the latest reporter wins,
// and an empty eyeID or an unknown session never mutates the sheet.
func TestUpdateEyeIDRecordsLatestReporter(t *testing.T) {
	// Given — one live session with its first recorded owner eye.
	s := New(5, nil)
	s.UpsertActive("S1", nil, 1000)
	s.UpdateEyeID("S1", "h1_100_500")

	// Then — the value is stored and readable.
	if got := s.EyeIDOf("S1"); got != "h1_100_500" {
		t.Fatalf("EyeIDOf after update = %q, want %q", got, "h1_100_500")
	}

	cases := []struct {
		name  string
		id    string
		eyeID string
		want  string
	}{
		{name: "latest reporter wins", id: "S1", eyeID: "h1_200_700", want: "h1_200_700"},
		{name: "empty eyeID ignored", id: "S1", eyeID: "", want: "h1_200_700"},
		{name: "unknown session is a no-op", id: "missing", eyeID: "h2_300_800", want: ""},
	}
	for _, tc := range cases {
		// When
		s.UpdateEyeID(tc.id, tc.eyeID)

		// Then
		if got := s.EyeIDOf(tc.id); got != tc.want {
			t.Errorf("%s: EyeIDOf(%q) = %q, want %q", tc.name, tc.id, got, tc.want)
		}
	}
	if _, ok := s.Find("missing"); ok {
		t.Fatal("UpdateEyeID created a node for an unknown session")
	}
}

// RewriteState：启动迁移把退役的 error 状态折成 system_error，幂等。
func TestRewriteStateFoldsLegacyErrorToken(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("a", nil, 1000)
	s.UpsertActive("b", nil, 1000)
	a, _ := s.Find("a")
	a.State = "error"
	if got := s.RewriteState("error", StateError); got != 1 {
		t.Fatalf("rewrote %d rows, want 1", got)
	}
	if a.State != StateError {
		t.Fatalf("state = %q, want %q", a.State, StateError)
	}
	b, _ := s.Find("b")
	if b.State == "error" {
		t.Fatalf("row b mutated unexpectedly")
	}
	if got := s.RewriteState("error", StateError); got != 0 {
		t.Fatalf("second pass rewrote %d rows, want 0", got)
	}
}
