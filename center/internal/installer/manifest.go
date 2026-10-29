// Manifest-driven openboss-EYE plugin installation.
//
// Each supported agent owns a directory under the EYE package root
// (EYE/<agent>/). Two layouts exist:
//
//   - single version: EYE/<agent>/manifest.json + the payload it references.
//   - multiple versions: EYE/<agent>/versions.json — an ordered
//     [{folder,version}] index whose folder names are free-form display
//     labels and whose version values are bracketed intervals ("[2,)", "(,2)",
//     "[2,2]") — plus one subfolder per version, each holding a full package
//     with its own manifest.json (whose agent field names the top-level
//     agent, never the subfolder).
//
// Everything center knows about an agent's plugin — which agents are
// supported, where the payload lives, how to install it, how to detect an
// existing install and its version, and the expected plugin name — comes from
// scanning the manifests. No agent-specific layout knowledge is hardcoded in
// the installer or the HTTP handlers.
package installer

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Manifest describes how to install one agent's openboss-EYE plugin. It lives
// at EYE/<agent>/manifest.json and is the single source of truth for that
// agent's plugin: install operations, detection rules, expected naming, and
// optional restart behaviour.
type Manifest struct {
	// Agent is the agent name and must equal the parent directory name.
	Agent string `json:"agent"`
	// Version is the plugin version carried by the manifest.
	Version string `json:"version"`
	// PluginDir is the install payload root, relative to the manifest file.
	PluginDir string `json:"pluginDir"`
	// HomeCandidates is the ordered list of candidate install roots; the
	// first existing one is substituted for the "<home>" placeholder in
	// operation paths. When none exist, the first candidate is used.
	HomeCandidates []string `json:"homeCandidates,omitempty"`
	// Operations is the ordered install action list.
	Operations []Operation `json:"operations"`
	// Uninstall is the optional explicit uninstall action list. When
	// present it replaces the default reversed-install uninstall plan.
	Uninstall []Operation `json:"uninstall,omitempty"`
	// RuntimeCache, when present, describes the host's own plugin cache: the
	// copy the host actually loads, plus the JSON record that points at it.
	// Hosts such as WorkBuddy never re-import a changed marketplace folder on
	// their own, so an install that stops at the marketplace leaves the old
	// version running while detection — reading that same marketplace copy —
	// keeps reporting "up to date". Declaring the cache lets the installer
	// land the new version where the host really reads it and lets detection
	// judge the version that is actually in effect.
	RuntimeCache *RuntimeCacheSpec `json:"runtimeCache,omitempty"`
	// Detect describes how center reports the plugin's install state.
	Detect DetectSpec `json:"detect"`
	// Restart optionally names a process to restart after install.
	Restart *RestartSpec `json:"restart,omitempty"`
	// RestartHint is the human-readable "restart this to take effect" text
	// for the host software (e.g. "WorkBuddy"). Center cannot restart most
	// hosts, so the install success notice shows this instead of guessing
	// from the agent name: the host app and the agent id are not always the
	// same thing (workbuddy → WorkBuddy, chatgpt → ChatGPT/Codex).
	RestartHint string `json:"restartHint,omitempty"`
	// RequireCodexHooks marks agents whose host (Codex/ChatGPT) keeps plugin
	// hook execution permission separate from installation: after the file
	// operations land, the installer must re-read the host's hook hashes and
	// (with explicit user consent) write them into the host config before the
	// plugin can report sessions. Declared per manifest so the install
	// pipeline is driven by the EYE payload, not hard-coded agent names.
	RequireCodexHooks bool `json:"requireCodexHooks,omitempty"`
}

