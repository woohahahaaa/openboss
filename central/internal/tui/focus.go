package tui

import (
	"github.com/gdamore/tcell/v2"
	"github.com/rivo/tview"
)

// Dir is a navigation direction.
type Dir int

const (
	DirUp Dir = iota
	DirDown
	DirLeft
	DirRight
)

// navTarget is one focusable region with its screen rectangle.
type navTarget struct {
	name string
	rect struct{ x, y, w, h int }
	// prim is the tview.Primitive to focus; may be nil in tests.
	prim tview.Primitive
}

// registerNav adds a focusable component to the directional-navigation registry.
// The current screen rectangle is captured immediately; if the widget has not
// been laid out yet (all zero) it is refreshed lazily on the next navigation.
func (t *TUI) registerNav(name string, prim tview.Primitive) {
	nt := navTarget{name: name, prim: prim}
	if prim != nil {
		x, y, w, h := prim.GetRect()
		nt.rect.x, nt.rect.y, nt.rect.w, nt.rect.h = x, y, w, h
	}
	t.navTargets = append(t.navTargets, nt)
}

// refreshNavRects re-reads the current screen rectangle of every registered
// target so navigation uses up-to-date geometry.
func (t *TUI) refreshNavRects() {
	for i := range t.navTargets {
		if t.navTargets[i].prim == nil {
			continue
		}
		x, y, w, h := t.navTargets[i].prim.GetRect()
		t.navTargets[i].rect.x, t.navTargets[i].rect.y, t.navTargets[i].rect.w, t.navTargets[i].rect.h = x, y, w, h
	}
}

// findNearest returns the index in targets of the item closest to the current
// focused rect in direction dir, or -1 when none exists. Candidates are those
// whose center lies in direction dir. They are ranked like a TV remote:
//  1. overlap of the rect projections on the axis perpendicular to movement
//     (more overlap = better alignment; wins even if the candidate is farther),
//  2. center distance along the movement axis,
//  3. center distance along the perpendicular axis (final tie-break).
func findNearest(cur *navTarget, targets []navTarget, dir Dir) int {
	bestIdx := -1
	bestOverlap, bestAxis, bestPerp := -1, 0, 0
	for i := range targets {
		tgt := &targets[i]
		if tgt == cur {
			continue
		}
		if !inDir(tgt.rect, cur.rect, dir) {
			continue
		}
		ov := overlapAxis(cur.rect, tgt.rect, dir)
		ax := axisDist(cur.rect, tgt.rect, dir)
		pe := perpDist(cur.rect, tgt.rect, dir)
		if bestIdx < 0 || ov > bestOverlap ||
			(ov == bestOverlap && (ax < bestAxis || (ax == bestAxis && pe < bestPerp))) {
			bestIdx = i
			bestOverlap = ov
			bestAxis = ax
			bestPerp = pe
		}
	}
	return bestIdx
}

// inDir reports whether the target's center lies in direction dir from the
// current rect's center, so targets merely overlapping the current rect on the
// movement axis can still qualify.
func inDir(t, c struct{ x, y, w, h int }, dir Dir) bool {
	switch dir {
	case DirUp:
		return centerY(t) < centerY(c)
	case DirDown:
		return centerY(t) > centerY(c)
	case DirLeft:
		return centerX(t) < centerX(c)
	case DirRight:
		return centerX(t) > centerX(c)
	}
	return false
}

// centerX and centerY return the horizontal/vertical center of a rect.
func centerX(r struct{ x, y, w, h int }) int { return r.x + r.w/2 }
func centerY(r struct{ x, y, w, h int }) int { return r.y + r.h/2 }

// overlapAxis returns the projection overlap between cur and tgt on the axis
// perpendicular to movement: the y axis for left/right moves, the x axis for
// up/down moves.
func overlapAxis(cur, tgt struct{ x, y, w, h int }, dir Dir) int {
	switch dir {
	case DirLeft, DirRight:
		return overlap1D(cur.y, cur.y+cur.h, tgt.y, tgt.y+tgt.h)
	case DirUp, DirDown:
		return overlap1D(cur.x, cur.x+cur.w, tgt.x, tgt.x+tgt.w)
	}
	return 0
}

