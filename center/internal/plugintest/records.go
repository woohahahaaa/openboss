// Package plugintest stores the "功能测试记录" (feature test records) shown in
// the settings dialog. A record is a purely manual bookkeeping entry: the user
// picks an agent, notes the EYE plugin version and the agent software version,
// then walks a fixed checklist of feature items, marking each 功能正常 /
// 功能异常. Nothing here reads live session data or drives monitoring.
//
// Records live in memory the moment they are created (so a page refresh keeps
// them and the browser can reopen an in-progress entry), but only reach disk
// when the user presses 保存记录 — an unsaved record is a draft that vanishes
// on a center restart. Saved records persist to ~/.openboss/plugin-tests.json.
package plugintest

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// FileName is the records filename inside the OpenBoss state directory.
const FileName = "plugin-tests.json"

// Status values for a record. A record is "testing" until every item has been
// decided and the user saves; then it becomes "done".
const (
	StatusTesting = "testing"
	StatusDone    = "done"
)

// Result is the per-item test outcome.
type Result string

// Item outcomes. ResultUntested is the seeded default.
const (
	ResultUntested Result = "untested"
	ResultOK       Result = "ok"
	ResultFail     Result = "fail"
)

// ErrNotFound is returned when a record ID has no entry.
var ErrNotFound = errors.New("plugintest: record not found")

// Item is one checklist entry within a record.
type Item struct {
	Key    string `json:"key"`
	Label  string `json:"label"`
	Result Result `json:"result"`
}

// Record is one feature-test record. TestedAtMs is the 测试时间 and only moves
// when the user saves; UpdatedAtMs is the backend's last-write time used to
// arbitrate against a stale browser cache.
type Record struct {
	ID           string `json:"id"`
	Agent        string `json:"agent"`
	EyeVersion   string `json:"eyeVersion"`
	AgentVersion string `json:"agentVersion"`
	Status       string `json:"status"`
	TestedAtMs   int64  `json:"testedAtMs"`
	UpdatedAtMs  int64  `json:"updatedAtMs"`
	CreatedAtMs  int64  `json:"createdAtMs"`
	// Saved reports whether the record has been persisted to disk at least
	// once. Unsaved records are drafts held only in memory.
	Saved bool   `json:"saved"`
	Items []Item `json:"items"`
}

// checklist is the fixed feature list seeded into every new record. It mirrors
// the session detail "关键动作检测" grid (SubFunctionPanel.tsx) — keep the two in
// sync when the grid gains items.
var checklist = []Item{
	{Key: "session_query", Label: "获取session基础信息"},
	{Key: "user_text", Label: "用户输入"},
	{Key: "user_boss", Label: "用户调用boss工具"},
	{Key: "agent_text", Label: "Agent输出文字"},
	{Key: "agent_boss", Label: "Agent调用boss工具"},
	{Key: "agent_tool", Label: "Agent调用其他工具"},
	{Key: "session_idle", Label: "session主动停止"},
	{Key: "session_abort", Label: "session被动停止"},
	{Key: "session_deleted", Label: "会话被删除"},
	{Key: "subsession_working", Label: "发现子会话 working"},
	{Key: "subsession_finished", Label: "发现子会话 finished"},
	{Key: "timeout_no_activity", Label: "Center检测到超时无动静"},
	{Key: "send_remind", Label: "Center发送提醒"},
	{Key: "remind_receipt", Label: "Center收到提醒执行回执"},
	{Key: "progress_remind", Label: "进度提醒已发送"},
	{Key: "send_abort", Label: "Center发送终止"},
	{Key: "abort_receipt", Label: "Center收到终止执行回执"},
	{Key: "eye_pairing", Label: "EYE配对动态"},
}

// DefaultItems returns a fresh, fully-untested copy of the checklist.
func DefaultItems() []Item {
	items := make([]Item, len(checklist))
	copy(items, checklist)
	for i := range items {
		items[i].Result = ResultUntested
	}
	return items
}

// Store keeps records in memory and persists saved ones to disk. All methods
// are safe for concurrent use.
type Store struct {
	mu      sync.Mutex
	records map[string]*Record
	path    string
}

// New returns an empty store writing to path.
func New(path string) *Store {
	return &Store{records: map[string]*Record{}, path: path}
}

