// Package codexhooks installs and audits the OpenBoss hooks bundled with the
// ChatGPT/Codex plugin. Plugin installation and hook execution permission are
// deliberately separate: callers must show Inspect's commands to the user and
// obtain explicit consent before calling Authorize.
package codexhooks

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	PluginID       = "openboss-eye@openboss-local"
	pluginSelector = PluginID
	defaultTimeout = 15 * time.Second
)

// Hook is one OpenBoss hook as resolved by the current Codex host.
type Hook struct {
	Key         string `json:"key"`
	EventName   string `json:"eventName"`
	Command     string `json:"command"`
	CurrentHash string `json:"currentHash"`
	Enabled     bool   `json:"enabled"`
	Source      string `json:"source"`
	SourcePath  string `json:"sourcePath"`
	PluginID    string `json:"pluginId"`
	TrustStatus string `json:"trustStatus"`
	TimeoutSec  uint64 `json:"timeoutSec"`
}

// Inspection is the hook review shown to the user before authorization.
type Inspection struct {
	PluginID       string   `json:"pluginId"`
	ConfigPath     string   `json:"configPath"`
	Hooks          []Hook   `json:"hooks"`
	DeclaredEvents []string `json:"declaredEvents"`
	UnloadedEvents []string `json:"unloadedEvents"`
	Warnings       []string `json:"warnings"`
	Errors         []string `json:"errors"`
	AllTrusted     bool     `json:"allTrusted"`
}

// Client talks to the Codex binary installed on this machine.
type Client struct {
	CodexBin string
	HomeDir  string
	Timeout  time.Duration
}

// New resolves the current user's Codex binary and home directory.
func New() (*Client, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil, fmt.Errorf("codex hooks: resolve home: %w", err)
	}
	bin := strings.TrimSpace(os.Getenv("OPENBOSS_CODEX_BIN"))
	if bin == "" {
		bundled := "/Applications/ChatGPT.app/Contents/Resources/codex"
		if info, statErr := os.Stat(bundled); statErr == nil && !info.IsDir() {
			bin = bundled
		} else if found, lookErr := exec.LookPath("codex"); lookErr == nil {
			bin = found
		}
	}
	if bin == "" {
		return nil, errors.New("codex hooks: Codex CLI not found")
	}
	return &Client{CodexBin: bin, HomeDir: home, Timeout: defaultTimeout}, nil
}

