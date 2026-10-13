package sheet

import (
	"os"
	"sync"
	"testing"
)

// fakeOverrides is a QuietLookup backed by a map.
type fakeOverrides map[string]int

func (f fakeOverrides) Lookup(id string) (int, bool) {
	v, ok := f[id]
	return v, ok
}

func TestEnsureNodeForHostCreatesRootWithDefaultQuiet(t *testing.T) {
	s := New(5, nil)
	n := s.EnsureNodeForHost("", "", "a", nil)
	if n == nil {
		t.Fatal("EnsureNodeForHost returned nil")
	}
	// 新设计：入表不再填默认静默阈值（空），由入口3 画布链用常量节点填写。
	if n.SessionID != "a" || n.QuietSeconds != 0 {
		t.Fatalf("unexpected node: %+v", n)
	}
	// Go 创建节点不写任何生命周期字段：状态/颜色/类别都归画布（1s 扫表链
	// 会给状态为空的行补上画布默认值），这里只剩出生时钟。
	if n.State != "" || n.StateClass != "" || n.StateColor != "" || n.LastValidAt <= 0 {
		t.Fatalf("lifecycle = state:%q class:%q color:%q lastValidAt:%d, want empty lifecycle fields with a born clock",
			n.State, n.StateClass, n.StateColor, n.LastValidAt)
	}
	if got := s.Len(); got != 1 {
		t.Fatalf("Len = %d, want 1", got)
	}
}

// TestNonWorkingNodeStaysOnSheetAndDoesNotFreezeParent: a terminal-classed
// child stays on the sheet and carries no liveness — its parent's Frozen flag
// (owned by the canvas) is not set by any Go-side reconciliation.
func TestNonWorkingNodeStaysOnSheetAndDoesNotFreezeParent(t *testing.T) {
	// Given
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 2000 })
	seedActive(s, "parent", nil, 1000)
	seedActive(s, "child", []string{"parent"}, 1000)
	writeState(s, "child", "deleted", StateClassTerminal, 0, 0)

	// Then
	parent, _ := s.Find("parent")
	if child, ok := s.Find("child"); !ok || child.State != "deleted" {
		t.Fatalf("deleted child must stay on the sheet: %+v", child)
	}
	if parent.Frozen {
		t.Fatal("deleted child must not freeze parent")
	}
}