// Operation is one install action. Paths support the expansions handled by
// expandPath: $HOME, $XDG_CONFIG_HOME, ~ and <home> (first existing home
// candidate; see Manifest.homeCandidates via DetectInput).
type Operation struct {
	// Op is one of: copy | copyDir | remove | modify | jsonSet |
	// jsonSetDelete | append | blockReplace | blockRemove | fetchAgentMd |
	// toolGuide.
	Op string `json:"op"`
	// Src is a file or directory relative to PluginDir (copy/copyDir).
	Src string `json:"src,omitempty"`
	// Dst is the absolute destination path (copy/copyDir).
	Dst string `json:"dst,omitempty"`
	// Path is the absolute target of an existing file (remove/modify/jsonSet/append).
	Path string `json:"path,omitempty"`
	// From is the exact substring to replace (modify).
	From string `json:"from,omitempty"`
	// To is the replacement substring (modify).
	To string `json:"to,omitempty"`
	// Key is the dotted JSON path to set on the target file (jsonSet), e.g.
	// "extraKnownMarketplaces.openboss-local".
	Key string `json:"key,omitempty"`
	// Value is the JSON value to set at Key (jsonSet). The value replaces the
	// current node at that path; everything else in the file is preserved.
	// "$HOME" and "<home>" placeholders inside string values are expanded
	// against the resolved home directories at plan time, so a manifest can
	// write absolute paths into host configs that read them verbatim.
	Value json.RawMessage `json:"value,omitempty"`
	// Marker is a unique substring identifying an already-applied block
	// (append). When the target file already contains it, the append is a
	// no-op so reinstall is idempotent.
	Marker string `json:"marker,omitempty"`
	// Content is the text block appended to the target file (append). A
	// missing file is created holding just the block (with a trailing
	// newline); an existing file gets "\n" + block appended after its last
	// non-empty line. Used for config formats without a native merge op
	// (e.g. TOML).
	Content string `json:"content,omitempty"`
	// StartMarker / EndMarker delimit a fingerprint block in a text file
	// (blockReplace/blockRemove). Matching is per-line "contains" so a start
	// marker carrying metadata (e.g. agent/version) still matches.
	// blockReplace: write src (a full block incl. markers) at the very top,
	// or replace the existing block between the markers when present.
	// blockRemove: strip the block between the markers.
	StartMarker string `json:"startMarker,omitempty"`
	EndMarker   string `json:"endMarker,omitempty"`
}

// DetectSpec describes how center checks whether the plugin is installed.
type DetectSpec struct {
	// InstalledFiles: the plugin counts as installed when any of these exist.
	InstalledFiles []string `json:"installedFiles"`
	// VersionFiles: the version is read from the first of these that exists.
	VersionFiles []string `json:"versionFiles"`
	// VersionRegex extracts the version from a version file's content.
	VersionRegex string `json:"versionRegex"`
	// ExpectedName is the naming-rule filename/directory the plugin must use,
	// e.g. "openboss-EYE.js" or "openboss-EYE". center reports a naming
	// violation when an install is found somewhere that does not match it.
	ExpectedName string `json:"expectedName"`
}

// RestartSpec names the process to restart after installation.
type RestartSpec struct {
	Process string `json:"process"`
}

// RuntimeCacheSpec is the host's runtime plugin cache (manifest.go
// Manifest.runtimeCache). Paths support the same expansions as operations
// ($HOME, ~, <home>).
type RuntimeCacheSpec struct {
	// CacheRoot is the directory holding one subfolder per installed version
	// (e.g. ~/.workbuddy/plugins/cache/openboss-local/openboss-EYE).
	CacheRoot string `json:"cacheRoot"`
	// Source is the folder copied into <CacheRoot>/<version> once the install
	// operations have landed (usually the marketplace plugin folder).
	Source string `json:"source"`
	// RecordFile is the host's JSON install record. Missing file or key is
	// created on install and ignored for detection.
	RecordFile string `json:"recordFile,omitempty"`
	// RecordKey is the dotted key whose value is the record entry array
	// (e.g. "plugins.openboss-EYE@openboss-local").
	RecordKey string `json:"recordKey,omitempty"`
}

// RuntimePlan is the expanded form of RuntimeCacheSpec.
type RuntimePlan struct {
	CacheRoot  string
	Source     string
	RecordFile string
	RecordKey  string
}

// Plan is the resolved, ready-to-apply form of a Manifest: every path has been
// expanded against the runtime environment.
type Plan struct {
	// Agent is the agent this plan installs.
	Agent string
	// VersionLabel is the selected version subfolder name for a versioned
	// package ("" for single-version packages).
	VersionLabel string
	// Manifest is the loaded manifest (kept for reporting).
	Manifest *Manifest
	// ManifestDir is the absolute directory containing manifest.json.
	ManifestDir string
	// PluginDir is the absolute payload root.
	PluginDir string
	// Ops are the expanded operations in install order.
	Ops []OpExec
	// Fetcher returns the live agent-md body for fetchAgentMd ops. The
	// caller (typically Center's /api/plugin/install handler) sets this so
	// the body always matches the current config, not a stale bundled copy.
	// Required when any op is fetchAgentMd.
	Fetcher BodyFetcher
	// GuideFetcher returns the live tool-guide body for toolGuide ops. The
	// caller (Center's /api/plugin/install handler) sets it so the deployed
	// tool-guide.md always matches the current ToolGuideText config.
	// Required when any op is toolGuide.
	GuideFetcher func() (string, error)
	// Runtime is the expanded runtime-cache target (nil when the manifest
	// declares no runtimeCache). ApplyManifest mirrors the payload into it
	// and updates the host's install record after the operations succeed.
	Runtime *RuntimePlan
}

