package selfupdate

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCompare(t *testing.T) {
	cases := []struct {
		a, b string
		want int
		ok   bool
	}{
		{"0.36.0", "0.35.0", 1, true},
		{"0.35.0", "0.36.0", -1, true},
		{"0.36.0", "0.36.0", 0, true},
		{"v0.36", "0.35.9", 1, true},
		{"1.0", "1.0.0", 0, true},
		{"0.36.0", "abc", 0, false},
		{"", "0.36.0", 0, false},
		{"0.36.0.1", "0.36.0", 1, true},
	}
	for _, tc := range cases {
		got, ok := Compare(tc.a, tc.b)
		if ok != tc.ok || (ok && got != tc.want) {
			t.Fatalf("Compare(%q, %q) = %d, %v; want %d, %v", tc.a, tc.b, got, ok, tc.want, tc.ok)
		}
	}
}

func TestSafeJoinRejectsTraversal(t *testing.T) {
	dest := t.TempDir()
	for _, name := range []string{"../evil", "a/../../evil", "/abs/evil"} {
		if _, ok := safeJoin(dest, name); ok {
			t.Fatalf("safeJoin(%q) accepted, want rejected", name)
		}
	}
	if got, ok := safeJoin(dest, "EYE/opencode-v2/plugin/x.js"); !ok || got != filepath.Join(dest, "EYE", "opencode-v2", "plugin", "x.js") {
		t.Fatalf("safeJoin normal file = %q, %v", got, ok)
	}
}

func TestVerifySHA256(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "openboss-darwin-universal.tar.gz")
	content := []byte("hello openboss")
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	sum := sha256.Sum256(content)
	sums := "deadbeef  other-asset.tar.gz\n" + hex.EncodeToString(sum[:]) + "  openboss-darwin-universal.tar.gz\n"
	if err := verifySHA256(path, "openboss-darwin-universal.tar.gz", sums); err != nil {
		t.Fatalf("verify good checksum: %v", err)
	}
	if err := verifySHA256(path, "missing-asset.tar.gz", sums); err == nil {
		t.Fatalf("verify missing entry: want error")
	}
	if err := verifySHA256(path, "openboss-darwin-universal.tar.gz", "00  openboss-darwin-universal.tar.gz\n"); err == nil {
		t.Fatalf("verify bad checksum: want error")
	}
}

func makeTarGz(t *testing.T, files map[string]string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "asset.tar.gz")
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	for name, body := range files {
		hdr := &tar.Header{Name: name, Mode: 0o755, Size: int64(len(body))}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("write header: %v", err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatalf("write body: %v", err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar close: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("gz close: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("file close: %v", err)
	}
	return path
}

func TestExtractTarGz(t *testing.T) {
	archive := makeTarGz(t, map[string]string{
		"openboss":                      "bin",
		"EYE/opencode-v2/plugin/eye.js": "plugin",
	})
	dest := t.TempDir()
	if err := extractArchive(archive, dest); err != nil {
		t.Fatalf("extract: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(dest, "openboss")); err != nil || string(got) != "bin" {
		t.Fatalf("openboss = %q, %v", got, err)
	}
	info, err := os.Stat(filepath.Join(dest, "openboss"))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Mode()&0o100 == 0 {
		t.Fatalf("openboss lost its executable bit: %v", info.Mode())
	}
	if got, err := os.ReadFile(filepath.Join(dest, "EYE", "opencode-v2", "plugin", "eye.js")); err != nil || string(got) != "plugin" {
		t.Fatalf("eye.js = %q, %v", got, err)
	}
}

func TestExtractZip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "asset.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	zw := zip.NewWriter(f)
	for name, body := range map[string]string{"openboss.exe": "exe", "EYE/workbuddy/plugin/x.js": "js"} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create: %v", err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatalf("zip write: %v", err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("file close: %v", err)
	}
	dest := t.TempDir()
	if err := extractArchive(path, dest); err != nil {
		t.Fatalf("extract zip: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(dest, "openboss.exe")); err != nil || string(got) != "exe" {
		t.Fatalf("openboss.exe = %q, %v", got, err)
	}
}

func TestReplaceFileAndDir(t *testing.T) {
	dir := t.TempDir()
	dst := filepath.Join(dir, "openboss")
	if err := os.WriteFile(dst, []byte("old"), 0o755); err != nil {
		t.Fatalf("seed dst: %v", err)
	}
	src := filepath.Join(dir, "openboss.new")
	if err := os.WriteFile(src, []byte("new"), 0o644); err != nil {
		t.Fatalf("seed src: %v", err)
	}
	if err := replaceFile(src, dst); err != nil {
		t.Fatalf("replaceFile: %v", err)
	}
	if got, _ := os.ReadFile(dst); string(got) != "new" {
		t.Fatalf("dst content = %q, want new", got)
	}

	eyeOld := filepath.Join(dir, "EYE")
	if err := os.MkdirAll(filepath.Join(eyeOld, "opencode-v2"), 0o755); err != nil {
		t.Fatalf("seed old EYE: %v", err)
	}
	eyeNew := filepath.Join(dir, "stage-EYE")
	if err := os.MkdirAll(filepath.Join(eyeNew, "workbuddy"), 0o755); err != nil {
		t.Fatalf("seed new EYE: %v", err)
	}
	if err := replaceDir(eyeNew, eyeOld); err != nil {
		t.Fatalf("replaceDir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(eyeOld, "workbuddy")); err != nil {
		t.Fatalf("new EYE content missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(eyeOld, "opencode-v2")); err == nil {
		t.Fatalf("old EYE content still present after replace")
	}
}

func TestAssetNameMatchesPlatform(t *testing.T) {
	asset, ok := AssetName()
	if !ok {
		t.Skipf("no self-update asset for %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	switch runtime.GOOS {
	case "darwin":
		if asset != "openboss-darwin-universal.tar.gz" {
			t.Fatalf("darwin asset = %q", asset)
		}
	case "windows":
		if asset != "openboss-windows-amd64.zip" {
			t.Fatalf("windows asset = %q", asset)
		}
	}
}
