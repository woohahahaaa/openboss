package topology

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func write(t *testing.T, dir, name, content string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestScanGoAndTsInFlatDir(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "a.go", `package srv
// LookupSession 查询某 host 下 session 是否存在。
// 支持多行注释。
func LookupSession(hostID string, project string, maxRetry int) (found bool, err error) {
	return false, nil
}

func helper(x int) {}
`)
	write(t, dir, "b.ts", `export function fmtSession(name: string, quietSec = 300, mode: 'light' | 'dark' = 'light'): string {
    return name
}

export const pick = (list: string[], limit: number = 10) => list.slice(0, limit)
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	// helper is lowercase → skipped; LookupSession + fmtSession + pick = 3.
	if res.NodeCount != 3 {
		t.Fatalf("want 3 nodes, got %d", res.NodeCount)
	}
	if res.RootName != filepath.Base(dir) {
		t.Fatalf("rootName = %q", res.RootName)
	}
	var lookup, helper *Node
	for i := range res.Nodes {
		switch res.Nodes[i].Name {
		case "LookupSession":
			lookup = &res.Nodes[i]
		case "helper":
			helper = &res.Nodes[i]
		}
	}
	if lookup == nil {
		t.Fatal("LookupSession not found")
	}
	if len(lookup.Params) != 3 || lookup.Params[0].Name != "hostID" || lookup.Params[0].Type != "string" {
		t.Fatalf("LookupSession params = %+v", lookup.Params)
	}
	if lookup.ReturnType != "(found bool, err error)" {
		t.Fatalf("LookupSession return = %q", lookup.ReturnType)
	}
	if lookup.Description != "LookupSession 查询某 host 下 session 是否存在。 支持多行注释。" {
		t.Fatalf("LookupSession description = %q", lookup.Description)
	}
	if helper != nil {
		t.Fatal("lowercase helper should be skipped")
	}
}

func TestScanSkipsMethodsVendorAndNodeModules(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "srv.go", `package srv

// Method funcs (receivers) are not nodes.
func (s *Server) Listen(addr string) error { return nil }
`)
	write(t, dir, "vendor/v.go", `func vendored(a int) int { return a }
`)
	write(t, dir, "node_modules/x.go", `func modded(a int) int { return a }
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 0 {
		t.Fatalf("want 0 nodes (method + vendor + node_modules skipped), got %d: %+v", res.NodeCount, res.Nodes)
	}
}

// TestScanSkipsTestFiles：测试文件里的 Test 函数不是可摆放的节点，
// 即便首字母是大写 ASCII（如 Test发送提醒Xxx）也不进面板。
func TestScanSkipsTestFiles(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "srv_test.go", `package srv

// - @in 数据：测试注释不应让测试函数漏进面板
func Test发送提醒NoRuntimeStub(数据 map[string]any) map[string]any { return 数据 }
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 0 {
		t.Fatalf("want 0 nodes (_test.go skipped), got %d: %+v", res.NodeCount, res.Nodes)
	}
}

func TestScanIgnoresNonExportedTsHelpers(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "a.ts", `export function visible(a: number): number { return a }

const hidden = (x: number) => x * 2

function innerWalk(nodes: string[]) { return nodes }
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want only the exported function, got %d", res.NodeCount)
	}
	if res.Nodes[0].Name != "visible" {
		t.Fatalf("node = %q", res.Nodes[0].Name)
	}
}

func TestScanDedupesSameNameNodesInOneFile(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "dup.ts", `export const walk = (a: string[]) => a
export const walk = (b: number[]) => b
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 2 {
		t.Fatalf("want 2 nodes, got %d", res.NodeCount)
	}
	if res.Nodes[0].ID == res.Nodes[1].ID {
		t.Fatalf("node IDs must be unique: %q", res.Nodes[0].ID)
	}
}

func TestScanTsDefaultsBecomeConfigParams(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "ui.ts", `// pick 取前 N 项
export const pick = (list: string[], limit: number = 10) => list.slice(0, limit)
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if len(n.Params) != 2 {
		t.Fatalf("params = %+v", n.Params)
	}
	if n.Params[0].HasDefault {
		t.Fatalf("list should be an input port: %+v", n.Params[0])
	}
	if !n.Params[1].HasDefault || n.Params[1].DefaultText != "10" || n.Params[1].Type != "number" {
		t.Fatalf("limit should be a config param: %+v", n.Params[1])
	}
	if n.Description != "pick 取前 N 项" {
		t.Fatalf("description = %q", n.Description)
	}
}