// BodyFetcher returns the agent-md body text for the named agent. It is
// called once per fetchAgentMd op at apply time. Returning an error aborts
// the install.
type BodyFetcher func(agent string) (string, error)

// OpExec is a single expanded operation.
type OpExec struct {
	// Op is one of: copy | copyDir | remove | modify | jsonSet | append.
	Op string
	// SrcAbs is the absolute source path (copy/copyDir), or "".
	SrcAbs string
	// DstAbs is the absolute destination path (copy/copyDir), or "".
	DstAbs string
	// PathAbs is the absolute path of an existing file (remove/modify/jsonSet/append), or "".
	PathAbs string
	// From and To are the modify replacement pair ("" for other ops).
	From, To string
	// Key and Value are the jsonSet target pair ("" for other ops).
	Key   string
	Value json.RawMessage
	// Marker and Content are the append guard/block pair ("" for other ops).
	Marker  string
	Content string
	// StartMarker/EndMarker are the fingerprint block delimiters
	// (blockReplace/blockRemove); SrcAbs holds the full block for
	// blockReplace ("" for other ops).
	StartMarker string
	EndMarker   string
}

// Installed is the detection result for one agent (or one version of a
// versioned agent).
type Installed struct {
	// Found reports whether any installed file exists.
	Found bool
	// NameOK reports whether the found install matches the expected name rule.
	NameOK bool
	// Version is the version read from a version file, or "" when unreadable.
	Version string
	// VersionLabel is the version subfolder this result came from for a
	// versioned package ("" for single-version packages).
	VersionLabel string
	// InstallPath is the first detected installed file path, or "".
	InstallPath string
	// ExpectedName is the manifest's naming rule (detect.expectedName),
	// e.g. "openboss-EYE.js" or "openboss-EYE".
	ExpectedName string
	// ContentChecked reports whether the installed payload was compared
	// against the archive copy shipped in the EYE package tree. False when
	// no archive could be located (comparison impossible) or nothing was
	// found to compare.
	ContentChecked bool
	// ContentMatched reports whether the compared content is byte-identical
	// to the archive. Meaningful only when ContentChecked is true; it also
	// goes false when the installed bundle version differs from the
	// manifest's version (stale install).
	ContentMatched bool
	// ArchiveVersion is the manifest version of the archive payload the
	// comparison was made against (EYE/<agent>/manifest.json version).
	ArchiveVersion string
}

// Sentinel errors.
var (
	// ErrManifestNotFound is returned when EYE/<agent>/manifest.json is
	// missing or unreadable.
	ErrManifestNotFound = errors.New("installer: manifest not found")
	// ErrEyeRootNotFound is returned when no eye root can be resolved.
	ErrEyeRootNotFound = errors.New("installer: eye root not found")
	// ErrAgentNotSupported is returned when the agent has no manifest.
	ErrAgentNotSupported = errors.New("installer: agent not supported")
)

// ManifestFile is the manifest filename inside each agent directory.
const ManifestFile = "manifest.json"

// FindEyeRoot resolves the eye source root. Resolution order:
//  1. $OPENBOSS_EYE_DIR, when set and valid (no silent fallback).
//  2. <ExeDir>/EYE.
//  3. <WorkingDir>/EYE.
func FindEyeRoot(in DetectInput) (string, error) {
	if override := envLookup(in.Env, "OPENBOSS_EYE_DIR"); override != "" {
		if info, err := os.Stat(override); err == nil && info.IsDir() {
			return override, nil
		}
		return "", fmt.Errorf("%w: OPENBOSS_EYE_DIR %q is not a directory", ErrEyeRootNotFound, override)
	}
	for _, base := range []string{in.ExeDir, in.WorkingDir} {
		if base == "" {
			continue
		}
		root := filepath.Join(base, "EYE")
		if info, err := os.Stat(root); err == nil && info.IsDir() {
			return root, nil
		}
	}
	return "", ErrEyeRootNotFound
}

