// Manifest-driven openboss-EYE plugin installation.
//
// Each supported agent owns a directory under the EYE package root
// (EYE/<agent>/). That directory contains:
//
//   - plugin/      — the files to install (the "payload")
//   - manifest.json — declarative install instructions (see Manifest)
//
// Everything center knows about an agent's openboss-EYE plugin — which agents
// are supported, where the payload lives, how to install it, how to detect an
// existing install and its version, and the expected plugin name — comes from
// scanning EYE/<agent>/manifest.json. No agent-specific layout knowledge is
// hardcoded in the installer or the HTTP handlers.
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
	// AgentCompatible is the bracket "[min,max]" version range of the agent
	// software this plugin supports (either bound optional: "[,0.2.2]",
	// "[2.0.1,]", "[1.2.3,1.3.1.3]"). Empty means no version gate. Center
	// refuses to install when the installed agent's version falls outside
	// the range; uninstall ignores it entirely (residual scan always runs).
	AgentCompatible string `json:"agentCompatible,omitempty"`
	// Operations is the ordered install action list.
	Operations []Operation `json:"operations"`
	// Uninstall is the optional explicit uninstall action list. When
	// present it replaces the default reversed-install uninstall plan.
	Uninstall []Operation `json:"uninstall,omitempty"`
	// Detect describes how center reports the plugin's install state.
	Detect DetectSpec `json:"detect"`
	// Restart optionally names a process to restart after install.
	Restart *RestartSpec `json:"restart,omitempty"`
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
	// "plugins.entries.openclaw-EYE".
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
	// e.g. "openboss-EYE.js" or "openclaw-EYE". center reports a naming
	// violation when an install is found somewhere that does not match it.
	ExpectedName string `json:"expectedName"`
}

// RestartSpec names the process to restart after installation.
type RestartSpec struct {
	Process string `json:"process"`
}

// Plan is the resolved, ready-to-apply form of a Manifest: every path has been
// expanded against the runtime environment.
type Plan struct {
	// Agent is the agent this plan installs.
	Agent string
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

// Installed is the detection result for one agent.
type Installed struct {
	// Found reports whether any installed file exists.
	Found bool
	// NameOK reports whether the found install matches the expected name rule.
	NameOK bool
	// Version is the version read from a version file, or "" when unreadable.
	Version string
	// InstallPath is the first detected installed file path, or "".
	InstallPath string
	// ExpectedName is the manifest's naming rule (detect.expectedName),
	// e.g. "openboss-EYE.js" or "openclaw-EYE".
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
// returns the sorted list of agent names that ship a manifest.json. An agent
// present in both roots is listed once (the EYE copy wins). Each
// subdirectory with a manifest is one supported agent.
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
			// Underscore-prefixed directories (_source, _compatible, ...) are
			// shared plumbing, never agent packages; skip them so they never
			// surface as supported agents.
			if strings.HasPrefix(e.Name(), "_") {
				continue
			}
			// Directories whose name ends in "disabled" (e.g.
			// opencode-v1.disabled) are deactivated eye packages: never listed
			// in the catalog and never installable.
			if strings.HasSuffix(e.Name(), "disabled") {
				continue
			}
			if info, err := os.Stat(filepath.Join(root, e.Name(), ManifestFile)); err == nil && !info.IsDir() {
				if !seen[e.Name()] {
					seen[e.Name()] = true
					agents = append(agents, e.Name())
				}
			}
		}
	}
	sort.Strings(agents)
	return agents, nil
}

// AgentDir returns the absolute agent directory for a supported agent,
// searching the EYE package root, or
// ErrAgentNotSupported when no root ships the agent's manifest. The manifest
// is validated with the same rule as before: its agent field must equal the
// directory name.
func AgentDir(in DetectInput, agent string) (string, error) {
	roots, err := packageRoots(in)
	if err != nil {
		return "", err
	}
	for _, root := range roots {
		dir := filepath.Join(root, agent)
		if info, err := os.Stat(filepath.Join(dir, ManifestFile)); err == nil && !info.IsDir() {
			return dir, nil
		}
	}
	return "", fmt.Errorf("%w: %s", ErrAgentNotSupported, agent)
}

// LoadManifest reads and validates EYE/<agent>/manifest.json.
func LoadManifest(dir string) (*Manifest, error) {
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
	if filepath.Base(dir) != m.Agent {
		return nil, fmt.Errorf("installer: %s: agent %q does not match directory %q", path, m.Agent, filepath.Base(dir))
	}
	if m.PluginDir == "" {
		m.PluginDir = "plugin"
	}
	if _, err := ParseAgentCompatible(m.AgentCompatible); err != nil {
		return nil, fmt.Errorf("installer: %s: %w", path, err)
	}
	return &m, nil
}

// BuildPlan loads the agent's manifest and expands every operation path
// against the runtime environment, producing an executable Plan. The
// "<home>" placeholder resolves to the first existing HomeCandidate (or the
// first candidate when none exist yet).
func BuildPlan(in DetectInput, agent string) (*Plan, error) {
	dir, err := AgentDir(in, agent)
	if err != nil {
		return nil, err
	}
	m, err := LoadManifest(dir)
	if err != nil {
		return nil, err
	}
	pluginDir := filepath.Join(dir, m.PluginDir)
	if info, err := os.Stat(pluginDir); err != nil || !info.IsDir() {
		return nil, fmt.Errorf("installer: plugin dir %q missing: %w", pluginDir, err)
	}
	home := resolveHome(in, m.HomeCandidates)
	plan := &Plan{
		Agent:       m.Agent,
		Manifest:    m,
		ManifestDir: dir,
		PluginDir:   pluginDir,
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
	return plan, nil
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

// CheckInstalled evaluates the manifest's detect rules for the agent and
// reports whether an install exists, whether its name matches the rule, and
// the version read from the bundle.
func CheckInstalled(in DetectInput, agent string) (Installed, error) {
	dir, err := AgentDir(in, agent)
	if err != nil {
		return Installed{}, err
	}
	m, err := LoadManifest(dir)
	if err != nil {
		return Installed{}, err
	}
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
				// (openclaw: .../extensions/openclaw-EYE/dist/index.js).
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
					return inst, fmt.Errorf("installer: bad versionRegex for %s: %w", agent, err)
				}
				if match := re.FindSubmatch(src); len(match) >= 2 {
					inst.Version = string(match[1])
				}
			}
			break
		}
	}
	// 内容一致性比对（用户规则，2026-09-05）：文件存在 ≠ 与存档一致。以安装
	// 清单里的 copy/copyDir 为锚，把已安装文件与 EYE/<agent>/<pluginDir> 的
	// 存档逐字节比对；再比安装 bundle 自报版本与 manifest 版本。比对不上
	// （存档缺失、路径对不上）记 unknown，不武断判为过期。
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