func TestResolveRootMissingDir(t *testing.T) {
	if _, err := ResolveRoot(filepath.Join(t.TempDir(), "nope"), ""); err == nil {
		t.Fatal("want error for missing dir")
	}
}

// evalSymlinks 归一化 macOS /var → /private/var 这类软链差异，路径比较才稳。
func evalSymlinks(t *testing.T, path string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatalf("EvalSymlinks(%q): %v", path, err)
	}
	return resolved
}

// TestResolveRootPrefersCwdOverFallback 断言 cwd 向上能找到项目根时优先于
// 配置的 scanRoot：fallback 只兜底，不抢跑（从仓库里跑必须和以前一样）。
func TestResolveRootPrefersCwdOverFallback(t *testing.T) {
	repo := t.TempDir()
	write(t, repo, "go.mod", "module repo\n")
	fallback := t.TempDir()
	t.Chdir(repo)
	got, err := ResolveRoot("", fallback)
	if err != nil {
		t.Fatalf("ResolveRoot: %v", err)
	}
	if got != evalSymlinks(t, repo) && got != repo {
		t.Fatalf("ResolveRoot = %q, want the cwd-found repo %q", got, repo)
	}
}

// TestResolveRootFallsBackToScanRoot 断言 cwd 找不到项目根时（GUI 启动的
// cwd=/ 或 exe 目录）用配置的 scanRoot 兜底。
func TestResolveRootFallsBackToScanRoot(t *testing.T) {
	t.Chdir(t.TempDir())
	root := t.TempDir()
	write(t, root, "go.mod", "module repo\n")
	got, err := ResolveRoot("", root)
	if err != nil {
		t.Fatalf("ResolveRoot: %v", err)
	}
	if got != evalSymlinks(t, root) && got != root {
		t.Fatalf("ResolveRoot = %q, want scanRoot %q", got, root)
	}
}

// TestResolveRootErrorsWithoutCwdOrFallback 断言 cwd 与 fallback 都给不出根时
// 错误可读（提示设置 scanRoot 或带 ?dir=），而不是空路径。
func TestResolveRootErrorsWithoutCwdOrFallback(t *testing.T) {
	t.Chdir(t.TempDir())
	_, err := ResolveRoot("", "")
	if err == nil {
		t.Fatal("want error when neither cwd nor scanRoot yields a root")
	}
	if !strings.Contains(err.Error(), "scanRoot") {
		t.Fatalf("error should tell the user about scanRoot: %v", err)
	}
	if _, err := ResolveRoot("", filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Fatal("want error when scanRoot does not exist")
	}
}

// TestScanWithFallbackScansNodeLogicOnly 断言 auto 模式命中 scanRoot 后行为
// 不变：只扫 <root>/center/internal/nodelogic，其他目录不进面板。
func TestScanWithFallbackScansNodeLogicOnly(t *testing.T) {
	root := t.TempDir()
	write(t, root, "go.mod", "module repo\n")
	write(t, root, "center/go.mod", "module repo/center\n")
	write(t, root, "center/internal/nodelogic/n1.go", `package nodelogic

// 节点一 演示节点：auto 模式只扫 nodelogic。
func 节点一() map[string]any { return map[string]any{} }
`)
	write(t, root, "elsewhere/x.go", `package elsewhere

func Outside() {}
`)
	t.Chdir(t.TempDir())
	res, err := Scan("", root)
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 || res.Nodes[0].Name != "节点一" {
		t.Fatalf("want only the nodelogic node, got %+v", res.Nodes)
	}
}

