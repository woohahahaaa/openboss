// Package connect manages the remote Center endpoint for OpenBoss
// Courier: reading/writing ~/.openboss/center-url, probing reachability,
// and listing the EYE agents bundled into the binary.
package connect

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	cbridge "github.com/woohahahaaa/wogo/center/courier"
)

// Config is the resolved remote Center endpoint.
type Config struct {
	Host string
	Port int
	URL  string
}

// Agent is one installable agent advertised by GET /courier/agents.
type Agent struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// FilePath returns the per-user center-url file path.
func FilePath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		home = "."
	}
	return filepath.Join(home, ".openboss", "center-url")
}

// URLFrom renders the WebSocket endpoint for a Center host and port.
func URLFrom(host string, port int) string {
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return fmt.Sprintf("ws://%s:%d/eye", host, port)
}

// Read parses the center-url file. ok is false when the file is missing,
// empty or malformed.
func Read(centerURLFile string) (*Config, bool) {
	raw, err := os.ReadFile(centerURLFile)
	if err != nil {
		return nil, false
	}
	text := strings.TrimSpace(string(raw))
	u, err := url.Parse(text)
	if err != nil {
		return nil, false
	}
	host := u.Hostname()
	if host == "" || (u.Scheme != "ws" && u.Scheme != "wss") {
		return nil, false
	}
	port := 80
	if u.Scheme == "wss" {
		port = 443
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil {
			return nil, false
		}
		port = n
	}
	return &Config{Host: host, Port: port, URL: text}, true
}

// Write persists the center-url file atomically (tmp + rename). The file
// holds a single URL line.
func Write(cfg Config, centerURLFile string) error {
	dir := filepath.Dir(centerURLFile)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp := centerURLFile + ".tmp"
	if err := os.WriteFile(tmp, []byte(cfg.URL+"\n"), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, centerURLFile)
}

// PingURL reports whether the remote Center's port accepts a TCP
// connection, best-effort, within 2s. Unreachable or timed out just means
// false — it is not treated as an error by the caller.
func PingURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	if u.Host == "" {
		return false
	}
	conn, err := net.DialTimeout("tcp", u.Host, 2*time.Second)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// installInput assembles installer.DetectInput from the current process,
// mirroring center's gatherInstallInputs so the EYE bundle is located the
// same way (OPENBOSS_EYE_DIR override, exe dir, working dir).
func installInput() (cbridge.DetectInput, error) {
	exePath, err := os.Executable()
	if err != nil {
		return cbridge.DetectInput{}, fmt.Errorf("locate self: %w", err)
	}
	exeDir, err := filepath.Abs(filepath.Dir(exePath))
	if err != nil {
		return cbridge.DetectInput{}, fmt.Errorf("resolve exe dir: %w", err)
	}
	wd, err := os.Getwd()
	if err != nil {
		return cbridge.DetectInput{}, fmt.Errorf("get working dir: %w", err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return cbridge.DetectInput{}, fmt.Errorf("get home dir: %w", err)
	}
	return cbridge.DetectInput{
		XDGConfigHome: os.Getenv("XDG_CONFIG_HOME"),
		HomeDir:       home,
		WorkingDir:    wd,
		ExeDir:        exeDir,
		Env:           os.Environ(),
	}, nil
}

// ListAgents returns the sorted names of EYE agents bundled into the
// binary (installer.SupportedAgents).
func ListAgents() ([]string, error) {
	in, err := installInput()
	if err != nil {
		return nil, err
	}
	return cbridge.SupportedAgents(in)
}

// ListAgentsWithVersions returns each installable agent plus the version
// declared in its manifest (best-effort; "" when the manifest cannot be
// read).
func ListAgentsWithVersions() ([]Agent, error) {
	in, err := installInput()
	if err != nil {
		return nil, err
	}
	names, err := cbridge.SupportedAgents(in)
	if err != nil {
		return nil, err
	}
	agents := make([]Agent, 0, len(names))
	for _, name := range names {
		version := ""
		if dir, dirErr := cbridge.AgentDir(in, name); dirErr == nil {
			if m, loadErr := cbridge.LoadManifest(dir); loadErr == nil {
				version = m.Version
			}
		}
		agents = append(agents, Agent{Name: name, Version: version})
	}
	return agents, nil
}