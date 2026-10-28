// Uninstall support for manifest-driven installs: the manifest's install
// operations are reversed (or an explicit uninstall list is used when the
// manifest declares one), with every file mutation preceded by a backup and
// written atomically so a failed uninstall can be recovered.
package installer

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// reverseOps turns a manifest's install operations into uninstall operations
// by inverting each op:
//
//	copy       → remove the destination file
//	copyDir    → remove the destination tree
//	remove     → no-op (the installed state does not depend on it)
//	modify     → replace `to` back with `from`
//	jsonSet    → remove the dotted key from the target JSON
//	append     → strip the guarded block (by marker)
//	blockReplace → strip the fingerprint block (blockRemove)
//	fetchAgentMd → strip the fingerprint block (blockRemove)
//	blockRemove → no-op
//
// Ops that mutate an existing file (modify/jsonSet/append/blockReplace) are
// executed with backup + atomic write by uninstallRun.
func reverseOps(ops []Operation) []Operation {
	rev := make([]Operation, 0, len(ops))
	for _, op := range ops {
		switch op.Op {
		case "copy", "copyDir", "toolGuide":
			rev = append(rev, Operation{Op: "remove", Path: op.Dst})
		case "modify":
			rev = append(rev, Operation{Op: "modify", Path: op.Path, From: op.To, To: op.From})
		case "jsonSet":
			rev = append(rev, Operation{Op: "jsonSetDelete", Path: op.Path, Key: op.Key})
		case "append":
			rev = append(rev, Operation{Op: "appendRemove", Path: op.Path, Marker: op.Marker, Content: op.Content})
		case "blockReplace":
			rev = append(rev, Operation{Op: "blockRemove", Dst: op.Dst, Path: op.Path, StartMarker: op.StartMarker, EndMarker: op.EndMarker})
		case "fetchAgentMd":
			// fetchAgentMd writes the same fingerprint block as blockReplace
			// (body sourced live from Center); undoing it is the same
			// blockRemove.
			rev = append(rev, Operation{Op: "blockRemove", Dst: op.Dst, Path: op.Path, StartMarker: op.StartMarker, EndMarker: op.EndMarker})
		default:
			// remove / blockRemove / jsonSetDelete (install-time cleanup) /
			// unknown: nothing to undo.
		}
	}
	return rev
}

// UninstallPlan is the resolved uninstall form of a manifest. It prefers the
// manifest's explicit uninstall ops when declared; otherwise it derives the
// plan from reversing the install ops.
type UninstallPlan struct {
	Agent string
	// VersionLabel is the version subfolder the plan was built from for a
	// versioned package ("" for single-version packages).
	VersionLabel string
	Manifest     *Manifest
	ManifestDir  string
	Ops          []OpExec
	// Explicit reports whether the plan came from a declared uninstall list
	// rather than reversed install ops.
	Explicit bool
	// Runtime is the host runtime cache to clean up (nil when the manifest
	// declares none). Uninstall removes the cached version and its record
	// entry so an uninstall leaves no loadable residue behind.
	Runtime *RuntimePlan
}

// UninstallOps returns the uninstall operations for a manifest: the declared
// uninstall list when present, else the reversed install ops.
func UninstallOps(m *Manifest) []Operation {
	if len(m.Uninstall) > 0 {
		return m.Uninstall
	}
	return reverseOps(m.Operations)
}

// BuildUninstallPlan resolves an uninstall plan from the agent's manifest:
// the version matching the explicit label for a versioned package, else the
// detected installed version, else the first entry. Paths are expanded
// against the same environment as install plans.
func BuildUninstallPlan(in DetectInput, agent, version string) (*UninstallPlan, error) {
	pkg, err := ResolvePackage(in, agent)
	if err != nil {
		return nil, err
	}
	if !pkg.Versioned {
		return buildUninstallPlanFromManifest(pkg.Manifest, pkg.Dir, in)
	}
	label := version
	if label == "" {
		if inst, instErr := CheckInstalled(in, agent, ""); instErr == nil && inst.Found {
			label = inst.VersionLabel
		}
	}
	entry, err := pkg.Pick(label)
	if err != nil {
		return nil, err
	}
	plan, err := buildUninstallPlanFromManifest(entry.Manifest, entry.Dir, in)
	if err != nil {
		return nil, err
	}
	plan.VersionLabel = entry.Label
	return plan, nil
}

