// Versioned agent packages: EYE/<agent>/ holds one subfolder per selectable
// plugin version plus a versions.json index that maps each subfolder to the
// agent-software version interval it serves and defines the display order.
// The subfolder name is a free-form display label — it is never parsed and
// never becomes part of the agent identity (every version's manifest declares
// the same agent name). A package without version subfolders keeps the
// single-version layout (manifest.json directly under EYE/<agent>/).
package installer

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// VersionsFile is the version index filename inside a versioned agent dir.
const VersionsFile = "versions.json"

// versionSpecJSON is one entry of versions.json. The array order is the
// display order of the version table.
type versionSpecJSON struct {
	Folder  string `json:"folder"`
	Version string `json:"version"`
}

// VersionEntry is one selectable version of a versioned agent package.
type VersionEntry struct {
	// Label is the version subfolder name, verbatim — the display label in
	// the UI.
	Label string
	// Dir is the absolute version package directory.
	Dir string
	// Manifest is the loaded manifest of the version package.
	Manifest *Manifest
	// Range is the parsed agent-version interval from versions.json (nil when
	// the folder is missing from the index or its interval is unparsable).
	Range *VersionRange
}

// Package is a resolved agent package: either single-version (manifest.json
// directly under EYE/<agent>/) or versioned (subfolders + versions.json).
type Package struct {
	// Agent is the package (and agent) name; for versioned packages every
	// version's manifest declares this same agent.
	Agent string
	// Dir is the absolute package root EYE/<agent>.
	Dir string
	// Versioned reports whether the package uses the version-subfolder layout.
	Versioned bool
	// Manifest is the loaded manifest of a single-version package.
	Manifest *Manifest
	// Versions are the selectable versions of a versioned package, in display
	// order: versions.json order first, then any valid extra folders by name.
	// Disabled ("*disabled") and invalid (no parseable manifest) folders are
	// omitted.
	Versions []VersionEntry
}

// hasManifestFile reports whether dir holds a top-level manifest.json.
func hasManifestFile(dir string) bool {
	info, err := os.Stat(filepath.Join(dir, ManifestFile))
	return err == nil && !info.IsDir()
}

// isDisabledName reports whether a folder name is deactivated by the
// trailing "disabled" convention (e.g. "OpenCode 1.x.disabled"). A disabled
// folder never shows in the version table; when disabling leaves no selectable
// version, the whole agent disappears from the catalog.
func isDisabledName(name string) bool {
	return strings.HasSuffix(name, "disabled")
}

// isHiddenName reports folder names that are never version packages.
func isHiddenName(name string) bool {
	return strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_")
}

// ResolvePackage resolves one agent's installable package from the EYE root:
// a single-version package when manifest.json sits directly under
// EYE/<agent>/, otherwise a versioned package assembled from its valid
// subfolders. ErrAgentNotSupported when neither layout yields content.
func ResolvePackage(in DetectInput, agent string) (*Package, error) {
	roots, err := packageRoots(in)
	if err != nil {
		return nil, err
	}
	var dir string
	for _, root := range roots {
		candidate := filepath.Join(root, agent)
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			dir = candidate
			break
		}
	}
	if dir == "" {
		return nil, fmt.Errorf("%w: %s", ErrAgentNotSupported, agent)
	}
	if hasManifestFile(dir) {
		m, err := LoadManifest(dir)
		if err != nil {
			return nil, err
		}
		return &Package{Agent: agent, Dir: dir, Manifest: m}, nil
	}
	entries := versionEntries(dir, agent)
	if len(entries) == 0 {
		return nil, fmt.Errorf("%w: %s (no valid version folder)", ErrAgentNotSupported, agent)
	}
	return &Package{Agent: agent, Dir: dir, Versioned: true, Versions: entries}, nil
}

// versionEntries lists the valid, non-disabled version subfolders of a
// versioned package, ordered by versions.json then by folder name. The index
// is read best-effort at runtime (the build gate guarantees consistency):
// folders missing from a broken index still list, just without a range.
func versionEntries(dir, agent string) []VersionEntry {
	var specs []versionSpecJSON
	if data, err := os.ReadFile(filepath.Join(dir, VersionsFile)); err == nil {
		_ = json.Unmarshal(data, &specs) // best effort; the build gate validates the file
	}
	specRange := make(map[string]*VersionRange, len(specs))
	order := make([]string, 0, len(specs))
	for _, s := range specs {
		if s.Folder == "" || isHiddenName(s.Folder) || isDisabledName(s.Folder) {
			continue
		}
		if _, seen := specRange[s.Folder]; seen {
			continue
		}
		var r *VersionRange
		if s.Version != "" {
			if parsed, err := ParseVersionRange(s.Version); err == nil {
				r = parsed
			}
		}
		specRange[s.Folder] = r
		order = append(order, s.Folder)
	}

	diskSet := map[string]bool{}
	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			name := e.Name()
			if !e.IsDir() || isHiddenName(name) || isDisabledName(name) {
				continue
			}
			diskSet[name] = true
		}
	}
	extra := make([]string, 0, len(diskSet))
	for name := range diskSet {
		if _, listed := specRange[name]; !listed {
			extra = append(extra, name)
		}
	}
	sort.Strings(extra)

	out := make([]VersionEntry, 0, len(order)+len(extra))
	for _, name := range append(order, extra...) {
		if !diskSet[name] {
			continue // indexed but missing on disk: not selectable
		}
		entryDir := filepath.Join(dir, name)
		m, err := loadManifest(entryDir, agent)
		if err != nil {
			continue // no valid plugin content: never loaded or shown
		}
		out = append(out, VersionEntry{Label: name, Dir: entryDir, Manifest: m, Range: specRange[name]})
	}
	return out
}

// Pick returns the entry with the given label, or the first entry when label
// is empty. An unknown label is an error so a stale UI selection fails loudly
// instead of silently installing a different version.
func (p *Package) Pick(label string) (VersionEntry, error) {
	if !p.Versioned {
		return VersionEntry{}, fmt.Errorf("installer: agent %s is not versioned", p.Agent)
	}
	if len(p.Versions) == 0 {
		return VersionEntry{}, fmt.Errorf("installer: agent %s has no installable version", p.Agent)
	}
	if label == "" {
		return p.Versions[0], nil
	}
	for _, e := range p.Versions {
		if e.Label == label {
			return e, nil
		}
	}
	return VersionEntry{}, fmt.Errorf("installer: agent %s has no version %q", p.Agent, label)
}

// ResolveManifest returns the manifest (and its directory + version label) to
// act on for an agent and an optional version label. Single-version packages
// ignore the label; versioned packages pick the label (or the first entry
// when empty).
func ResolveManifest(in DetectInput, agent, version string) (*Manifest, string, string, error) {
	pkg, err := ResolvePackage(in, agent)
	if err != nil {
		return nil, "", "", err
	}
	if !pkg.Versioned {
		return pkg.Manifest, pkg.Dir, "", nil
	}
	entry, err := pkg.Pick(version)
	if err != nil {
		return nil, "", "", err
	}
	return entry.Manifest, entry.Dir, entry.Label, nil
}