// overlap1D returns the length of overlap of the 1-D intervals [a0,a1] and
// [b0,b1], or 0 when they do not overlap.
func overlap1D(a0, a1, b0, b1 int) int {
	lo, hi := a0, a1
	if b0 > lo {
		lo = b0
	}
	if b1 < hi {
		hi = b1
	}
	if hi <= lo {
		return 0
	}
	return hi - lo
}

// axisDist returns the distance between the rect centers along the movement
// axis: x for left/right moves, y for up/down moves.
func axisDist(cur, tgt struct{ x, y, w, h int }, dir Dir) int {
	switch dir {
	case DirLeft, DirRight:
		return absInt(centerX(tgt) - centerX(cur))
	case DirUp, DirDown:
		return absInt(centerY(tgt) - centerY(cur))
	}
	return 0
}

// perpDist returns the distance between the rect centers along the axis
// perpendicular to movement, used as the final tie-break.
func perpDist(cur, tgt struct{ x, y, w, h int }, dir Dir) int {
	switch dir {
	case DirLeft, DirRight:
		return absInt(centerY(tgt) - centerY(cur))
	case DirUp, DirDown:
		return absInt(centerX(tgt) - centerX(cur))
	}
	return 0
}

func absInt(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

// canHandle reports whether the focused widget can move internally in direction
// k (so the arrow should be given to it) rather than triggering a cross-region
// jump.
func canHandle(f tview.Primitive, k tcell.Key) bool {
	switch f := f.(type) {
	case *tview.List:
		switch k {
		case tcell.KeyUp:
			return f.GetCurrentItem() > 0
		case tcell.KeyDown:
			return f.GetCurrentItem() < f.GetItemCount()-1
		}
		return false
	case *tview.TreeView:
		// The tree moves its selection internally on Up/Down; it has no
		// horizontal navigation.
		return k == tcell.KeyUp || k == tcell.KeyDown
	case *tview.Form:
		// Let the form move between its fields internally on Up/Down.
		return k == tcell.KeyUp || k == tcell.KeyDown
	}
	return false
}

// dirFromKey maps a tcell key to a navigation direction.
func dirFromKey(k tcell.Key) Dir {
	switch k {
	case tcell.KeyUp:
		return DirUp
	case tcell.KeyDown:
		return DirDown
	case tcell.KeyLeft:
		return DirLeft
	case tcell.KeyRight:
		return DirRight
	}
	return DirUp
}

// currentNavTarget returns the registered target matching the focused
// primitive, falling back to the nearest registered target by center distance
// when the focused widget is not registered itself.
func (t *TUI) currentNavTarget(f tview.Primitive) *navTarget {
	for i := range t.navTargets {
		if t.navTargets[i].prim == f {
			return &t.navTargets[i]
		}
	}
	fx, fy, fw, fh := f.GetRect()
	cx, cy := fx+fw/2, fy+fh/2
	var best *navTarget
	var bestD int = -1
	for i := range t.navTargets {
		r := t.navTargets[i].rect
		dx := (r.x + r.w/2) - cx
		dy := (r.y + r.h/2) - cy
		d := dx*dx + dy*dy
		if bestD < 0 || d < bestD {
			bestD = d
			best = &t.navTargets[i]
		}
	}
	return best
}

// navigateDir jumps focus from the current focused region to the nearest
// registered region in direction d.
func (t *TUI) navigateDir(d Dir) {
	t.refreshNavRects()
	f := t.app.GetFocus()
	if f == nil {
		return
	}
	cur := t.currentNavTarget(f)
	if cur == nil {
		return
	}
	idx := findNearest(cur, t.navTargets, d)
	if idx < 0 || idx >= len(t.navTargets) {
		return
	}
	if prim := t.navTargets[idx].prim; prim != nil {
		t.app.SetFocus(prim)
	}
}