// packageRoots returns the ordered manifest source roots: the single EYE root
// (EYE/<agent>/manifest.json). An explicitly set OPENBOSS_EYE_DIR is
// authoritative — it resolves to the override directory and, when set but
// invalid, stays a hard error (it is not silently skipped); when no root can
// be resolved at all, ErrEyeRootNotFound is returned.
func packageRoots(in DetectInput) ([]string, error) {
	eyeRoot, err := FindEyeRoot(in)
	if err != nil {
		return nil, err
	}
	return []string{eyeRoot}, nil
}

// SupportedAgents scans the EYE package root and
// returns the sorted list of agent names that ship installable content:
// a single-version package (EYE/<agent>/manifest.json) or a versioned
// package (EYE/<agent>/versions.json + at least one valid, non-disabled
// version subfolder). A versioned package whose every version is disabled
// or invalid is not listed at all. An agent present in both roots is listed
// once (the EYE copy wins). Each supported agent appears under its own name —
// version subfolder names are display labels only, never agent identities.
func SupportedAgents(in DetectInput) ([]string, error) {
	roots, err := packageRoots(in)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool)
	var agents []string
	for i, root := range roots {
		entries, err := os.ReadDir(root)
		if err != nil {
			// The first package root is authoritative: failing to read it stays
			// an error. Later roots (the fallback) are best-effort.
			if i == 0 {
				return nil, fmt.Errorf("installer: read package root %q: %w", root, err)
			}
			continue
		}
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			name := e.Name()
			// Underscore- or dot-prefixed directories (_source, _compatible,
			// ...) are shared plumbing, never agent packages; skip them so
			// they never surface as supported agents.
			if isHiddenName(name) {
				continue
			}
			// Directories whose name ends in "disabled" (e.g.
			// opencode-v1.disabled) are deactivated agent packages: never
			// listed in the catalog and never installable.
			if isDisabledName(name) {
				continue
			}
			dir := filepath.Join(root, name)
			ok := hasManifestFile(dir)
			if !ok {
				ok = len(versionEntries(dir, name)) > 0
			}
			if ok && !seen[name] {
				seen[name] = true
				agents = append(agents, name)
			}
		}
	}
	sort.Strings(agents)
	return agents, nil
}

// LoadManifest reads and validates a single-version package's manifest.json
// at EYE/<agent>/manifest.json: the manifest's agent field must equal the
// directory name. Versioned packages load their subfolder manifests through
// the same rule against the top-level agent name (see versionEntries).
func LoadManifest(dir string) (*Manifest, error) {
	return loadManifest(dir, filepath.Base(dir))
}

// loadManifest reads dir/manifest.json and validates it for the given agent
// name (the top-level package name for versioned layouts).
func loadManifest(dir, agent string) (*Manifest, error) {
	path := filepath.Join(dir, ManifestFile)
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("%w: %s: %v", ErrManifestNotFound, path, err)
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("installer: parse %s: %w", path, err)
	}
	if m.Agent == "" {
		return nil, fmt.Errorf("installer: %s: missing agent field", path)
	}
	if m.Agent != agent {
		return nil, fmt.Errorf("installer: %s: agent %q does not match package %q", path, m.Agent, agent)
	}
	if m.PluginDir == "" {
		m.PluginDir = "plugin"
	}
	return &m, nil
}