func TestScanAnnotatedGoFunction(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "demo.go", `package nodedemo

// DemoNode 演示节点：验证 function → 节点识别，本身不做任何事。
//
// - @in sessionID：输入端口——从上游 JSON 取 sessionID 字段
// - @config verbose=false：开关——是否打印细节
// - @config label="默认标签"：文字框——结果的名字
func DemoNode(sessionID string, verbose bool, label string) map[string]any {
	return map[string]any{"node": "nodedemo.DemoNode"}
}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if n.ReturnType != "JSON" {
		t.Fatalf("output type = %q, want JSON", n.ReturnType)
	}
	if n.Description != "DemoNode 演示节点：验证 function → 节点识别，本身不做任何事。" {
		t.Fatalf("description = %q (directive lines must be dropped)", n.Description)
	}
	byName := map[string]Param{}
	for _, p := range n.Params {
		byName[p.Name] = p
	}
	in, ok := byName["sessionID"]
	if !ok || in.Role != "in" || in.Help == "" {
		t.Fatalf("sessionID should be an @in port: %+v", byName["sessionID"])
	}
	verbose, ok := byName["verbose"]
	if !ok || verbose.Role != "config" || !verbose.HasDefault || verbose.DefaultText != "false" {
		t.Fatalf("verbose should be @config with default false: %+v", byName["verbose"])
	}
	label, ok := byName["label"]
	if !ok || label.Role != "config" || label.DefaultText != "默认标签" {
		t.Fatalf("label should be @config with default text: %+v", byName["label"])
	}
}

func TestScanChineseAnnotations(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "chain.go", `package nodelogic

// 恢复运行 把“状态”改为运行中。
// - @in 会话ID：改哪个会话
// - @config 字段名=状态：被改写的字段
// - @config 新值=working：改写后的值
func 恢复运行(会话ID string, 字段名 string, 新值 string) map[string]any {
	return map[string]any{}
}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if n.Name != "恢复运行" {
		t.Fatalf("name = %q", n.Name)
	}
	if n.Description != "恢复运行 把“状态”改为运行中。" {
		t.Fatalf("description = %q", n.Description)
	}
	byName := map[string]Param{}
	for _, p := range n.Params {
		byName[p.Name] = p
	}
	if p := byName["会话ID"]; p.Role != "in" {
		t.Fatalf("会话ID role = %q", p.Role)
	}
	if p := byName["字段名"]; p.Role != "config" || p.DefaultText != "状态" {
		t.Fatalf("字段名 = %+v", byName["字段名"])
	}
	if p := byName["新值"]; p.Role != "config" || p.DefaultText != "working" {
		t.Fatalf("新值 = %+v", byName["新值"])
	}
}

