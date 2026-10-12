package plugintest

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// A brand-new record is an unsaved draft seeded with the full checklist and
// the "testing" status.
func TestCreate_seedsUntestedChecklist(t *testing.T) {
	st := New(filepath.Join(t.TempDir(), FileName))
	rec, err := st.Create(1000)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if rec.ID == "" {
		t.Fatal("Create returned an empty ID")
	}
	if rec.Status != StatusTesting {
		t.Fatalf("status = %q, want %q", rec.Status, StatusTesting)
	}
	if rec.Saved {
		t.Fatal("a fresh draft must not be marked saved")
	}
	if len(rec.Items) != len(checklist) {
		t.Fatalf("items = %d, want %d", len(rec.Items), len(checklist))
	}
	for _, it := range rec.Items {
		if it.Result != ResultUntested {
			t.Fatalf("item %q result = %q, want untested", it.Key, it.Result)
		}
	}
}

// Saving with any item still untested leaves the record "testing"; deciding
// every item flips it to "done". Save also stamps 测试时间.
func TestSave_statusAndTestedAt(t *testing.T) {
	st := New(filepath.Join(t.TempDir(), FileName))
	rec, _ := st.Create(1000)

	partial := SaveInput{ID: rec.ID, Agent: "opencode", EyeVersion: "1.2.3", AgentVersion: "2.0.18"}
	for _, it := range rec.Items {
		if it.Key == "user_text" {
			partial.Items = append(partial.Items, Item{Key: it.Key, Result: ResultOK})
		}
	}
	saved, err := st.Save(partial, 2000)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if saved.Status != StatusTesting {
		t.Fatalf("partial save status = %q, want %q", saved.Status, StatusTesting)
	}
	if saved.TestedAtMs != 2000 {
		t.Fatalf("TestedAtMs = %d, want 2000", saved.TestedAtMs)
	}
	if !saved.Saved {
		t.Fatal("saved record must be marked saved")
	}
	if saved.Agent != "opencode" || saved.EyeVersion != "1.2.3" || saved.AgentVersion != "2.0.18" {
		t.Fatalf("fields not persisted: %+v", saved)
	}

	full := SaveInput{ID: rec.ID}
	for i, it := range rec.Items {
		res := ResultOK
		if i%2 == 0 {
			res = ResultFail
		}
		full.Items = append(full.Items, Item{Key: it.Key, Result: res})
	}
	done, err := st.Save(full, 3000)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if done.Status != StatusDone {
		t.Fatalf("full save status = %q, want %q", done.Status, StatusDone)
	}
	if done.TestedAtMs != 3000 {
		t.Fatalf("TestedAtMs = %d, want 3000", done.TestedAtMs)
	}
}

// Unknown keys are dropped and omitted known keys stay untested, so a partial
// payload can never shrink the checklist.
func TestSave_mergesByChecklist(t *testing.T) {
	st := New(filepath.Join(t.TempDir(), FileName))
	rec, _ := st.Create(1000)
	saved, err := st.Save(SaveInput{
		ID: rec.ID,
		Items: []Item{
			{Key: "user_text", Result: ResultOK},
			{Key: "not_a_real_key", Result: ResultFail},
		},
	}, 2000)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if len(saved.Items) != len(checklist) {
		t.Fatalf("items = %d, want %d", len(saved.Items), len(checklist))
	}
	seen := map[string]Result{}
	for _, it := range saved.Items {
		seen[it.Key] = it.Result
	}
	if seen["user_text"] != ResultOK {
		t.Fatalf("user_text = %q, want ok", seen["user_text"])
	}
	if _, ok := seen["not_a_real_key"]; ok {
		t.Fatal("unknown key survived the merge")
	}
	if seen["agent_text"] != ResultUntested {
		t.Fatalf("omitted key agent_text = %q, want untested", seen["agent_text"])
	}
}

// Only saved records reach disk; drafts vanish on reload (center restart).
func TestLoad_persistsSavedOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	st := New(path)
	kept, _ := st.Create(1000)
	if _, err := st.Save(SaveInput{ID: kept.ID, Agent: "opencode"}, 2000); err != nil {
		t.Fatalf("Save: %v", err)
	}
	draft, _ := st.Create(1100)

	reloaded, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if _, ok := reloaded.Get(kept.ID); !ok {
		t.Fatal("saved record did not survive reload")
	}
	if _, ok := reloaded.Get(draft.ID); ok {
		t.Fatal("unsaved draft must not survive a restart")
	}
	got, _ := reloaded.Get(kept.ID)
	if got.Status != StatusTesting || !got.Saved {
		t.Fatalf("reloaded record = %+v", got)
	}
}

// Delete drops both drafts and saved records; persisting the removal.
func TestDelete(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	st := New(path)
	saved, _ := st.Create(1000)
	_, _ = st.Save(SaveInput{ID: saved.ID}, 2000)
	draft, _ := st.Create(1100)

	if err := st.Delete(saved.ID); err != nil {
		t.Fatalf("Delete(saved): %v", err)
	}
	if err := st.Delete(draft.ID); err != nil {
		t.Fatalf("Delete(draft): %v", err)
	}
	if err := st.Delete("nope"); err != ErrNotFound {
		t.Fatalf("Delete(unknown) = %v, want ErrNotFound", err)
	}
	reloaded, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(reloaded.List()) != 0 {
		t.Fatalf("records after delete = %d, want 0", len(reloaded.List()))
	}
}

// List returns newest first regardless of insertion order.
func TestList_newestFirst(t *testing.T) {
	st := New(filepath.Join(t.TempDir(), FileName))
	first, _ := st.Create(1000)
	second, _ := st.Create(2000)
	list := st.List()
	if len(list) != 2 {
		t.Fatalf("list = %d, want 2", len(list))
	}
	if list[0].ID != second.ID || list[1].ID != first.ID {
		t.Fatalf("order = [%s %s], want [%s %s]", list[0].ID, list[1].ID, second.ID, first.ID)
	}
}

// Save on an unknown ID is a not-found, not a silent create.
func TestSave_unknownID(t *testing.T) {
	st := New(filepath.Join(t.TempDir(), FileName))
	if _, err := st.Save(SaveInput{ID: "pt-deadbeef"}, 2000); err != ErrNotFound {
		t.Fatalf("Save(unknown) = %v, want ErrNotFound", err)
	}
}

// The on-disk file is readable JSON with the saved records.
func TestFileShape(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	st := New(path)
	rec, _ := st.Create(1000)
	if _, err := st.Save(SaveInput{ID: rec.ID, Agent: "workbuddy"}, 2000); err != nil {
		t.Fatalf("Save: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var doc struct {
		Records []Record `json:"records"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(doc.Records) != 1 || doc.Records[0].Agent != "workbuddy" {
		t.Fatalf("file records = %+v", doc.Records)
	}
}
