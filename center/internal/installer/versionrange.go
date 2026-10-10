// Version-range parsing for EYE version folders.
//
// A versioned agent package keeps each selectable plugin version in its own
// subfolder and maps the subfolder to the agent-software version interval it
// serves in EYE/<agent>/versions.json, e.g. "[2,)" (2.x and newer) versus
// "(,2)" (older than 2.0.0). A single value is written as a closed interval,
// "[2,2]". Brackets [ ] include a bound, parentheses ( ) exclude it, and an
// empty side is an open end. The range is used only as an install hint
// ("适合本机"); choosing a version stays a manual user action.
package installer

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// versionStrRe matches a purely numeric dotted version (any segment count):
// digits and dots only, no leading/trailing/consecutive dots. "2.0.1",
// "2026.8.2", "1.3.1.3" all match.
var versionStrRe = regexp.MustCompile(`^[0-9]+(\.[0-9]+)*$`)

// parseVersionSegments splits a numeric dotted version into its numeric
// segments. An empty string yields no segments (open bound). Returns false
// for anything that is not a pure numeric dotted version.
func parseVersionSegments(s string) ([]int, bool) {
	if s == "" {
		return nil, true
	}
	if !versionStrRe.MatchString(s) {
		return nil, false
	}
	parts := strings.Split(s, ".")
	segs := make([]int, 0, len(parts))
	for _, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return nil, false
		}
		segs = append(segs, n)
	}
	return segs, true
}

// compareSegs compares two numeric version segment lists: -1 when a < b, 0
// when equal, +1 when a > b. Missing trailing segments compare as 0, so
// "1.2.3" < "1.3.1.3" and "2026.8.2" > "1.99".
func compareSegs(a, b []int) int {
	n := len(a)
	if len(b) > n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		var x, y int
		if i < len(a) {
			x = a[i]
		}
		if i < len(b) {
			y = b[i]
		}
		switch {
		case x < y:
			return -1
		case x > y:
			return 1
		}
	}
	return 0
}

// CompareVersions compares two numeric dotted version strings by their
// segments. Precondition: both strings are valid per versionStrRe (callers
// must validate first); invalid input compares as 0.
func CompareVersions(a, b string) int {
	as, _ := parseVersionSegments(a)
	bs, _ := parseVersionSegments(b)
	return compareSegs(as, bs)
}

// VersionRange is a parsed interval like "[2,)" or "(,2)". Min/Max keep the
// original bound text ("" = open end); the inclusive flags record which
// bracket or parenthesis closed each side.
type VersionRange struct {
	// Raw is the original interval text from versions.json.
	Raw string
	// Min is the lower bound ("" = open), Max the upper bound ("" = open).
	Min string
	Max string

	minIncl bool
	maxIncl bool
	minSegs []int
	maxSegs []int
}

// ParseVersionRange validates a versions.json interval: "[min,max]" with
// either side optional. Brackets "[" / "]" are inclusive, parentheses "(" /
// ")" are exclusive. A non-empty bound must be a pure numeric dotted version,
// max must not be smaller than min, and a single point must be written with
// both sides inclusive ("[2,2]" — "[2,2)" is an empty range and rejected).
func ParseVersionRange(s string) (*VersionRange, error) {
	if len(s) < 3 {
		return nil, fmt.Errorf("installer: version range %q is too short: use e.g. \"[2,)\", \"(,2)\", \"[2,2]\"", s)
	}
	var minIncl, maxIncl bool
	switch s[0] {
	case '[':
		minIncl = true
	case '(':
	default:
		return nil, fmt.Errorf("installer: version range %q must start with \"[\" or \"(\"", s)
	}
	switch s[len(s)-1] {
	case ']':
		maxIncl = true
	case ')':
	default:
		return nil, fmt.Errorf("installer: version range %q must end with \"]\" or \")\"", s)
	}
	inner := s[1 : len(s)-1]
	minStr, maxStr, ok := strings.Cut(inner, ",")
	if !ok || strings.Contains(maxStr, ",") {
		return nil, fmt.Errorf("installer: version range %q must contain exactly one comma: \"[min,max]\"", s)
	}
	if minStr == "" && maxStr == "" {
		return nil, fmt.Errorf("installer: version range %q has no bounds", s)
	}
	minSegs, minOK := parseVersionSegments(minStr)
	maxSegs, maxOK := parseVersionSegments(maxStr)
	if !minOK || !maxOK {
		return nil, fmt.Errorf("installer: version range %q — a non-empty bound must be a pure numeric dotted version (e.g. \"2.0.1\", \"1.3.1.3\"), got %q / %q", s, minStr, maxStr)
	}
	if len(minSegs) > 0 && len(maxSegs) > 0 {
		switch c := compareSegs(maxSegs, minSegs); {
		case c < 0:
			return nil, fmt.Errorf("installer: version range %q — max %q must not be smaller than min %q", s, maxStr, minStr)
		case c == 0 && !(minIncl && maxIncl):
			return nil, fmt.Errorf("installer: version range %q is empty: equal bounds need both sides inclusive (\"[%s,%s]\")", s, minStr, maxStr)
		}
	}
	return &VersionRange{
		Raw:     s,
		Min:     minStr,
		Max:     maxStr,
		minIncl: minIncl,
		maxIncl: maxIncl,
		minSegs: minSegs,
		maxSegs: maxSegs,
	}, nil
}

// Contains reports whether a (validated) agent version falls inside the
// range. A nil range contains nothing.
func (r *VersionRange) Contains(version string) bool {
	if r == nil {
		return false
	}
	segs, ok := parseVersionSegments(version)
	if !ok || len(segs) == 0 {
		return false
	}
	if len(r.minSegs) > 0 {
		c := compareSegs(segs, r.minSegs)
		if c < 0 || (c == 0 && !r.minIncl) {
			return false
		}
	}
	if len(r.maxSegs) > 0 {
		c := compareSegs(segs, r.maxSegs)
		if c > 0 || (c == 0 && !r.maxIncl) {
			return false
		}
	}
	return true
}
