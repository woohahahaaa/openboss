// Package port owns TCP port selection for WOGO Central and the small
// ~/.openboss/port handshake file that Bridge reads to find the server.
package port

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"

	"github.com/woohahahaaa/wogo/central/internal/statepath"
	"strconv"
	"strings"
)

// ErrNotFound is returned by Read when the port file does not exist.
var ErrNotFound = errors.New("port: port file not found")

// Allocate returns a bindable TCP port on the loopback interface. A configured
// preferred port is authoritative: if it is occupied, the error is returned so
// a supervisor can retry without moving the running UI proxy to a new port.
// Passing zero requests a kernel-assigned free port.
func Allocate(preferred int) (int, error) {
	if preferred > 0 {
		if ln, err := listen(preferred); err == nil {
			p := ln.Addr().(*net.TCPAddr).Port
			if err := ln.Close(); err != nil {
				return 0, fmt.Errorf("port: close probe listener: %w", err)
			}
			return p, nil
		} else {
			return 0, fmt.Errorf("port: preferred port %d unavailable: %w", preferred, err)
		}
	}
	ln, err := listen(0)
	if err != nil {
		return 0, fmt.Errorf("port: allocate dynamic port: %w", err)
	}
	p := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		return 0, fmt.Errorf("port: close probe listener: %w", err)
	}
	return p, nil
}

// AllocateListener binds a free loopback port and returns the live listener,
// avoiding the bind/close/rebind race that Allocate accepts.
func AllocateListener() (net.Listener, error) {
	ln, err := listen(0)
	if err != nil {
		return nil, fmt.Errorf("port: allocate listener: %w", err)
	}
	return ln, nil
}

// Listen binds the given loopback port and returns the listener.
func Listen(p int) (net.Listener, error) {
	ln, err := listen(p)
	if err != nil {
		return nil, fmt.Errorf("port: listen on %d: %w", p, err)
	}
	return ln, nil
}

// listen is the shared loopback bind helper.
func listen(p int) (net.Listener, error) {
	return net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)))
}

// DefaultPath returns the handshake file path (~/.openboss/port).
func DefaultPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("port: locate home dir: %w", err)
	}
	return statepath.Path(home, "port"), nil
}

// Write stores the port number at path using a temp file plus rename.
func Write(path string, p int) error {
	if p <= 0 {
		return fmt.Errorf("port: refusing to write invalid port %d", p)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("port: create dir for %q: %w", path, err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".port-*.tmp")
	if err != nil {
		return fmt.Errorf("port: create temp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.WriteString(strconv.Itoa(p) + "\n"); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("port: write temp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("port: close temp: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("port: rename temp into %q: %w", path, err)
	}
	return nil
}

// Read returns the port number stored at path, or ErrNotFound if it is absent.
func Read(path string) (int, error) {
	raw, err := os.ReadFile(path) // #nosec G304 -- path is supplied by the caller
	if err != nil {
		if os.IsNotExist(err) {
			return 0, ErrNotFound
		}
		return 0, fmt.Errorf("port: read %q: %w", path, err)
	}
	p, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil {
		return 0, fmt.Errorf("port: parse %q: %w", path, err)
	}
	if p <= 0 {
		return 0, fmt.Errorf("port: invalid port %d in %q", p, path)
	}
	return p, nil
}
