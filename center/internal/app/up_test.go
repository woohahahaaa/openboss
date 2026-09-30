package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestNeedsRestart 断言版本比较语义：空版本（老构建没有 version 字段）也
// 算错位——那正是 up 要修的场景。
func TestNeedsRestart(t *testing.T) {
	cases := []struct {
		name    string
		running string
		want    bool
	}{
		{name: "same", running: Version, want: false},
		{name: "different", running: "0.0.1", want: true},
		{name: "empty means pre-version build", running: "", want: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := needsRestart(tc.running, Version); got != tc.want {
				t.Fatalf("needsRestart(%q, %q) = %v, want %v", tc.running, Version, got, tc.want)
			}
		})
	}
}

// TestReadStateVersion 断言从 /api/state 报文体里提取 version，字段缺失或
// 非 JSON 时返回空串；version 排在超长快照字段之后也能取到（流式跳过）。
func TestReadStateVersion(t *testing.T) {
	big := strings.Repeat("x", 200_000)
	cases := []struct {
		name string
		body string
		want string
	}{
		{name: "with version", body: `{"agents":{},"version":"1.2.3"}`, want: "1.2.3"},
		{name: "without version", body: `{"agents":{}}`, want: ""},
		{name: "not json", body: `<html>502</html>`, want: ""},
		{name: "version after large payload", body: `{"agents":{"a":"` + big + `"},"version":"9.9.9"}`, want: "9.9.9"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := readStateVersion(strings.NewReader(tc.body)); got != tc.want {
				t.Fatalf("readStateVersion(len=%d) = %q, want %q", len(tc.body), got, tc.want)
			}
		})
	}
}

// TestStripSuperviseFlag 断言内部开关被摘掉、其余参数（--dev）原样保留。
func TestStripSuperviseFlag(t *testing.T) {
	cases := []struct {
		name      string
		args      []string
		wantArgs  []string
		wantFound bool
	}{
		{name: "double dash", args: []string{"--supervise"}, wantArgs: nil, wantFound: true},
		{name: "single dash keeps dev", args: []string{"-supervise", "--dev"}, wantArgs: []string{"--dev"}, wantFound: true},
		{name: "absent", args: []string{"--dev"}, wantArgs: []string{"--dev"}, wantFound: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args, found := stripSuperviseFlag(tc.args)
			if found != tc.wantFound {
				t.Fatalf("found = %v, want %v", found, tc.wantFound)
			}
			if len(args) != len(tc.wantArgs) {
				t.Fatalf("args = %v, want %v", args, tc.wantArgs)
			}
			for i := range tc.wantArgs {
				if args[i] != tc.wantArgs[i] {
					t.Fatalf("args = %v, want %v", args, tc.wantArgs)
				}
			}
		})
	}
}

// TestClaimSupervisorDeduplicatesAndReplacesStale 断言防重复守护的 pidfile
// 契约：活进程持有 → 让位；死进程留下的 stale 记录 → 替换后抢到。
func TestClaimSupervisorDeduplicatesAndReplacesStale(t *testing.T) {
	path := filepath.Join(t.TempDir(), "up.pid")
	first, err := claimSupervisor(path)
	if err != nil || !first {
		t.Fatalf("first claim = %v, %v; want true, nil", first, err)
	}
	second, err := claimSupervisor(path)
	if err != nil || second {
		t.Fatalf("second claim = %v, %v; want false (owner alive), nil", second, err)
	}
	// 换成一个必然不存在的 PID，模拟守护死掉后留下的 stale pidfile。
	if err := os.WriteFile(path, []byte("1073741824\n"), 0o644); err != nil {
		t.Fatalf("seed stale pidfile: %v", err)
	}
	third, err := claimSupervisor(path)
	if err != nil || !third {
		t.Fatalf("claim over stale pidfile = %v, %v; want true, nil", third, err)
	}
	pid, err := readPIDFile(path)
	if err != nil || pid != os.Getpid() {
		t.Fatalf("recorded pid = %d, %v; want %d, nil", pid, err, os.Getpid())
	}
}