// buildUninstallPlanFromManifest resolves paths for the uninstall op list.
func buildUninstallPlanFromManifest(m *Manifest, manifestDir string, in DetectInput) (*UninstallPlan, error) {
	// Uninstall ops use the same path expansion as install ops: build a
	// temporary install-style Plan to reuse expandPath against the manifest
	// home candidates, then map the uninstall op list.
	home := resolveHome(in, m.HomeCandidates)
	plan := &UninstallPlan{
		Agent:       m.Agent,
		Manifest:    m,
		ManifestDir: manifestDir,
	}
	if m.RuntimeCache != nil {
		rt, err := expandRuntimeCache(in, home, m.RuntimeCache)
		if err != nil {
			return nil, err
		}
		plan.Runtime = rt
	}
	ops := UninstallOps(m)
	plan.Explicit = len(m.Uninstall) > 0
	expand := func(p string) (string, error) {
		return expandPath(in, p, home)
	}
	for _, op := range ops {
		oe := OpExec{Op: op.Op}
		switch op.Op {
		case "remove":
			path, err := expand(op.Path)
			if err != nil {
				return nil, err
			}
			oe.PathAbs = path
		case "modify":
			path, err := expand(op.Path)
			if err != nil {
				return nil, err
			}
			oe.PathAbs = path
			oe.From, oe.To = op.From, op.To
		case "jsonSetDelete":
			path, err := expand(op.Path)
			if err != nil {
				return nil, err
			}
			oe.PathAbs = path
			oe.Key = op.Key
		case "appendRemove":
			path, err := expand(op.Path)
			if err != nil {
				return nil, err
			}
			oe.PathAbs = path
			oe.Marker = op.Marker
		case "blockRemove":
			// blockRemove targets Dst on derived plans (fetchAgentMd /
			// blockReplace reversal) and Path on legacy ones.
			target := op.Dst
			if target == "" {
				target = op.Path
			}
			path, err := expand(target)
			if err != nil {
				return nil, err
			}
			oe.PathAbs = path
			oe.StartMarker, oe.EndMarker = op.StartMarker, op.EndMarker
		default:
			return nil, fmt.Errorf("installer: unsupported uninstall op %q", op.Op)
		}
		plan.Ops = append(plan.Ops, oe)
	}
	return plan, nil
}

// uninstallBackupDir reserves a unique per-run backup directory for the
// agent. MkdirTemp guarantees uniqueness even when two uninstalls run within
// the same second, which stale timestamp-based names could collide on.
func uninstallBackupDir(agent string) string {
	dir, err := os.MkdirTemp(filepath.Join(os.TempDir(), "openboss-uninstall"), agent+"-")
	if err != nil {
		return filepath.Join(os.TempDir(), "openboss-uninstall", agent, fmt.Sprintf("%d", time.Now().UnixNano()))
	}
	return dir
}