// Load reads saved records from path. A missing file yields an empty store; a
// corrupt file is reported and the caller should fall back to New.
func Load(path string) (*Store, error) {
	s := New(path)
	raw, err := os.ReadFile(path) // #nosec G304 -- path is derived from the user home dir
	if err != nil {
		if os.IsNotExist(err) {
			return s, nil
		}
		return nil, fmt.Errorf("plugintest: read %q: %w", path, err)
	}
	var doc struct {
		Records []Record `json:"records"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("plugintest: parse %q: %w", path, err)
	}
	for i := range doc.Records {
		r := doc.Records[i]
		if r.ID == "" {
			continue
		}
		r.Saved = true
		if len(r.Items) == 0 {
			r.Items = DefaultItems()
		}
		s.records[r.ID] = &r
	}
	return s, nil
}

// List returns every record (drafts included), newest first.
func (s *Store) List() []Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Record, 0, len(s.records))
	for _, r := range s.records {
		out = append(out, *copyRecord(r))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAtMs != out[j].CreatedAtMs {
			return out[i].CreatedAtMs > out[j].CreatedAtMs
		}
		return out[i].ID > out[j].ID
	})
	return out
}

// Get returns the record with id.
func (s *Store) Get(id string) (Record, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.records[id]
	if !ok {
		return Record{}, false
	}
	return *copyRecord(r), true
}

// Create makes a new unsaved draft seeded with the full checklist and returns
// it. The record is held in memory only until Save persists it.
func (s *Store) Create(nowMs int64) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, err := s.newIDLocked()
	if err != nil {
		return Record{}, err
	}
	r := &Record{
		ID:          id,
		Status:      StatusTesting,
		CreatedAtMs: nowMs,
		UpdatedAtMs: nowMs,
		Saved:       false,
		Items:       DefaultItems(),
	}
	s.records[id] = r
	return *copyRecord(r), nil
}

// SaveInput carries the editable fields the UI sends when 保存记录 is pressed.
// Items are matched to the seeded checklist by key; unknown keys are dropped
// and known-but-missing keys stay untested, so a partial payload can never
// silently shrink the checklist.
type SaveInput struct {
	ID           string `json:"id"`
	Agent        string `json:"agent"`
	EyeVersion   string `json:"eyeVersion"`
	AgentVersion string `json:"agentVersion"`
	Items        []Item `json:"items"`
}

// Save applies the input to the record, recomputes its status, stamps 测试时间
// and persists the store. It returns ErrNotFound for an unknown ID.
func (s *Store) Save(in SaveInput, nowMs int64) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.records[in.ID]
	if !ok {
		return Record{}, ErrNotFound
	}
	r.Agent = in.Agent
	r.EyeVersion = in.EyeVersion
	r.AgentVersion = in.AgentVersion
	r.Items = mergeItems(in.Items)
	r.Status = computeStatus(r.Items)
	r.TestedAtMs = nowMs
	r.UpdatedAtMs = nowMs
	r.Saved = true
	if err := s.saveLocked(); err != nil {
		return Record{}, err
	}
	return *copyRecord(r), nil
}

// Delete removes a record (draft or saved) and persists the change. It returns
// ErrNotFound when the ID is unknown.
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.records[id]
	if !ok {
		return ErrNotFound
	}
	delete(s.records, id)
	if r.Saved {
		return s.saveLocked()
	}
	return nil
}

// computeStatus returns StatusDone once every item has a decided result.
func computeStatus(items []Item) string {
	for _, it := range items {
		if it.Result != ResultOK && it.Result != ResultFail {
			return StatusTesting
		}
	}
	return StatusDone
}

// mergeItems rebuilds the checklist in canonical order, taking the result from
// the matching input item (any invalid result becomes untested).
func mergeItems(in []Item) []Item {
	byKey := make(map[string]Result, len(in))
	for _, it := range in {
		switch it.Result {
		case ResultOK, ResultFail:
			byKey[it.Key] = it.Result
		default:
			byKey[it.Key] = ResultUntested
		}
	}
	out := DefaultItems()
	for i := range out {
		if res, ok := byKey[out[i].Key]; ok {
			out[i].Result = res
		}
	}
	return out
}

// newIDLocked returns an unused short record ID. Callers hold s.mu.
func (s *Store) newIDLocked() (string, error) {
	for i := 0; i < 8; i++ {
		buf := make([]byte, 4)
		if _, err := rand.Read(buf); err != nil {
			return "", fmt.Errorf("plugintest: id: %w", err)
		}
		id := "pt-" + hex.EncodeToString(buf)
		if _, exists := s.records[id]; !exists {
			return id, nil
		}
	}
	return "", errors.New("plugintest: could not allocate a unique id")
}

// saveLocked persists every saved record, atomically. Callers hold s.mu.
func (s *Store) saveLocked() error {
	records := make([]Record, 0, len(s.records))
	for _, r := range s.records {
		if r.Saved {
			records = append(records, *copyRecord(r))
		}
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].CreatedAtMs != records[j].CreatedAtMs {
			return records[i].CreatedAtMs < records[j].CreatedAtMs
		}
		return records[i].ID < records[j].ID
	})
	data, err := json.MarshalIndent(map[string]any{"records": records}, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("plugintest: mkdir %q: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, ".plugin-tests-*")
	if err != nil {
		return fmt.Errorf("plugintest: temp: %w", err)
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
	if err := os.Rename(tmpName, s.path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("plugintest: rename %q: %w", s.path, err)
	}
	return nil
}

// copyRecord deep-copies a record so callers cannot mutate store state.
func copyRecord(r *Record) *Record {
	cp := *r
	cp.Items = append([]Item(nil), r.Items...)
	return &cp
}

// NowMs is the clock the handlers use; exposed so tests can pin time.
func NowMs() int64 { return time.Now().UnixMilli() }
