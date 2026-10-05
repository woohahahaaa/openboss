// Package port owns TCP port selection for WOGO Center and the small
// ~/.openboss/port handshake file that Eye reads to find the server.
package port

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"

	"github.com/woohahahaaa/wogo/center/internal/statepath"
	"strconv"
	"strings"
)

// ErrNotFound is returned by Read when the port file does not exist.
var ErrNotFound = errors.New("port: port file not found")

// Allocate returns a bindable TCP port on host. An empty host binds every
// interface (0.0.0.0, the default: the LAN and a user-managed reverse proxy
// can reach Center out of the box); a concrete IP such as "127.0.0.1" pins the
// bind address for users who want machine-only access. A configured
// preferred port is authoritative: if it is occupied, the error is returned so
// a supervisor can retry without moving the running UI proxy to a new port.
// Passing zero requests a kernel-assigned free port.
func Allocate(host string, preferred int) (int, error) {
	if preferred > 0 {
		if ln, err := listen(host, preferred); err == nil {
			p := ln.Addr().(*net.TCPAddr).Port
			if err := ln.Close(); err != nil {
				return 0, fmt.Errorf("port: close probe listener: %w", err)
			}
			return p, nil
		} else {
			return 0, fmt.Errorf("port: preferred port %d unavailable: %w", preferred, err)
		}
	}
	ln, err := listen(host, 0)
	if err != nil {
		return 0, fmt.Errorf("port: allocate dynamic port: %w", err)
	}
	p := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		return 0, fmt.Errorf("port: close probe listener: %w", err)
	}
	return p, nil
}

// AllocateListener binds a free port on host and returns the live listener,
// avoiding the bind/close/rebind race that Allocate accepts. An empty host
// binds every interface.
func AllocateListener(host string) (net.Listener, error) {
	ln, err := listen(host, 0)
	if err != nil {
		return nil, fmt.Errorf("port: allocate listener: %w", err)
	}
	return ln, nil
}

// Listen binds the given port on host and returns the listener. An empty host
// binds every interface.
func Listen(host string, p int) (net.Listener, error) {
	ln, err := listen(host, p)
	if err != nil {
		return nil, fmt.Errorf("port: listen on %d: %w", p, err)
	}
	return ln, nil
}

// defaultBindHost is the bind address used when no host is configured: every
// interface, so the LAN and a reverse proxy can reach Center without extra
// setup. Set config.json bindHost to "127.0.0.1" for machine-only access.
const defaultBindHost = "0.0.0.0"

// listen is the shared bind helper.
func listen(host string, p int) (net.Listener, error) {
	addr, err := bindAddr(host, p)
	if err != nil {
		return nil, err
	}
	return net.Listen("tcp", addr)
}

// bindAddr is the single place that normalizes and validates the bind host:
// an empty host means all interfaces, and a non-empty host must be a literal
// IP so a typo in config fails fast with a clear error instead of a DNS lookup
// at bind time.
func bindAddr(host string, p int) (string, error) {
	if host == "" {
		host = defaultBindHost
	}
	if net.ParseIP(host) == nil {
		return "", fmt.Errorf("port: invalid bind host %q (want an IP such as 127.0.0.1 or 0.0.0.0)", host)
	}
	return net.JoinHostPort(host, strconv.Itoa(p)), nil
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