// BuildPlan loads the agent's manifest — for a versioned package the one
// selected by version (label), or the first entry when empty — and expands
// every operation path against the runtime environment, producing an
// executable Plan. The "<home>" placeholder resolves to the first existing
// HomeCandidate (or the first candidate when none exist yet).
func BuildPlan(in DetectInput, agent, version string) (*Plan, error) {
	m, dir, label, err := ResolveManifest(in, agent, version)
	if err != nil {
		return nil, err
	}
	pluginDir := filepath.Join(dir, m.PluginDir)
	if info, err := os.Stat(pluginDir); err != nil || !info.IsDir() {
		return nil, fmt.Errorf("installer: plugin dir %q missing: %w", pluginDir, err)
	}
	home := resolveHome(in, m.HomeCandidates)
	plan := &Plan{
		Agent:        m.Agent,
		VersionLabel: label,
		Manifest:     m,
		ManifestDir:  dir,
		PluginDir:    pluginDir,
	}
	for _, op := range m.Operations {
		exec := OpExec{Op: op.Op, From: op.From, To: op.To}
		switch op.Op {
		case "copy", "copyDir":
			src := op.Src
			if src == "" {
				src = "."
			}
			exec.SrcAbs = filepath.Join(pluginDir, filepath.FromSlash(src))
			dst, err := expandPath(in, op.Dst, home)
			if err != nil {
				return nil, fmt.Errorf("installer: %s dst %q: %w", op.Op, op.Dst, err)
			}
			if strings.Contains(dst, "$XDG_CONFIG_HOME") {
				continue // candidate not applicable (XDG unset); skip
			}
			exec.DstAbs = dst
		case "toolGuide":
			dst, err := expandPath(in, op.Dst, home)
			if err != nil {
				return nil, fmt.Errorf("installer: %s dst %q: %w", op.Op, op.Dst, err)
			}
			if strings.Contains(dst, "$XDG_CONFIG_HOME") {
				continue // candidate not applicable (XDG unset); skip
			}
			exec.DstAbs = dst
		case "remove", "modify":
			p, err := expandPath(in, op.Path, home)
			if err != nil {
				return nil, fmt.Errorf("installer: %s path %q: %w", op.Op, op.Path, err)
			}
			exec.PathAbs = p
		case "jsonSet":
			p, err := expandPath(in, op.Path, home)
			if err != nil {
				return nil, fmt.Errorf("installer: jsonSet path %q: %w", op.Path, err)
			}
			if op.Key == "" {
				return nil, fmt.Errorf("installer: jsonSet %s: missing key", p)
			}
			if len(op.Value) == 0 {
				return nil, fmt.Errorf("installer: jsonSet %s: missing value", p)
			}
			exec.PathAbs = p
			exec.Key = op.Key
			value, err := expandJSONValueHome(op.Value, in, home)
			if err != nil {
				return nil, fmt.Errorf("installer: jsonSet %s: value expansion: %w", p, err)
			}
			exec.Value = value
		case "jsonSetDelete":
			// Remove a dotted JSON key (install-time cleanup of legacy
			// registrations). The file itself is created by the host, so a
			// missing file or key is a no-op — never an error.
			p, err := expandPath(in, op.Path, home)
			if err != nil {
				return nil, fmt.Errorf("installer: jsonSetDelete path %q: %w", op.Path, err)
			}
			if op.Key == "" {
				return nil, fmt.Errorf("installer: jsonSetDelete %s: missing key", p)
			}
			exec.PathAbs = p
			exec.Key = op.Key
		case "append":
			p, err := expandPath(in, op.Path, home)
			if err != nil {
				return nil, fmt.Errorf("installer: append path %q: %w", op.Path, err)
			}
			if op.Marker == "" {
				return nil, fmt.Errorf("installer: append %s: missing marker", p)
			}
			if op.Content == "" {
				return nil, fmt.Errorf("installer: append %s: missing content", p)
			}
			exec.PathAbs = p
			exec.Marker = op.Marker
			content, err := expandPath(in, op.Content, home)
			if err != nil {
				return nil, fmt.Errorf("installer: append %s: content expansion: %w", p, err)
			}
			exec.Content = content
		case "blockReplace":
			target := op.Dst
			if target == "" {
				target = op.Path // legacy manifests that used Path instead of Dst
			}
			p, err := expandPath(in, target, home)
			if err != nil {
				return nil, fmt.Errorf("installer: blockReplace path %q: %w", target, err)
			}
			if op.Src == "" {
				return nil, fmt.Errorf("installer: blockReplace %s: missing src", p)
			}
			if op.StartMarker == "" || op.EndMarker == "" {
				return nil, fmt.Errorf("installer: blockReplace %s: missing start/end marker", p)
			}
			srcAbs := filepath.Join(pluginDir, filepath.FromSlash(op.Src))
			exec.SrcAbs = srcAbs
			exec.PathAbs = p
			exec.StartMarker = op.StartMarker
			exec.EndMarker = op.EndMarker
		case "fetchAgentMd":
			// fetchAgentMd writes the [openboss] fingerprint block to the
			// target AGENTS.md. Unlike blockReplace, the body is sourced from
			// the live Center config (the installer's BodyFetcher, set by
			// the caller of ApplyManifest) instead of a local file in the
			// plugin payload — there is no md file shipped per-agent anymore.
			// The body comes from cfg.AgentMdText, or
			// config.EmbeddedAgentMdText() when none.
			// at apply time so the on-disk seed always matches the runtime.
			target := op.Dst
			if target == "" {
				target = op.Path
			}
			p, err := expandPath(in, target, home)
			if err != nil {
				return nil, fmt.Errorf("installer: fetchAgentMd path %q: %w", target, err)
			}
			if op.StartMarker == "" || op.EndMarker == "" {
				return nil, fmt.Errorf("installer: fetchAgentMd %s: missing start/end marker", p)
			}
			exec.PathAbs = p
			exec.StartMarker = op.StartMarker
			exec.EndMarker = op.EndMarker
		case "blockRemove":
			target := op.Dst
			if target == "" {
				target = op.Path // legacy manifests that used Path instead of Dst
			}
			p, err := expandPath(in, target, home)
			if err != nil {
				return nil, fmt.Errorf("installer: blockRemove path %q: %w", target, err)
			}
			if op.StartMarker == "" || op.EndMarker == "" {
				return nil, fmt.Errorf("installer: blockRemove %s: missing start/end marker", p)
			}
			exec.PathAbs = p
			exec.StartMarker = op.StartMarker
			exec.EndMarker = op.EndMarker
		default:
			return nil, fmt.Errorf("installer: unknown op %q in manifest for %s", op.Op, agent)
		}
		plan.Ops = append(plan.Ops, exec)
	}
	if m.RuntimeCache != nil {
		rt, err := expandRuntimeCache(in, home, m.RuntimeCache)
		if err != nil {
			return nil, err
		}
		plan.Runtime = rt
	}
	return plan, nil
}

