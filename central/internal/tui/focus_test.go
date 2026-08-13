package tui

import "testing"

// mkNavTarget builds a navTarget with a fixed screen rect.
func mkNavTarget(name string, x, y, w, h int) navTarget {
	var nt navTarget
	nt.name = name
	nt.rect.x, nt.rect.y, nt.rect.w, nt.rect.h = x, y, w, h
	return nt
}

// TestFindNearestUserScenario: moving left from the middle of the right column
// must pick the vertically aligned mid element, not the top one.
func TestFindNearestUserScenario(t *testing.T) {
	cur := mkNavTarget("cur", 100, 100, 40, 20) // center (120,110)
	targets := []navTarget{
		mkNavTarget("top", 10, 10, 30, 10),     // center (25,15)
		mkNavTarget("bottom", 10, 200, 30, 10), // center (25,205)
		mkNavTarget("mid", 10, 90, 30, 10),     // center (25,95), closest to cur vertically
	}
	idx := findNearest(&cur, targets, DirLeft)
	if idx != 2 {
		name := "none"
		if idx >= 0 {
			name = targets[idx].name
		}
		t.Fatalf("DirLeft from middle: got %d (%s), want 2 (mid)", idx, name)
	}
}

// TestFindNearestEqualDistPrefersOverlap: equally distant candidates are ranked
// by projection overlap on the perpendicular axis.
func TestFindNearestEqualDistPrefersOverlap(t *testing.T) {
	cur := mkNavTarget("cur", 100, 100, 40, 20) // y span [100,120], center (120,110)
	targets := []navTarget{
		mkNavTarget("aligned", 10, 95, 30, 10), // y [95,105]: overlap 5
		mkNavTarget("stray", 10, 10, 30, 10),   // y [10,20]:  overlap 0, same center-x distance
	}
	idx := findNearest(&cur, targets, DirLeft)
	if idx != 0 {
		t.Fatalf("DirLeft: got %d, want 0 (aligned, more overlap)", idx)
	}
}

// TestFindNearestSameOverlapAxisTiebreak: equal overlap is broken by center
// distance along the movement axis.
func TestFindNearestSameOverlapAxisTiebreak(t *testing.T) {
	cur := mkNavTarget("cur", 100, 100, 40, 20) // center x 120
	targets := []navTarget{
		mkNavTarget("far", 10, 80, 30, 40),  // y [80,120]: overlap 20, center x 25
		mkNavTarget("near", 40, 80, 30, 40), // y [80,120]: overlap 20, center x 55
	}
	idx := findNearest(&cur, targets, DirLeft)
	if idx != 1 {
		t.Fatalf("DirLeft: got %d, want 1 (near, same overlap, closer on x)", idx)
	}
}

// TestFindNearestZeroOverlapAxisTiebreak: with no perpendicular overlap at all,
// the candidate nearest on the movement axis wins.
func TestFindNearestZeroOverlapAxisTiebreak(t *testing.T) {
	cur := mkNavTarget("cur", 100, 100, 40, 20) // center x 120
	targets := []navTarget{
		mkNavTarget("far", 10, 10, 30, 10),  // overlap 0, center x 25
		mkNavTarget("near", 30, 10, 30, 10), // overlap 0, center x 45
	}
	idx := findNearest(&cur, targets, DirLeft)
	if idx != 1 {
		t.Fatalf("DirLeft: got %d, want 1 (near, no overlap, closest on x)", idx)
	}
}

// TestFindNearestDownPrefersXOverlap: Up/Down moves rank by x-axis overlap.
func TestFindNearestDownPrefersXOverlap(t *testing.T) {
	cur := mkNavTarget("cur", 100, 100, 40, 20) // x span [100,140], center y 110
	targets := []navTarget{
		mkNavTarget("left", 10, 200, 30, 10),   // center x 25: x-overlap 0
		mkNavTarget("below", 110, 200, 30, 10), // center x 125: x-overlap 30
	}
	idx := findNearest(&cur, targets, DirDown)
	if idx != 1 {
		t.Fatalf("DirDown: got %d, want 1 (below, more x-overlap)", idx)
	}
}

// TestFindNearestNoCandidates: returns -1 when nothing lies in the direction.
func TestFindNearestNoCandidates(t *testing.T) {
	cur := mkNavTarget("cur", 100, 100, 40, 20)
	targets := []navTarget{
		mkNavTarget("right", 200, 200, 30, 10), // center x 215 > 120
		mkNavTarget("below", 140, 300, 30, 10), // center x 155 > 120
	}
	if idx := findNearest(&cur, targets, DirLeft); idx != -1 {
		t.Fatalf("DirLeft: got %d, want -1", idx)
	}
	if idx := findNearest(&cur, targets, DirUp); idx != -1 {
		t.Fatalf("DirUp: got %d, want -1", idx)
	}
}

// TestFindNearestExcludesSelf: the current target is never its own result.
func TestFindNearestExcludesSelf(t *testing.T) {
	cur := mkNavTarget("cur", 100, 100, 40, 20)
	targets := []navTarget{
		cur,
		mkNavTarget("left", 10, 90, 30, 10),
	}
	idx := findNearest(&cur, targets, DirLeft)
	if idx != 1 {
		t.Fatalf("DirLeft: got %d, want 1 (left)", idx)
	}
}

// TestOverlap1D covers the interval-overlap helper.
func TestOverlap1D(t *testing.T) {
	cases := []struct {
		a0, a1, b0, b1, want int
	}{
		{0, 10, 4, 8, 4},   // contained
		{0, 10, 8, 20, 2},  // partial
		{10, 20, 0, 10, 0}, // touching edge
		{0, 10, 20, 30, 0}, // disjoint
		{0, 10, 0, 10, 10}, // identical
	}
	for i, c := range cases {
		if got := overlap1D(c.a0, c.a1, c.b0, c.b1); got != c.want {
			t.Errorf("case %d: overlap1D(%d,%d,%d,%d) = %d, want %d",
				i, c.a0, c.a1, c.b0, c.b1, got, c.want)
		}
	}
}