// uninstallRun executes one uninstall operation. File-mutating ops back the
// target up first and write atomically (temp file + rename); delete ops just
// remove, tolerating a missing target.
func uninstallRun(op OpExec, backupDir string) error {
	switch op.Op {
	case "remove":
		if err := os.RemoveAll(op.PathAbs); err != nil {
			return fmt.Errorf("uninstall: remove %s: %w", op.PathAbs, err)
		}
		return nil
	case "modify":
		return backupThenWrite(op, backupDir, func(data []byte) ([]byte, error) {
			if !strings.Contains(string(data), op.From) {
				return nil, fmt.Errorf("uninstall modify: %s does not contain %q", op.PathAbs, op.From)
			}
			return []byte(strings.ReplaceAll(string(data), op.From, op.To)), nil
		})
	case "jsonSetDelete":
		return backupThenWrite(op, backupDir, func(data []byte) ([]byte, error) {
			out, err := jsonKeyDelete(data, op.Key)
			if err != nil {
				return nil, fmt.Errorf("uninstall jsonSetDelete %s: %w", op.PathAbs, err)
			}
			return out, nil
		})
	case "appendRemove":
		return backupThenWrite(op, backupDir, func(data []byte) ([]byte, error) {
			content, ok := appendBlockContent(op)
			if !ok {
				// Fall back to marker-only removal when the manifest did
				// not carry the appended content.
				if !strings.Contains(string(data), op.Marker) {
					return nil, nil
				}
				return []byte(stripAppendedBlock(string(data), op.Marker)), nil
			}
			if !strings.Contains(string(data), content) {
				return nil, nil
			}
			return []byte(stripAppendedBlockByContent(string(data), content)), nil
		})
	case "blockRemove":
		return backupThenWrite(op, backupDir, func(data []byte) ([]byte, error) {
			return []byte(stripAgentMdBlock(string(data), op.StartMarker, op.EndMarker)), nil
		})
	default:
		return fmt.Errorf("uninstall: unsupported op %q", op.Op)
	}
}

// backupThenWrite backs path up into backupDir, applies mutate to the current
// content, and atomically replaces the file (temp file + rename). When mutate
// returns nil the file is left untouched (nothing changed) and the backup is
// discarded.
func backupThenWrite(op OpExec, backupDir string, mutate func([]byte) ([]byte, error)) error {
	data, err := os.ReadFile(op.PathAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if len(data) > maxManifestFileBytes {
		return fmt.Errorf("uninstall target %s too large (%d bytes > %d cap)", op.PathAbs, len(data), maxManifestFileBytes)
	}
	out, err := mutate(data)
	if err != nil {
		return err
	}
	if out == nil {
		return nil // no change: nothing backed up
	}
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		return fmt.Errorf("uninstall backup dir %s: %w", backupDir, err)
	}
	if err := copyFile(op.PathAbs, filepath.Join(backupDir, filepath.Base(op.PathAbs)), 0o644); err != nil {
		return fmt.Errorf("uninstall backup %s: %w", op.PathAbs, err)
	}
	return atomicWriteFile(op.PathAbs, out, 0o644)
}

// atomicWriteFile writes data to path via a temp sibling + rename so a crash
// mid-write never leaves a truncated config behind.
func atomicWriteFile(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".wb-uninstall-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Chmod(tmpName, mode); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

// ApplyUninstall executes the uninstall plan, backing up every mutated file
// into a per-agent, per-run backup directory. The returned string is that
// backup directory ("" when nothing was mutated) so callers can tell the user
// where their pre-uninstall state lives.
func ApplyUninstall(plan *UninstallPlan) (backupDir string, err error) {
	if len(plan.Ops) == 0 && plan.Runtime == nil {
		return "", nil
	}
	backupDir = uninstallBackupDir(plan.Agent)
	for _, op := range plan.Ops {
		if err := uninstallRun(op, backupDir); err != nil {
			return backupDir, err
		}
	}
	// Host runtime cache: drop the cached payload and its record entry, or the
	// host would still be able to load the plugin after uninstall.
	if err := removeRuntimeCache(plan); err != nil {
		return backupDir, err
	}
	// Drop the backup directory when nothing was actually written to it.
	if fi, statErr := os.Stat(backupDir); statErr == nil && fi.IsDir() {
		if entries, readErr := os.ReadDir(backupDir); readErr == nil && len(entries) == 0 {
			_ = os.Remove(backupDir)
			return "", nil
		}
		return backupDir, nil
	}
	return "", nil
}