// expandRuntimeCache resolves the manifest's runtime-cache paths against the
// install environment. A declared block with no cacheRoot is a manifest bug,
// so it fails loudly instead of silently skipping the cache step.
func expandRuntimeCache(in DetectInput, home string, spec *RuntimeCacheSpec) (*RuntimePlan, error) {
	root, err := expandPath(in, spec.CacheRoot, home)
	if err != nil {
		return nil, fmt.Errorf("installer: runtimeCache cacheRoot %q: %w", spec.CacheRoot, err)
	}
	if spec.CacheRoot == "" {
		return nil, fmt.Errorf("installer: runtimeCache: missing cacheRoot")
	}
	rt := &RuntimePlan{CacheRoot: root, RecordKey: spec.RecordKey}
	if spec.Source != "" {
		src, err := expandPath(in, spec.Source, home)
		if err != nil {
			return nil, fmt.Errorf("installer: runtimeCache source %q: %w", spec.Source, err)
		}
		rt.Source = src
	}
	if spec.RecordFile != "" {
		rec, err := expandPath(in, spec.RecordFile, home)
		if err != nil {
			return nil, fmt.Errorf("installer: runtimeCache recordFile %q: %w", spec.RecordFile, err)
		}
		rt.RecordFile = rec
	}
	return rt, nil
}

// resolveHome returns the first existing home candidate, or the preferred
// (first) candidate when none exist. Empty candidates fall back to the
// default opencode home layout for backward compatibility.
func resolveHome(in DetectInput, candidates []string) string {
	for _, c := range candidates {
		p, err := expandPath(in, c, "")
		if err != nil || strings.Contains(p, "$XDG_CONFIG_HOME") {
			continue
		}
		if info, err := os.Stat(p); err == nil && info.IsDir() {
			return p
		}
	}
	if len(candidates) > 0 {
		if p, err := expandPath(in, candidates[0], ""); err == nil && !strings.Contains(p, "$XDG_CONFIG_HOME") {
			return p
		}
	}
	for _, c := range openCodeHomeCandidates(in) {
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			return c
		}
	}
	ocCandidates := openCodeHomeCandidates(in)
	if len(ocCandidates) > 0 {
		return ocCandidates[0]
	}
	return filepath.Join(in.HomeDir, ".config", "opencode")
}

// CheckInstalled evaluates the detect rules for the agent (or one version of
// a versioned agent) and reports whether an install exists, whether its name
// matches the rule, and the version read from the bundle. For versioned
// packages with no explicit version, the entry that best explains the
// installed state wins (first entry whose content matches its archive, else
// the first found entry).
func CheckInstalled(in DetectInput, agent, version string) (Installed, error) {
	pkg, err := ResolvePackage(in, agent)
	if err != nil {
		return Installed{}, err
	}
	if !pkg.Versioned {
		return checkInstalledManifest(in, pkg.Dir, pkg.Manifest)
	}
	entries := pkg.Versions
	if version != "" {
		entry, err := pkg.Pick(version)
		if err != nil {
			return Installed{}, err
		}
		entries = []VersionEntry{entry}
	}
	var first, fallback *Installed
	for _, entry := range entries {
		inst, err := checkInstalledManifest(in, entry.Dir, entry.Manifest)
		if err != nil {
			return Installed{}, err
		}
		inst.VersionLabel = entry.Label
		if first == nil {
			f := inst
			first = &f
		}
		if !inst.Found {
			continue
		}
		if !inst.ContentChecked || inst.ContentMatched {
			return inst, nil
		}
		if fallback == nil {
			f := inst
			fallback = &f
		}
	}
	if fallback != nil {
		return *fallback, nil
	}
	return *first, nil
}

