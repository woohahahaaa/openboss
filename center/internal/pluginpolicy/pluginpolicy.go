// Package pluginpolicy embeds and serves the OpenBoss plugin identity and
// minimum-version compatibility policy (security gate step 2). Center holds
// the policy alone: it is compiled into the binary via go:embed from
// EYE/_compatible/compatible.json (the Makefile copies it here before
// building), so a user cannot edit what a plugin must satisfy at runtime.
//
// A register frame passes the gate only when its name equals the policy name
// exactly (case-sensitive) and its version is not below the policy's
// minCompatible. The app refuses to start when the embedded policy is
// malformed — Center must never run without an enforced gate.
package pluginpolicy

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

//go:embed compatible.json
var compatibleJSON []byte

// Version is a parsed three-segment version (major, minor, patch). A segment
// whose source was a wildcard letter x/y/z is unbounded and compares as 0.
type Version struct {
	Major int
	Minor int
	Patch int
}

// String renders the normalized "major.minor.patch" form.
func (v Version) String() string {
	return fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch)
}

// Policy is the sealed compatibility policy.
type Policy struct {
	Name          string  // exact plugin name required (case-sensitive)
	MinCompatible Version // lowest accepted plugin version (wildcards as 0)
}

// ParseVersion parses an x.y.z version string into a Version. Every segment
// must be a decimal number or one of the wildcard letters x/y/z (any letter
// segment is unbounded and normalized to 0). The string must have exactly
// three non-empty segments; anything else (1.a.r, a.b.c, 1.2, 1.2.3.4, empty
// segments) is rejected.
//
// A trailing ".dev" suffix marks a dev build (an unstable, in-progress
// plugin): the suffix is accepted and ignored for the numeric comparison —
// 0.1.7.dev compares as 0.1.7 — so the compatibility gate keys on the
// numeric base. The suffix is deliberately parsed here (the core version
// parser), not stripped by callers.
func ParseVersion(s string) (Version, bool) {
	s = strings.TrimSuffix(s, ".dev")
	segments := strings.Split(s, ".")
	if len(segments) != 3 {
		return Version{}, false
	}
	var v Version
	for i, seg := range segments {
		switch seg {
		case "x", "y", "z":
			// Unbounded segment: keep the zero value.
		case "":
			return Version{}, false
		default:
			n, err := strconv.Atoi(seg)
			if err != nil || n < 0 {
				return Version{}, false
			}
			switch i {
			case 0:
				v.Major = n
			case 1:
				v.Minor = n
			default:
				v.Patch = n
			}
		}
	}
	return v, true
}

// Compare returns -1 when a < b, 0 when a == b, +1 when a > b. Segments are
// compared in order: major first, then minor, then patch.
func Compare(a, b Version) int {
	for _, pair := range [][2]int{{a.Major, b.Major}, {a.Minor, b.Minor}, {a.Patch, b.Patch}} {
		switch {
		case pair[0] < pair[1]:
			return -1
		case pair[0] > pair[1]:
			return 1
		}
	}
	return 0
}

// Load parses the embedded compatible.json into a Policy. A missing, unreadable
// or malformed policy is an error so the caller can refuse to start rather
// than admit plugins without an enforced identity/version gate.
func Load() (*Policy, error) {
	var raw struct {
		Name          string `json:"name"`
		MinCompatible string `json:"minCompatible"`
	}
	if err := json.Unmarshal(compatibleJSON, &raw); err != nil {
		return nil, fmt.Errorf("pluginpolicy: parse embedded compatible.json: %w", err)
	}
	if raw.Name == "" {
		return nil, errors.New("pluginpolicy: embedded compatible.json has an empty name")
	}
	min, ok := ParseVersion(raw.MinCompatible)
	if !ok {
		return nil, fmt.Errorf("pluginpolicy: embedded compatible.json minCompatible %q is not a valid x.y.z version", raw.MinCompatible)
	}
	return &Policy{Name: raw.Name, MinCompatible: min}, nil
}