// SyncPlugin asks Codex to rebuild its installed cache from the marketplace
// source that Center just wrote. Removing first is intentional: `plugin add`
// alone keeps an already-installed version's cache.
func (c *Client) SyncPlugin(ctx context.Context) error {
	_, _ = c.run(ctx, "plugin", "remove", pluginSelector, "--json")
	out, err := c.run(ctx, "plugin", "add", pluginSelector, "--json")
	if err != nil {
		return fmt.Errorf("codex hooks: install %s: %w (%s)", pluginSelector, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// Inspect asks the current Codex host which OpenBoss hooks it actually loaded.
func (c *Client) Inspect(ctx context.Context, cwd string) (Inspection, error) {
	if cwd == "" {
		cwd = c.HomeDir
	}
	result, err := c.list(ctx, cwd)
	if err != nil {
		return Inspection{}, err
	}
	inspection := Inspection{
		PluginID:   PluginID,
		ConfigPath: filepath.Join(c.HomeDir, ".codex", "config.toml"),
		Warnings:   append([]string(nil), result.Warnings...),
		Errors:     append([]string(nil), result.Errors...),
		AllTrusted: true,
	}
	for _, hook := range result.Hooks {
		if hook.Source != "plugin" || hook.PluginID != PluginID || !hook.Enabled {
			continue
		}
		inspection.Hooks = append(inspection.Hooks, hook)
		if hook.TrustStatus != "trusted" && hook.TrustStatus != "managed" {
			inspection.AllTrusted = false
		}
	}
	if len(inspection.Hooks) == 0 {
		inspection.AllTrusted = false
	}
	sort.Slice(inspection.Hooks, func(i, j int) bool {
		return inspection.Hooks[i].EventName < inspection.Hooks[j].EventName
	})
	inspection.DeclaredEvents = declaredEvents(inspection.Hooks)
	loaded := make(map[string]bool, len(inspection.Hooks))
	for _, hook := range inspection.Hooks {
		loaded[normalizeEvent(hook.EventName)] = true
	}
	for _, event := range inspection.DeclaredEvents {
		if !loaded[normalizeEvent(event)] {
			inspection.UnloadedEvents = append(inspection.UnloadedEvents, event)
		}
	}
	return inspection, nil
}

// Authorize writes only the freshly re-read hashes for the explicitly selected
// OpenBoss hook keys, then starts a new Codex app-server process to verify the
// resulting trust state.
func (c *Client) Authorize(ctx context.Context, cwd string, keys []string) (Inspection, error) {
	if len(keys) == 0 {
		return Inspection{}, errors.New("codex hooks: no hook keys selected")
	}
	selected := make(map[string]bool, len(keys))
	for _, key := range keys {
		if key == "" || strings.ContainsAny(key, "\r\n\"") {
			return Inspection{}, fmt.Errorf("codex hooks: invalid hook key %q", key)
		}
		selected[key] = true
	}
	current, err := c.Inspect(ctx, cwd)
	if err != nil {
		return Inspection{}, err
	}
	hashes := make(map[string]string, len(selected))
	for _, hook := range current.Hooks {
		if selected[hook.Key] {
			if hook.CurrentHash == "" {
				return Inspection{}, fmt.Errorf("codex hooks: hook %q has no current hash", hook.Key)
			}
			hashes[hook.Key] = hook.CurrentHash
		}
	}
	if len(hashes) != len(selected) {
		return Inspection{}, errors.New("codex hooks: one or more selected hooks are no longer loaded")
	}
	if err := mergeTrustedHashes(current.ConfigPath, hashes); err != nil {
		return Inspection{}, err
	}
	verified, err := c.Inspect(ctx, cwd)
	if err != nil {
		return Inspection{}, err
	}
	for _, hook := range verified.Hooks {
		if selected[hook.Key] && hook.TrustStatus != "trusted" && hook.TrustStatus != "managed" {
			return verified, fmt.Errorf("codex hooks: hook %q remains %s", hook.Key, hook.TrustStatus)
		}
	}
	return verified, nil
}

// AutoAuthorize 装完插件后一次把授权做完：Inspect → 取当前已加载的全部
// OpenBoss hook key → Authorize。安装流程直接调它，用户不用再单独点一次。
//
// 失败时把能拿到的 Inspection 一起返回（可能为零值），调用方用它渲染"这一步
// 没成功、可以手动重试"的明细——文件已经装好了，不该因此让整个安装失败。
func (c *Client) AutoAuthorize(ctx context.Context, cwd string) (Inspection, error) {
	inspection, err := c.Inspect(ctx, cwd)
	if err != nil {
		return Inspection{}, err
	}
	if inspection.AllTrusted {
		return inspection, nil
	}
	if len(inspection.Hooks) == 0 {
		return inspection, errors.New("codex hooks: 没有发现已加载的 OpenBoss hooks（插件可能还没生效）")
	}
	keys := make([]string, 0, len(inspection.Hooks))
	for _, hook := range inspection.Hooks {
		keys = append(keys, hook.Key)
	}
	return c.Authorize(ctx, cwd, keys)
}

type listResult struct {
	Hooks    []Hook
	Warnings []string
	Errors   []string
}

func (c *Client) list(ctx context.Context, cwd string) (listResult, error) {
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(runCtx, c.CodexBin, "app-server", "--stdio") // #nosec G204 -- resolved local Codex binary
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return listResult{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return listResult{}, err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return listResult{}, fmt.Errorf("codex hooks: start app-server: %w", err)
	}
	encoder := json.NewEncoder(stdin)
	if err := encoder.Encode(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{
			"clientInfo":   map[string]string{"name": "openboss-center", "version": "1"},
			"capabilities": map[string]bool{"experimentalApi": true},
		},
	}); err != nil {
		return listResult{}, err
	}
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 64<<10), 4<<20)
	if _, err := scanResponse(scanner, 1); err != nil {
		return listResult{}, fmt.Errorf("codex hooks: initialize: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	_ = encoder.Encode(map[string]any{"jsonrpc": "2.0", "method": "initialized", "params": map[string]any{}})
	if err := encoder.Encode(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "hooks/list",
		"params": map[string]any{"cwds": []string{cwd}},
	}); err != nil {
		return listResult{}, err
	}
	raw, err := scanResponse(scanner, 2)
	_ = stdin.Close()
	cancel()
	_ = cmd.Wait()
	if err != nil {
		return listResult{}, fmt.Errorf("codex hooks: hooks/list: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	var response struct {
		Data []struct {
			Hooks    []Hook   `json:"hooks"`
			Warnings []string `json:"warnings"`
			Errors   []struct {
				Message string `json:"message"`
				Path    string `json:"path"`
			} `json:"errors"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &response); err != nil {
		return listResult{}, fmt.Errorf("codex hooks: decode hooks/list: %w", err)
	}
	var out listResult
	for _, entry := range response.Data {
		out.Hooks = append(out.Hooks, entry.Hooks...)
		out.Warnings = append(out.Warnings, entry.Warnings...)
		for _, item := range entry.Errors {
			out.Errors = append(out.Errors, strings.TrimSpace(item.Path+": "+item.Message))
		}
	}
	return out, nil
}

func scanResponse(scanner *bufio.Scanner, id int) (json.RawMessage, error) {
	for scanner.Scan() {
		var envelope struct {
			ID     json.RawMessage `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(scanner.Bytes(), &envelope) != nil || string(envelope.ID) != fmt.Sprint(id) {
			continue
		}
		if envelope.Error != nil {
			return nil, fmt.Errorf("rpc %d: %s", envelope.Error.Code, envelope.Error.Message)
		}
		return envelope.Result, nil
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return nil, errors.New("app-server closed before response")
}

func (c *Client) run(ctx context.Context, args ...string) ([]byte, error) {
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return exec.CommandContext(runCtx, c.CodexBin, args...).CombinedOutput() // #nosec G204 -- resolved local Codex binary, fixed caller args
}

func declaredEvents(hooks []Hook) []string {
	for _, hook := range hooks {
		if hook.SourcePath == "" {
			continue
		}
		data, err := os.ReadFile(hook.SourcePath)
		if err != nil {
			continue
		}
		var doc struct {
			Hooks map[string]json.RawMessage `json:"hooks"`
		}
		if json.Unmarshal(data, &doc) != nil {
			continue
		}
		events := make([]string, 0, len(doc.Hooks))
		for event := range doc.Hooks {
			events = append(events, event)
		}
		sort.Strings(events)
		return events
	}
	return nil
}

func normalizeEvent(event string) string {
	return strings.ToLower(strings.NewReplacer("_", "", "-", "", ".", "").Replace(event))
}

func mergeTrustedHashes(path string, hashes map[string]string) error {
	data, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("codex hooks: read %s: %w", path, err)
	}
	content := string(data)
	for key, hash := range hashes {
		if !strings.HasPrefix(hash, "sha256:") || strings.ContainsAny(hash, "\r\n\"") {
			return fmt.Errorf("codex hooks: invalid hash for %q", key)
		}
		content = upsertTrustSection(content, key, hash)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if len(data) > 0 {
		if err := os.WriteFile(path+".bak-openboss-hooks", data, 0o600); err != nil {
			return fmt.Errorf("codex hooks: backup %s: %w", path, err)
		}
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".config.toml.openboss-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("codex hooks: replace %s: %w", path, err)
	}
	return nil
}

func upsertTrustSection(content, key, hash string) string {
	header := `[hooks.state."` + key + `"]`
	lines := strings.Split(content, "\n")
	for i, line := range lines {
		if strings.TrimSpace(line) != header {
			continue
		}
		end := len(lines)
		for j := i + 1; j < len(lines); j++ {
			trimmed := strings.TrimSpace(lines[j])
			if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
				end = j
				break
			}
		}
		for j := i + 1; j < end; j++ {
			if strings.HasPrefix(strings.TrimSpace(lines[j]), "trusted_hash") {
				lines[j] = `trusted_hash = "` + hash + `"`
				return strings.Join(lines, "\n")
			}
		}
		lines = append(lines[:i+1], append([]string{`trusted_hash = "` + hash + `"`}, lines[i+1:]...)...)
		return strings.Join(lines, "\n")
	}
	content = strings.TrimRight(content, "\n")
	if content != "" {
		content += "\n\n"
	}
	return content + header + "\n" + `trusted_hash = "` + hash + `"` + "\n"
}