// checkInstalledManifest evaluates one manifest's detect rules against the
// filesystem. dir is the manifest's package directory (used as the content
// comparison anchor).
func checkInstalledManifest(in DetectInput, dir string, m *Manifest) (Installed, error) {
	inst := Installed{NameOK: true, ExpectedName: m.Detect.ExpectedName}
	for _, f := range m.Detect.InstalledFiles {
		p, err := expandPath(in, f, "")
		if err != nil {
			continue
		}
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			inst.Found = true
			if inst.InstallPath == "" {
				inst.InstallPath = p
			}
			if m.Detect.ExpectedName != "" {
				base := filepath.Base(p)
				// Accept the expected name as the file itself (opencode:
				// .../plugins/openboss-EYE.js) or as any ancestor directory
				// (workbuddy: .../plugins/openboss-EYE/bin/openboss-EYE.js).
				nameOK := base == m.Detect.ExpectedName
				for parent := filepath.Dir(p); parent != "" && parent != string(filepath.Separator); parent = filepath.Dir(parent) {
					if filepath.Base(parent) == m.Detect.ExpectedName {
						nameOK = true
						break
					}
				}
				if !nameOK {
					inst.NameOK = false
				}
			}
			break
		}
	}
	if !inst.Found {
		return inst, nil
	}
	// Runtime-cache hosts (WorkBuddy): the version in effect is the one the
	// host's install record points at, not the marketplace copy the installer
	// just wrote. Reading the record first keeps a half-applied upgrade
	// visible as "update available" instead of "up to date". A marketplace
	// copy with no runtime entry at all means the host never loaded the
	// plugin, so the install is reported as missing (the wizard offers to
	// install instead of claiming 已是最新).
	home := resolveHome(in, m.HomeCandidates)
	if m.RuntimeCache != nil {
		inst.Version = runtimeCacheInstalledVersion(in, home, m.RuntimeCache)
		if inst.Version == "" {
			inst.Found = false
			return inst, nil
		}
	}
	if inst.Version == "" {
		for _, f := range m.Detect.VersionFiles {
			p, err := expandPath(in, f, "")
			if err != nil {
				continue
			}
			if info, err := os.Stat(p); err == nil && !info.IsDir() {
				src, err := readManifestFileCapped(p)
				if err != nil {
					continue
				}
				if m.Detect.VersionRegex != "" {
					re, err := regexp.Compile(m.Detect.VersionRegex)
					if err != nil {
						return inst, fmt.Errorf("installer: bad versionRegex for %s: %w", m.Agent, err)
					}
					if match := re.FindSubmatch(src); len(match) >= 2 {
						inst.Version = string(match[1])
					}
				}
				break
			}
		}
	}
	// 内容一致性比对（用户规则，2026-09-05）：文件存在 ≠ 与存档一致。以安装
	// 清单里的 copy/copyDir 为锚，把已安装文件与版本包内的存档逐字节比对；
	// 再比安装 bundle 自报版本与 manifest 版本。比对不上（存档缺失、路径对
	// 不上）记 unknown，不武断判为过期。
	contentChecked, contentMatched := compareInstalledWithArchive(in, dir, m, inst.InstallPath)
	if inst.Version != "" && m.Version != "" && inst.Version != m.Version {
		contentChecked = true
		contentMatched = false
	}
	inst.ContentChecked = contentChecked
	inst.ContentMatched = contentMatched
	inst.ArchiveVersion = m.Version
	return inst, nil
}