// TestScanTriggerRoleAnnotations 钉住触发器容器的角色字段：@role trigger →
// role="trigger"，@triggerkind → triggerKind，@periodparam → periodParam；
// 角色注解行不进简介。普通节点不带任何角色字段。
func TestScanTriggerRoleAnnotations(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "triggerscope.go", `package nodedemo

// TriggerTimer 是「Trigger: Timer」触发器容器类型。
// @name Trigger: Timer
// @role trigger
// @triggerkind timer
// @periodparam periodSeconds
// - @config periodSeconds=30：点火周期（秒）
func TriggerTimer(periodSeconds int) {}

// Normal 普通节点。
// - @in data：上游整包
func Normal(data map[string]any) map[string]any { return data }
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	byName := map[string]Node{}
	for _, n := range res.Nodes {
		byName[n.Name] = n
	}
	timer, ok := byName["Trigger: Timer"]
	if !ok {
		t.Fatalf("扫描结果缺少 Trigger: Timer：%+v", res.Nodes)
	}
	if timer.Role != "trigger" || timer.TriggerKind != "timer" || timer.PeriodParam != "periodSeconds" {
		t.Fatalf("Trigger: Timer 角色字段 = role %q / kind %q / period %q",
			timer.Role, timer.TriggerKind, timer.PeriodParam)
	}
	if strings.Contains(timer.Description, "@role") || strings.Contains(timer.Description, "@triggerkind") {
		t.Fatalf("角色注解不该进简介: %q", timer.Description)
	}
	if p := timer.Params[0]; p.Name != "periodSeconds" || p.Role != "config" || p.DefaultText != "30" {
		t.Fatalf("periodSeconds 参数 = %+v", p)
	}
	normal := byName["Normal"]
	if normal.Role != "" || normal.TriggerKind != "" || normal.PeriodParam != "" {
		t.Fatalf("普通节点不应带角色字段: %+v", normal)
	}
}

// TestScanLiveTriggerScopes 钉住出厂 nodelogic 的触发器节点类型：两个触发器
// 容器各带完整角色信息，Eye Event Info 是普通节点；老的可放置触发节点
// （Timer / EyeEvent / Eye Event）已从扫描结果里删除。
func TestScanLiveTriggerScopes(t *testing.T) {
	res, err := Scan(filepath.Join("..", "nodelogic"), "")
	if err != nil {
		t.Fatalf("live Scan: %v", err)
	}
	byName := map[string]Node{}
	for _, n := range res.Nodes {
		byName[n.Name] = n
	}
	for _, gone := range []string{"Timer", "EyeEvent", "Eye Event"} {
		if _, ok := byName[gone]; ok {
			t.Fatalf("老触发节点 %q 不应再出现在扫描结果里", gone)
		}
	}
	timer, ok := byName["Trigger: Timer"]
	if !ok || timer.Role != "trigger" || timer.TriggerKind != "timer" || timer.PeriodParam != "periodSeconds" {
		t.Fatalf("Trigger: Timer 角色字段缺失/不符: %+v", timer)
	}
	event, ok := byName["Trigger: Eye Event"]
	if !ok || event.Role != "trigger" || event.TriggerKind != "event" {
		t.Fatalf("Trigger: Eye Event 角色字段缺失/不符: %+v", event)
	}
	info, ok := byName["Eye Event Info"]
	if !ok {
		t.Fatalf("扫描结果缺少 Eye Event Info: %+v", res.Nodes)
	}
	if info.Role != "" {
		t.Fatalf("Eye Event Info 必须是普通节点（无角色）: role=%q", info.Role)
	}
}

// TestScanFallsBackToEmbeddedSources 断言安装版场景（cwd 没有仓库、没有
// scanRoot，或 scanRoot 指向的目录没有 center/internal/nodelogic）不再报
// 「no project root」：自动扫描回落到二进制内嵌的 nodelogic 源码，节点键
// 与真实源码扫描一致（center/internal/nodelogic/<file>.go#Func）。
func TestScanFallsBackToEmbeddedSources(t *testing.T) {
	t.Chdir(t.TempDir()) // 临时目录之上没有 go.mod
	res, err := Scan("", "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount == 0 {
		t.Fatal("embedded fallback returned no nodes")
	}
	for _, n := range res.Nodes {
		if !strings.HasPrefix(n.FilePath, "center/internal/nodelogic/") {
			t.Fatalf("embedded node %s has non-live path %q", n.ID, n.FilePath)
		}
	}

	// scanRoot 指向一个没有 nodelogic 的仓库：同样回落到内嵌源码。
	root := t.TempDir()
	write(t, root, "go.mod", "module repo\n")
	res2, err := Scan("", root)
	if err != nil {
		t.Fatalf("Scan(fallback root without nodelogic): %v", err)
	}
	if res2.NodeCount == 0 {
		t.Fatal("embedded fallback after unusable scanRoot returned no nodes")
	}
}

// TestScanEmbeddedMatchesLiveSources 断言内嵌源码与磁盘源码扫描出的节点
// 完全一致：两边解析同一套文件，任何偏差都会让安装版画布与开发版画布出现
// 节点 ID 覆盖差异——这里用 DeepEqual 钉住（路径统一后逐节点比较）。
func TestScanEmbeddedMatchesLiveSources(t *testing.T) {
	live, err := Scan(filepath.Join("..", "nodelogic"), "")
	if err != nil {
		t.Fatalf("live Scan: %v", err)
	}
	if live.NodeCount == 0 {
		t.Fatal("live scan returned no nodes")
	}
	embedded, err := scanEmbedded()
	if err != nil {
		t.Fatalf("embedded scan: %v", err)
	}
	embedded = finishScan(embedded)
	if embedded.NodeCount != live.NodeCount {
		t.Fatalf("node count mismatch: live=%d embedded=%d", live.NodeCount, embedded.NodeCount)
	}
	normalize := func(n Node) Node {
		n.FilePath = strings.TrimPrefix(n.FilePath, embeddedNodeLogicDir+"/")
		n.ID = strings.TrimPrefix(n.ID, embeddedNodeLogicDir+"/")
		return n
	}
	for i := range live.Nodes {
		got := normalize(embedded.Nodes[i])
		want := normalize(live.Nodes[i])
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("node %d mismatch:\n live     = %+v\n embedded = %+v", i, want, got)
		}
	}
}