func TestEnsureNodeForHostUsesOverride(t *testing.T) {
	s := New(5, fakeOverrides{"a": 60})
	n := s.EnsureNodeForHost("", "", "a", nil)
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

func TestEnsureNodeForHostBuildsParentAndPreservesReminderCount(t *testing.T) {
	s := New(5, nil)
	root := s.EnsureNodeForHost("", "", "root", nil)
	root.ReminderedCount = 5

	child := s.EnsureNodeForHost("", "", "child", []string{"root"})
	if child.Parent == nil || child.Parent.SessionID != "root" {
		t.Fatalf("child parent not wired: %+v", child.Parent)
	}
	if len(root.Children) != 1 {
		t.Fatalf("root children = %d, want 1", len(root.Children))
	}
	// The state-neutral observer does NOT reset the reminder episode;
	// ResetReminder is a separate action with its own trigger conditions.
	if root.ReminderedCount != 5 {
		t.Fatalf("ancestor ReminderedCount = %d, want preserved 5", root.ReminderedCount)
	}
}

func TestEnsureNodeForHostCreatesMissingParentAsRoot(t *testing.T) {
	s := New(5, nil)
	s.EnsureNodeForHost("", "", "child", []string{"ghost"})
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

func TestEnsureNodeForHostBuildsMultiLevelAncestorChain(t *testing.T) {
	s := New(5, nil)
	// No prior knowledge of root or mid: only the grandchild fires first.
	gc := s.EnsureNodeForHost("", "", "gc", []string{"root", "mid"})
	if gc == nil || gc.SessionID != "gc" {
		t.Fatalf("EnsureNodeForHost returned %+v", gc)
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
	// Every node created along the chain is born with an activity clock.
	for _, id := range []string{"root", "mid", "gc"} {
		n, ok := s.Find(id)
		if !ok {
			t.Fatalf("missing node %s", id)
		}
		if n.LastValidAt <= 0 {
			t.Fatalf("%s born without an activity clock: %+v", id, n)
		}
	}
}

func TestEnsureNodeForHostTruncatesAtSelfReference(t *testing.T) {
	s := New(5, nil)
	// A self-reference is a malformed payload: the chain is truncated there,
	// so "a" becomes a root and nothing after the self-reference is built.
	n := s.EnsureNodeForHost("", "", "a", []string{"a", "ghost"})
	if n.Parent != nil {
		t.Fatalf("self-reference leaked into parent chain: %+v", n.Parent)
	}
	if _, ok := s.Find("ghost"); ok {
		t.Fatal("ghost should not be created after a self-reference")
	}
}

func TestUpdateSessionNameAndIncRemindered(t *testing.T) {
	s := New(5, nil)
	seedActive(s, "a", nil, 1000)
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
	seedActive(s, "a", nil, 1000)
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
	seedActive(s, "a", nil, 1000)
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
	seedActive(s, "a", nil, 1000)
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
	seedActive(s, "a", nil, 1000)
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
	seedActive(s, "a", nil, 1000)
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
	seedActive(s, "root", nil, 1000)
	seedActive(s, "mid", []string{"root"}, 1000)
	seedActive(s, "leaf", []string{"mid"}, 1000)
	s.UpdateSessionName("root", "标题")
	s.UpdateProgress("root", intPtr(42), int64Ptr(3600))
	stopNode(s, "mid", 1100)
	if err := s.Save(path); err != nil {
		t.Fatal(err)
	}

	s2 := New(5, nil)
	if err := s2.LoadInto(path); err != nil {
		t.Fatal(err)
	}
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
	// The persisted state is restored verbatim: the built-in promotion was
	// deleted, the canvas owns state changes after load.
	if mid.State != "stopped" || mid.StateClass != StateClassTerminal {
		t.Fatalf("mid after load = state:%q class:%q, want the persisted %q/%q",
			mid.State, mid.StateClass, "stopped", StateClassTerminal)
	}
	// Frozen is restored as persisted (the canvas's 1s sweep recomputes it);
	// the load path no longer derives it from the tree.
	if mid.Frozen {
		t.Fatalf("load must restore Frozen verbatim (false), got true")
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
	seedActive(s, "a", nil, 1000)
	seedActive(s, "b", nil, 1000)
	if got := s.RemoveAll(); got != 2 {
		t.Fatalf("removed = %d, want 2", got)
	}
	if s.Len() != 0 {
		t.Fatalf("Len after RemoveAll = %d, want 0", s.Len())
	}
}

// The single cleanup action is state-agnostic: clear-all removes every node of
// the agent — running, waiting, stopped or remind-failed alike — because Center
// no longer classifies which states are "finished". Only the canvas's own
// terminal-grace eviction evicts rows on its own.
func TestRemoveAllForIgnoresLifecycleState(t *testing.T) {
	s := New(5, nil)
	// Running tree: a running root with a stopped child.
	seedActiveFor(s, "agentA", "runningRoot", nil, 1000)
	seedActive(s, "stoppedChild", []string{"runningRoot"}, 1000)
	stopNode(s, "stoppedChild", 2000)
	// Finished tree: a remind-failed root with a running child.
	seedActiveFor(s, "agentA", "failedRoot", nil, 1000)
	seedActive(s, "workingChild", []string{"failedRoot"}, 1000)
	writeState(s, "failedRoot", "remind_failed", StateClassTerminal, 2000, stopFreezeSec)

	if got := s.RemoveAllFor("agentA"); got != 4 {
		t.Fatalf("removed = %d, want 4 (running and finished rows alike)", got)
	}
	if s.Len() != 0 {
		t.Fatalf("Len = %d, want 0", s.Len())
	}
}

func TestRemoveAllForAgentScopingKeepsOtherAgent(t *testing.T) {
	s := New(5, nil)
	seedActiveFor(s, "agentA", "aRoot", nil, 1000)
	seedActiveFor(s, "agentB", "bRoot", nil, 1000)
	stopNode(s, "bRoot", 2000)
	writeState(s, "aRoot", "deleted", StateClassTerminal, 0, 0)

	removed := s.RemoveAllFor("agentA")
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
	seedActiveFor(s, "agentA", "aRoot", nil, 1000)
	seedActive(s, "aChild", []string{"aRoot"}, 1000)
	seedActiveFor(s, "agentB", "bRoot", nil, 1000)
	seedActive(s, "bChild", []string{"bRoot"}, 1000)
	// A stopped session is cleared too: RemoveAllFor drops data only.
	stopNode(s, "bChild", 2000)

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
	seedActive(s, "root", nil, 1000)
	seedActive(s, "mid", []string{"root"}, 1000)
	seedActive(s, "leaf", []string{"mid"}, 1000)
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
	seedActive(s, "r1", nil, 1000)
	seedActive(s, "c1", []string{"r1"}, 1000)
	seedActive(s, "c2", []string{"r1"}, 1000)
	seedActive(s, "r2", nil, 1000)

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
	seedActive(s, "root", nil, 1000)
	seedActive(s, "child", []string{"root"}, 1000)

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
	if n := seedActive(s, "a", nil, 1000); n.QuietSeconds != 0 {
		t.Fatalf("QuietSeconds = %d, want 0 (空，由画布常量填写)", n.QuietSeconds)
	}
	s.SetLookupQuiet(func(id string) (int, bool) { return 7, id == "b" })
	if n := seedActive(s, "b", nil, 1000); n.QuietSeconds != 7 {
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
				seedActive(s, "a", nil, 1000)
				seedActive(s, "b", []string{"a"}, 1000)
				stopNode(s, "b", 1000)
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

// TestSickRowIsClasslessAndKeepsReminderEpisode pins the reader side of the
// canvas sick 写入值 contract (the write itself lives on the canvas branch and
// is pinned end-to-end in internal/topologystore): a sick row has EndAt + the
// freezing countdown and no lifecycle class, so it is neither a live child nor
// remindable; the reminder episode survives until ResetReminder.
func TestSickRowIsClasslessAndKeepsReminderEpisode(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 3000 })
	seedActive(s, "S1", nil, 1000)
	s.IncReminderedCount("S1")

	writeState(s, "S1", "sick", "", 2000, stopFreezeSec)
	n, found := s.Find("S1")
	if !found || n.EndAt != 2000 {
		t.Fatalf("sick node missing or EndAt=%d, want 2000", n.EndAt)
	}
	if n.State != "sick" || n.StateClass != "" {
		t.Fatalf("sick = state:%q class:%q, want %q with no class", n.State, n.StateClass, "sick")
	}
	if n.Freezing != stopFreezeSec {
		t.Fatalf("Freezing = %d, want %d", n.Freezing, stopFreezeSec)
	}
	if n.ReminderedCount != 1 {
		t.Fatalf("sick node reminderedCount=%d, want preserved 1", n.ReminderedCount)
	}
	if n.IsLiveChild() {
		t.Fatal("sick must not count as a live child for its parent")
	}

	// The reminder episode is reset by ResetReminder alone (revival is the
	// canvas entry-1 chain's decision now).
	s.ResetReminder("S1")
	n, _ = s.Find("S1")
	if n.ReminderedCount != 0 {
		t.Fatalf("after ResetReminder reminderedCount=%d, want 0", n.ReminderedCount)
	}
}

func TestSnapshotExposesEndAt(t *testing.T) {
	s := New(5, nil)
	seedActive(s, "a", nil, 1000)
	stopNode(s, "a", 2000)
	roots := s.Snapshot()
	if len(roots) != 1 || roots[0].EndAt != 2000 {
		t.Fatalf("snapshot does not carry the terminal timestamp: %+v", roots)
	}
}

// TestDeletedRowKeepsNodeAndActivityStampsWithoutReviving pins the deleted
// row semantics (the write itself is the canvas deleted branch now): the node
// stays on the sheet and activity only stamps the clock — reviving a deleted
// session is the canvas entry-1 chain's decision.
func TestDeletedRowKeepsNodeAndActivityStampsWithoutReviving(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 2000 })
	seedActive(s, "a", nil, 1000)

	writeState(s, "a", "deleted", StateClassTerminal, 0, 0)
	n, _ := s.Find("a")
	if n.State != "deleted" || n.StateClass != StateClassTerminal {
		t.Fatalf("deleted = state:%q class:%q, want deleted/terminal", n.State, n.StateClass)
	}

	// Activity stamps the clock but does not revive by name: state revival
	// belongs to the canvas entry-1 chain.
	seedActive(s, "a", nil, 3000)
	n, _ = s.Find("a")
	if n.State != "deleted" || n.LastValidAt != 3000 {
		t.Fatalf("activity must stamp the clock without reviving the name: %+v", n)
	}
}

func TestEnsureNodeForHostRecordsAgent(t *testing.T) {
	s := New(5, nil)
	seedActiveFor(s, "claude", "s1", nil, 1000)
	n, _ := s.Find("s1")
	if n == nil || n.Agent != "claude" {
		t.Fatalf("agent not recorded: %+v", n)
	}
}

func TestEnsureNodeForHostRecordsHostAndKeepsFirst(t *testing.T) {
	s := New(5, nil)
	seedActiveForHost(s, "opencode", "host-a", "s1", nil, 1000)
	n, _ := s.Find("s1")
	if n == nil || n.HostID != "host-a" {
		t.Fatalf("host not recorded: %+v", n)
	}
	// A second report from another host must not overwrite the first host.
	seedActiveForHost(s, "opencode", "host-b", "s1", nil, 2000)
	n, _ = s.Find("s1")
	if n.HostID != "host-a" {
		t.Fatalf("host overwritten: %+v", n)
	}
	// Ancestors created along the way also get the host.
	seedActiveForHost(s, "opencode", "host-a", "child", []string{"root"}, 3000)
	r, _ := s.Find("root")
	if r == nil || r.HostID != "host-a" {
		t.Fatalf("ancestor host not recorded: %+v", r)
	}
	// The plain variant never stamps a host.
	seedActiveFor(s, "opencode", "s2", nil, 1000)
	n2, _ := s.Find("s2")
	if n2.HostID != "" {
		t.Fatalf("plain seed stamped host: %+v", n2)
	}
}

func TestHostSurvivesSaveLoad(t *testing.T) {
	s := New(5, nil)
	seedActiveForHost(s, "opencode", "host-a", "s1", nil, 1000)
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

func TestSnapshotForAgentFiltersTrees(t *testing.T) {
	s := New(5, nil)
	seedActiveFor(s, "opencode", "oc-root", nil, 1000)
	seedActiveFor(s, "opencode", "oc-child", []string{"oc-root"}, 1001)
	seedActiveFor(s, "claude", "cl-root", nil, 1002)
	seedActiveFor(s, "claude", "cl-child", []string{"cl-root"}, 1003)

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
	if sn := s.SnapshotForAgent("claude"); len(sn) != 2 {
		t.Fatalf("claude snapshot wrong: %v", ids(sn))
	}
}

// TestSetHierarchyAttachesParentAndArbitratesByUpdatedAt covers the upward
// hierarchy input: it attaches the child, records UpdatedAt, ignores a stale
// claim and lets a newer one win.
func TestSetHierarchyAttachesParentAndArbitratesByUpdatedAt(t *testing.T) {
	s := New(5, nil)
	s.SetNowFn(func() int64 { return 9000 })
	seedActive(s, "child", nil, 1000)
	seedActive(s, "p1", nil, 1000)
	seedActive(s, "p2", nil, 1000)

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
	// An unknown parent is never materialized: the child's upward link is
	// recorded but the child stays a root, so it counts as a main session
	// until the parent really reports.
	seedActive(s, "orphan", nil, 1000)
	s.SetHierarchy("orphan", "ghost", 100)
	if _, ok := s.Find("ghost"); ok {
		t.Fatal("unknown parent must not be materialized as a placeholder")
	}
	orphan, _ := s.Find("orphan")
	if orphan.Parent != nil || orphan.ParentSessionID != "ghost" {
		t.Fatalf("orphan should stay a root with the link recorded: parent=%v parentSessionID=%q",
			orphan.Parent, orphan.ParentSessionID)
	}
	if !s.IsRoot("orphan") {
		t.Fatal("orphan must count as a root while its parent is unknown")
	}
	// Once the parent really reports and the child's parent field is written
	// again, the child attaches under it.
	seedActive(s, "ghost", nil, 1000)
	s.SetHierarchy("orphan", "ghost", 200)
	ghost, ok := s.Find("ghost")
	if !ok {
		t.Fatal("ghost missing after it reported")
	}
	if orphan.Parent != ghost {
		t.Fatalf("orphan not attached after its parent reported: %v", orphan.Parent)
	}
	if s.IsRoot("orphan") {
		t.Fatal("attached orphan still counts as a root")
	}
}

// TestSetHierarchyGuardsCycles ensures a parent/child claim pair that would
// form a cycle is refused.
func TestSetHierarchyGuardsCycles(t *testing.T) {
	s := New(5, nil)
	seedActive(s, "a", nil, 1000)
	seedActive(s, "b", nil, 1000)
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
	seedActive(s, "parent", nil, 1000)
	seedActive(s, "child", nil, 1000)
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
	seedActive(s, "S1", nil, 1000)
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

// TestLoadIntoRestoresRowsVerbatim pins the load path after the migration
// shims were deleted: whatever a stored sheet carries is restored exactly as
// written — no state-name remapping (running / subsession_running / a wiped
// state are left alone), no class inference. Every `state` value belongs to
// the canvas, which rewrites the row with its own write values.
func TestLoadIntoRestoresRowsVerbatim(t *testing.T) {
	path := t.TempDir() + "/sheet.json"
	raw := `[
		{"sessionID":"running","state":"running"},
		{"sessionID":"sub_running","state":"subsession_running"},
		{"sessionID":"wiped","state":"","endAt":50},
		{"sessionID":"untouched","state":"working","stateClass":"terminal"}
	]`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	s := New(5, nil)
	if err := s.LoadInto(path); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(path); err != nil {
		t.Fatal(err)
	}
	s3 := New(5, nil)
	if err := s3.LoadInto(path); err != nil {
		t.Fatal(err)
	}
	s = s3
	cases := map[string]struct{ state, class string }{
		"running":     {"running", ""},
		"sub_running": {"subsession_running", ""},
		"wiped":       {"", ""},
		"untouched":   {"working", StateClassTerminal},
	}
	for id, want := range cases {
		n, ok := s.Find(id)
		if !ok {
			t.Fatalf("%s missing after load", id)
		}
		if n.State != want.state || n.StateClass != want.class {
			t.Fatalf("%s = state:%q class:%q, want the persisted %q/%q", id, n.State, n.StateClass, want.state, want.class)
		}
	}
}
