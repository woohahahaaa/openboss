// Agent-version compatibility gate: each eye plugin declares the range of
// agent-software versions it supports ("agentCompatible" in its manifest,
// bracket form "[min,max]" with either bound optional). Center enforces the
// gate at install time: the agent's installed version is probed, and an
// install that would land on an unsupported version is refused with a
// user-facing message. Uninstall is deliberately exempt — it always scans for
// residual files and removes them, whether or not the agent software exists.
package installer

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// AgentCompatRange is the parsed form of a manifest "agentCompatible" string.
// An empty Min or Max means that bound is open ("[2.0.1,]" → min-only,
// "[,0.2.2]" → max-only). A nil *AgentCompatRange means "no gate".
type AgentCompatRange struct {
	Min string // "" = open lower bound
	Max string // "" = open upper bound

	minSegs []int
	maxSegs []int
}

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

// CompareAgentVersions compares two numeric dotted version strings by their
// segments. Precondition: both strings are valid per versionStrRe (callers
// must validate first); invalid input compares as 0.
func CompareAgentVersions(a, b string) int {
	as, _ := parseVersionSegments(a)
	bs, _ := parseVersionSegments(b)
	return compareSegs(as, bs)
}

// ParseAgentCompatible validates a manifest "agentCompatible" value. "" (or
// an absent field) yields a nil range (no gate). Anything else must be a
// "[min,max]" bracket range with exactly one comma, each non-empty bound a
// pure numeric dotted version, and max not smaller than min — a violated
// bound order ("[1.3.1.3,1.2.3]") is a hard error.
func ParseAgentCompatible(s string) (*AgentCompatRange, error) {
	if s == "" {
		return nil, nil
	}
	if !strings.HasPrefix(s, "[") || !strings.HasSuffix(s, "]") {
		return nil, fmt.Errorf("installer: agentCompatible %q must be \"[min,max]\" with optional bounds, or empty", s)
	}
	inner := s[1 : len(s)-1]
	minStr, maxStr, ok := strings.Cut(inner, ",")
	if !ok || strings.Contains(maxStr, ",") {
		return nil, fmt.Errorf("installer: agentCompatible %q must have exactly one comma: \"[min,max]\"", s)
	}
	minSegs, minOK := parseVersionSegments(minStr)
	maxSegs, maxOK := parseVersionSegments(maxStr)
	if !minOK || !maxOK {
		return nil, fmt.Errorf("installer: agentCompatible %q — a non-empty bound must be a pure numeric dotted version (e.g. \"2.0.1\", \"1.3.1.3\"), got %q / %q", s, minStr, maxStr)
	}
	if len(minSegs) > 0 && len(maxSegs) > 0 && compareSegs(maxSegs, minSegs) < 0 {
		return nil, fmt.Errorf("installer: agentCompatible %q — max %q must not be smaller than min %q", s, maxStr, minStr)
	}
	return &AgentCompatRange{Min: minStr, Max: maxStr, minSegs: minSegs, maxSegs: maxSegs}, nil
}

// Contains reports whether a (validated) agent version falls inside the
// range, inclusive of both bounds.
func (r *AgentCompatRange) Contains(version string) bool {
	if len(r.minSegs) > 0 && CompareAgentVersions(version, r.Min) < 0 {
		return false
	}
	if len(r.maxSegs) > 0 && CompareAgentVersions(version, r.Max) > 0 {
		return false
	}
	return true
}

// Describe renders the range as a Chinese user-facing clause for the
// version-mismatch message.
func (r *AgentCompatRange) Describe() string {
	switch {
	case len(r.minSegs) > 0 && len(r.maxSegs) > 0:
		return fmt.Sprintf("仅支持 %s 到 %s 版本", r.Min, r.Max)
	case len(r.minSegs) > 0:
		return fmt.Sprintf("仅支持版本号不小于 %s 的版本", r.Min)
	case len(r.maxSegs) > 0:
		return fmt.Sprintf("仅支持版本号不大于 %s 的版本", r.Max)
	default:
		return "不限制版本"
	}
}

// Sentinel errors exposed for callers that need to branch on the gate cause.
var (
	// ErrAgentNotInstalled is returned when the agent software cannot be
	// detected on this machine at all (no binary, no app bundle).
	ErrAgentNotInstalled = errors.New("installer: agent not installed")
	// ErrAgentVersionUnknown is returned when the agent is present but its
	// version could not be determined (unparsable probe output).
	ErrAgentVersionUnknown = errors.New("installer: agent version unknown")
)

// CheckAgentCompatible enforces the install-time version gate for an agent.
// When the manifest declares no range (agentCompatible empty), it passes
// unconditionally. Otherwise it probes the installed agent's version and
// returns a user-facing error when the agent is missing or the version falls
// outside the declared range.
func CheckAgentCompatible(in DetectInput, agent string) error {
	dir, err := AgentDir(in, agent)
	if err != nil {
		return err
	}
	m, err := LoadManifest(dir)
	if err != nil {
		return err
	}
	r, err := ParseAgentCompatible(m.AgentCompatible)
	if err != nil {
		return err
	}
	if r == nil {
		return nil // no gate declared
	}
	prober := in.VersionProber
	if prober == nil {
		prober = DefaultVersionProber()
	}
	got, err := prober(agent)
	if err != nil {
		return err
	}
	if !got.Found {
		return fmt.Errorf("%w: 未在电脑上发现已安装的 %s", ErrAgentNotInstalled, agent)
	}
	if got.Version == "" {
		return fmt.Errorf("%w: 无法读取 %s 的版本（探测输出: %s）", ErrAgentVersionUnknown, agent, got.Raw)
	}
	if !r.Contains(got.Version) {
		return fmt.Errorf(
			"没有匹配 %s v%s 版本的 openboss 插件，%s",
			agent, got.Version, r.Describe(),
		)
	}
	return nil
}
