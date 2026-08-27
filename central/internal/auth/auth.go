// Package auth owns the shared OpenBoss plugin-auth token. Central generates
// one random 32-byte hex token at first start and persists it under the state
// dir (~/.openboss/central-token); every new-style plugin reads that file at
// startup and carries the token in its register frame and hook requests.
// Old plugins that never learned about the token are rejected by Central's
// token checks — version control by construction.
package auth

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// FileName is the token file name inside the OpenBoss state directory.
const FileName = "central-token"

// tokenBytes is the entropy of a freshly generated token.
const tokenBytes = 32

// LoadOrCreate returns the token stored at path, generating a fresh random
// token and persisting it atomically (temp file + rename, 0600) when the file
// does not exist yet. An existing non-empty file is read back unchanged, so a
// central restart keeps the same token and connected plugins do not all need
// to re-authenticate.
func LoadOrCreate(path string) (string, error) {
	if tok, err := readTokenFile(path); err == nil {
		return tok, nil
	}
	tok, err := newToken()
	if err != nil {
		return "", err
	}
	if err := writeTokenFile(path, tok); err != nil {
		return "", err
	}
	return tok, nil
}

// readTokenFile returns the trimmed token content of an existing file.
func readTokenFile(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	tok := strings.TrimSpace(string(data))
	if tok == "" {
		return "", fmt.Errorf("auth: empty token file %s", path)
	}
	return tok, nil
}

// newToken generates a 32-byte random token encoded as hex.
func newToken() (string, error) {
	buf := make([]byte, tokenBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("auth: generate token: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

// writeTokenFile persists tok to path atomically with 0600 permissions: the
// token is written to a temp file in the same directory which is then renamed
// over the target, so a reader never observes a partially written token.
func writeTokenFile(path, tok string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("auth: create state dir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, ".central-token-*")
	if err != nil {
		return fmt.Errorf("auth: create temp token file: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op once the rename below commits
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return fmt.Errorf("auth: chmod temp token file: %w", err)
	}
	if _, err := tmp.WriteString(tok); err != nil {
		tmp.Close()
		return fmt.Errorf("auth: write temp token file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("auth: close temp token file: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("auth: commit token file: %w", err)
	}
	return nil
}