// compareInstalledWithArchive byte-compares the detected install against the
// archive payload shipped in the EYE package tree (EYE/<agent>/<pluginDir>).
// The anchor is the install manifest's copy/copyDir operations: the op whose
// destination covers installPath decides which archive file(s) to compare.
// Expansion mirrors BuildPlan exactly (resolveHome + <home>/$XDG guards), so
// a manifest whose dst uses "<home>" compares correctly. checked=false means
// no comparable archive was found (missing files, expansions failing) —
// callers must treat the result as unknown.
func compareInstalledWithArchive(in DetectInput, manifestDir string, m *Manifest, installPath string) (checked, matched bool) {
	srcRoot := filepath.Join(manifestDir, m.PluginDir)
	home := resolveHome(in, m.HomeCandidates)
	for _, op := range m.Operations {
		switch op.Op {
		case "copy":
			dstAbs, err := expandPath(in, op.Dst, home)
			if err != nil || strings.Contains(dstAbs, "$XDG_CONFIG_HOME") || dstAbs != installPath {
				continue
			}
			srcFile := filepath.Join(srcRoot, op.Src)
			archived, err := os.ReadFile(srcFile)
			if err != nil {
				return false, false
			}
			installed, err := os.ReadFile(installPath)
			if err != nil {
				return false, false
			}
			return true, bytes.Equal(archived, installed)
		case "copyDir":
			dstAbs, err := expandPath(in, op.Dst, home)
			if err != nil || strings.Contains(dstAbs, "$XDG_CONFIG_HOME") {
				continue
			}
			rel, err := filepath.Rel(dstAbs, installPath)
			if err != nil || strings.HasPrefix(rel, "..") {
				continue
			}
			srcFile := filepath.Join(srcRoot, op.Src, rel)
			archived, err := os.ReadFile(srcFile)
			if err != nil {
				return false, false
			}
			installed, err := os.ReadFile(installPath)
			if err != nil {
				return false, false
			}
			return true, bytes.Equal(archived, installed)
		}
	}
	return false, false
}

// expandPath expands $HOME, $XDG_CONFIG_HOME, ~ and the "<home>" placeholder
// in a manifest path. home substitutes "<home>" (pass "" to leave it intact).
// A path referencing $XDG_CONFIG_HOME while that variable is unset expands to
// the sentinel value "$XDG_CONFIG_HOME" (callers treat it as "candidate not
// applicable" and skip the operation).
func expandPath(in DetectInput, p, home string) (string, error) {
	if in.HomeDir == "" {
		return "", fmt.Errorf("HOME is not set")
	}
	xdg := in.XDGConfigHome
	if xdg == "" {
		// Keep the literal variable so BuildPlan can detect "not applicable"
		// and skip the candidate instead of silently falling back.
		xdg = "$XDG_CONFIG_HOME"
	}
	replacer := strings.NewReplacer(
		"~", in.HomeDir,
		"$HOME", in.HomeDir,
		"$XDG_CONFIG_HOME", xdg,
	)
	out := replacer.Replace(p)
	if home != "" {
		out = strings.ReplaceAll(out, "<home>", home)
	}
	return filepath.Clean(out), nil
}

// expandJSONValueHome expands "$HOME" / "<home>" placeholders inside every
// string of a jsonSet value against the resolved home directories. Hosts that
// read the written config verbatim (newer WorkBuddy reading
// known_marketplaces.json expands nothing) need absolute paths on disk, and
// only the install-time environment knows the user's home. Values without a
// placeholder are returned byte-for-byte; a missing HOME leaves the literal
// text in place rather than failing the whole plan.
func expandJSONValueHome(raw json.RawMessage, in DetectInput, home string) (json.RawMessage, error) {
	if !bytes.Contains(raw, []byte("$HOME")) && !bytes.Contains(raw, []byte("<home>")) {
		return raw, nil
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, err
	}
	v = expandJSONStrings(v, in.HomeDir, home)
	out, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// expandJSONStrings walks a decoded JSON value, expanding the home
// placeholders inside every string. Only these exact tokens are substituted
// (never "~"): a jsonSet value may legitimately contain tildes in prose.
func expandJSONStrings(v any, homeDir, home string) any {
	switch t := v.(type) {
	case string:
		if homeDir != "" {
			t = strings.ReplaceAll(t, "$HOME", homeDir)
		}
		if home != "" {
			t = strings.ReplaceAll(t, "<home>", home)
		}
		return t
	case []any:
		for i := range t {
			t[i] = expandJSONStrings(t[i], homeDir, home)
		}
		return t
	case map[string]any:
		for k := range t {
			t[k] = expandJSONStrings(t[k], homeDir, home)
		}
		return t
	default:
		return v
	}
}
