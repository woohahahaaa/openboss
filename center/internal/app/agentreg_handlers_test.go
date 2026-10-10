package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/agentregistry"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// writeVersionedEyePackage lays out EYE/<agent>/ with a versions.json index
// and one minimal manifest per version folder. The specs are written in the
// given display order.
func writeVersionedEyePackage(t *testing.T, eyeRoot, agent string, folders ...string) {
	t.Helper()
	type spec struct {
		Folder  string `json:"folder"`
		Version string `json:"version"`
	}
	specs := make([]spec, 0, len(folders))
	for _, folder := range folders {
		specs = append(specs, spec{Folder: folder, Version: "[2,)"})
		dir := filepath.Join(eyeRoot, agent, folder)
		if err := os.MkdirAll(filepath.Join(dir, "plugin"), 0o755); err != nil {
			t.Fatal(err)
		}
		manifest := map[string]any{
			"agent":     agent,
			"version":   "1.0.0",
			"pluginDir": "plugin",
			"operations": []map[string]any{{
				"op":  "copy",
				"src": "bundle.js",
				"dst": "<home>/plugins/" + agent + "-bundle.js",
			}},
			"detect": map[string]any{
				"installedFiles": []string{"$HOME/.config/opencode/plugins/" + agent + "-bundle.js"},
				"versionFiles":   []string{"$HOME/.config/opencode/plugins/" + agent + "-bundle.js"},
				"versionRegex":   `EYE_VERSION\s*=\s*"([^"]+)"`,
				"expectedName":   agent + "-bundle.js",
			},
		}
		data, err := json.Marshal(manifest)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "plugin", "bundle.js"), []byte(`EYE_VERSION = "1.0.0"`), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	index, err := json.Marshal(specs)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(eyeRoot, agent, "versions.json"), index, 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestAgentCatalogListsVersionsInIndexOrder pins the versioned-package
// contract of GET /api/agent/catalog: the agent lists once under its own
// name, its version subfolders appear as ordered label entries, and a
// single-version agent keeps the flat version field.
func TestAgentCatalogListsVersionsInIndexOrder(t *testing.T) {
	eyeRoot := t.TempDir()
	writeVersionedEyePackage(t, eyeRoot, "eyetest", "second", "first")

	// A single-version agent next to the versioned one.
	singleDir := filepath.Join(eyeRoot, "flatagent")
	if err := os.MkdirAll(filepath.Join(singleDir, "plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(singleDir, "plugin", "bundle.js"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	flatManifest := map[string]any{
		"agent":     "flatagent",
		"version":   "9.9.9",
		"pluginDir": "plugin",
		"operations": []map[string]any{{
			"op":   "remove",
			"path": "$HOME/.config/opencode/plugins/never.js",
		}},
	}
	data, err := json.Marshal(flatManifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(singleDir, "manifest.json"), data, 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv("OPENBOSS_EYE_DIR", eyeRoot)

	ws := wsserver.New(wsserver.Config{})
	registerAgentRegistryHandlers(ws, agentregistry.New(filepath.Join(t.TempDir(), "agents.json")))
	server := httptest.NewServer(ws.Handler())
	defer server.Close()

	res, err := http.Get(server.URL + "/api/agent/catalog")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var body struct {
		Agents []struct {
			Agent    string `json:"agent"`
			Version  string `json:"version"`
			Versions []struct {
				Label   string `json:"label"`
				Version string `json:"version"`
			} `json:"versions"`
		} `json:"agents"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}

	var flat, versioned *struct {
		Agent    string `json:"agent"`
		Version  string `json:"version"`
		Versions []struct {
			Label   string `json:"label"`
			Version string `json:"version"`
		} `json:"versions"`
	}
	for i := range body.Agents {
		switch body.Agents[i].Agent {
		case "flatagent":
			flat = &body.Agents[i]
		case "eyetest":
			versioned = &body.Agents[i]
		}
	}
	if flat == nil || flat.Version != "9.9.9" || len(flat.Versions) != 0 {
		t.Fatalf("flatagent entry = %+v, want version 9.9.9 and no versions", flat)
	}
	if versioned == nil {
		t.Fatal("eyetest missing from catalog")
	}
	if len(versioned.Versions) != 2 {
		t.Fatalf("eyetest versions = %+v, want 2 entries", versioned.Versions)
	}
	if versioned.Versions[0].Label != "second" || versioned.Versions[1].Label != "first" {
		t.Fatalf("version order = %+v, want the versions.json order [second first]", versioned.Versions)
	}
	if versioned.Version != "" {
		t.Fatalf("versioned agent version = %q, want empty (no flat version)", versioned.Version)
	}
}
