// Package topology implements the node-system source scanner: it finds the
// system's own function sources (Center is Go, the UI is TypeScript) and
// turns their top-level functions into node definitions with exposed
// inputs/outputs and auto-rendered config parameters.
//
// This replaces the earlier browser-side "pick a folder" flow: scanning is
// the node system's automatic behavior. The scanner targets the languages
// this system itself is written in — Go (.go) and TypeScript (.ts/.tsx) —
// never a user-selected extension set.
package topology

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
)

// Param is one function parameter. The node card decides how to show it:
// Role "in" (or, by fallback, a parameter without a default) becomes an input
// port; Role "config" (or any parameter carrying a default) becomes an
// auto-rendered user-setting control. Help carries the description written
// next to the @in / @config annotation. Enum lists the choices for a config
// (from an "@options" directive) — the card renders those as a dropdown.
// Promote marks a parameter declared by the "@ui" promote list: the panel of
// this node's direct parent container shows it as an editable row (one level
// up, nothing more) — undeclared parameters never surface.
type Param struct {
	Name        string   `json:"name"`
	Type        string   `json:"type"`
	HasDefault  bool     `json:"hasDefault"`
	DefaultText string   `json:"defaultText"`
	Role        string   `json:"role,omitempty"` // "in" | "config"
	Help        string   `json:"help,omitempty"`
	Enum        []string `json:"enum,omitempty"`
	Promote     bool     `json:"promote,omitempty"`
}

// Out is one declared output branch ("@out"): the node card renders a source
// handle per branch so a decision node can fan out into multiple paths.
type Out struct {
	Name string `json:"name"`
	Help string `json:"help,omitempty"`
}

// UIPart is one special card section declared by "@ui" parts: the card mounts
// the matching controller by kind instead of special-casing node names. Params
// are the function parameters the section takes over — they stay out of the
// generic input/config rows (the section renders its own controls for them).
type UIPart struct {
	Kind   string   `json:"kind"`             // section kind (frontend UIPartKind)
	Title  string   `json:"title"`            // section title shown on the card
	Params []string `json:"params,omitempty"` // function parameters the section owns
}

// Node is one scanned function rendered as a node card.
type Node struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Language    string  `json:"language"` // "go" | "typescript"
	FilePath    string  `json:"filePath"` // relative to the scan root
	Description string  `json:"description"`
	Params      []Param `json:"params"`
	// Widgets 参数控件形态覆盖（@ui widgets：参数名 → 控件形态），前端按它渲染
	// 控件、缺省回落类型推导；Parts 特殊区块声明（@ui parts），前端按 kind 挂
	// 对应控制器，不再按节点名特判。
	Widgets map[string]string `json:"widgets,omitempty"`
	Parts   []UIPart          `json:"parts,omitempty"`
	// Layout / Groups：@ui 新 UI 模型（layout 行数组 + groups 组声明）。纯视图
	// 数据，原样下发（严格校验在扫描期完成）；新渲染器只读 layout 渲染、没有
	// 兜底，见 shared/node-ui-spec.md。
	Layout     []any          `json:"layout,omitempty"`
	Groups     map[string]any `json:"groups,omitempty"`
	Outs       []Out          `json:"outs,omitempty"`
	ReturnType string         `json:"returnType"`
	// ReportsDebug marks nodes that report into the unified debug console:
	// the scanner detects the reporting calls (base.reportToDebugConsole,
	// reportEyeEvent, debuglog Append/AppendDecision) in the node's source
	// file via AST — never a hand-maintained name list. The card renders the
	// debug-console bug icon from this flag.
	ReportsDebug bool `json:"reportsDebug"`
	// Hidden 标记「面板隐藏」节点：扫描结果里保留（历史画布仍能还原、引擎
	// 仍能执行），但添加菜单里不展示——用于已被其它节点取代的旧节点。
	Hidden bool `json:"hidden,omitempty"`
	// Role / TriggerKind / PeriodParam：节点角色（前端按它识别触发器容器，
	// 引擎按它点火——不认名字）。role = "trigger" 是触发器容器类型；
	// triggerKind = "timer" | "event"；periodParam 是 Timer 的周期参数名
	// （引擎按它从容器配置 values 里取周期秒）。普通节点三个字段都不出现。
	Role        string `json:"role,omitempty"`
	TriggerKind string `json:"triggerKind,omitempty"`
	PeriodParam string `json:"periodParam,omitempty"`
}

// Result is the full scan outcome for one root directory.
type Result struct {
	RootName  string `json:"rootName"`
	Dir       string `json:"dir"`
	FileCount int    `json:"fileCount"`
	NodeCount int    `json:"nodeCount"`
	Nodes     []Node `json:"nodes"`
}

// Scan returns every function node found in the node-logic sources. An
// explicit dir is scanned as-is; with an empty dir the project root is
// resolved (fallbackRoot backs up the cwd walk — see ResolveRoot) and the
// single dedicated folder (<root>/center/internal/nodelogic) is scanned —
// the folder where Center ↔ activity sheet ↔ bridge logic is meant to live.
// Nothing outside that folder is auto-scanned.
//
// Installed builds have no checkout on disk (GUI launch, no scanRoot, or a
// root without center/internal/nodelogic): auto mode then falls back to the
// sources embedded in the binary (nodelogic.Sources), so the node palette
// works out of the box. Explicit ?dir= requests keep the old semantics —
// scan exactly that directory, error when it is not a directory.
//
// A function doc may carry an "@ui {…}" block that becomes the node's UI
// authority (name/description/params/outs/hidden plus the new UI model's
// layout/groups/showIf); nodes without it keep the legacy annotation
// derivation. A malformed @ui block fails the whole scan with a message
// naming the file and function — never silently falls back (see uiDoc).
func Scan(dir, fallbackRoot string) (*Result, error) {
	if dir == "" {
		// Auto mode: only the node-logic directory, never the whole repo.
		if resolved, err := ResolveRoot("", fallbackRoot); err == nil {
			if nd := filepath.Join(resolved, "center", "internal", "nodelogic"); isDir(nd) {
				res := &Result{Dir: resolved, RootName: filepath.Base(resolved)}
				if err := collectDir(res, nd, resolved, map[string]bool{}); err != nil {
					return nil, err
				}
				return finishScan(res), nil
			}
		}
		res, err := scanEmbedded()
		if err != nil {
			return nil, err
		}
		return finishScan(res), nil
	}
	resolved, err := ResolveRoot(dir, fallbackRoot)
	if err != nil {
		return nil, err
	}
	res := &Result{Dir: resolved, RootName: filepath.Base(resolved)}
	if err := collectDir(res, resolved, resolved, map[string]bool{}); err != nil {
		return nil, err
	}
	return finishScan(res), nil
}

// finishScan sorts the scanned nodes and fills the derived counts (shared by
// the live, explicit-dir and embedded paths).
func finishScan(res *Result) *Result {
	sort.Slice(res.Nodes, func(i, j int) bool {
		a, b := res.Nodes[i], res.Nodes[j]
		if a.FilePath != b.FilePath {
			return a.FilePath < b.FilePath
		}
		return a.Name < b.Name
	})
	res.NodeCount = len(res.Nodes)
	return res
}

// embeddedNodeLogicDir is the checkout-relative path of the embedded sources:
// file keys must stay identical to a live scan so node IDs from saved
// canvases keep resolving.
const embeddedNodeLogicDir = "center/internal/nodelogic"

// scanEmbedded builds the node palette from the nodelogic sources compiled
// into the binary. Only Go sources live there; the same name rules as the
// live walk apply (hidden files, _test.go and skipped dirs are ignored).
func scanEmbedded() (*Result, error) {
	res := &Result{RootName: "内置 nodelogic"}
	err := fs.WalkDir(nodelogic.Sources, ".", func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			if path != "." && skippedDirs[d.Name()] {
				return fs.SkipDir
			}
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, "_") || strings.HasPrefix(name, ".") {
			return nil
		}
		if strings.HasSuffix(name, "_test.go") {
			return nil
		}
		raw, err := fs.ReadFile(nodelogic.Sources, path)
		if err != nil || len(raw) > maxFileBytes {
			return nil
		}
		key := embeddedNodeLogicDir + "/" + path
		nodes, err := parseGoSource(key, raw)
		if err != nil {
			return err
		}
		res.FileCount++
		for _, n := range nodes {
			n.FilePath = key
			res.Nodes = append(res.Nodes, n)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return res, nil
}

func isDir(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// firstRune returns the first rune of s (0 when empty).
func firstRune(s string) rune {
	for _, r := range s {
		return r
	}
	return 0
}

// ResolveRoot answers "which folder should the scanner look in?". An explicit
// path wins; otherwise Center's project root is found by walking up from the
// working directory until a go.mod (or a <root>/center/go.mod — the wogo repo
// layout) appears. GUI launches have cwd=/ (macOS) or the exe folder
// (Windows), so when that walk fails the configured fallbackRoot takes over —
// but only when it is an existing directory. With neither, the error tells
// the user to set scanRoot (config.json) or pass ?dir= in the request.
func ResolveRoot(explicit, fallbackRoot string) (string, error) {
	if explicit != "" {
		abs, err := filepath.Abs(explicit)
		if err != nil {
			return "", fmt.Errorf("topology: bad root %q: %w", explicit, err)
		}
		if st, err := os.Stat(abs); err != nil || !st.IsDir() {
			return "", fmt.Errorf("topology: scan dir %q is not a directory", abs)
		}
		return abs, nil
	}
	cwd, cwdErr := os.Getwd()
	if cwdErr == nil {
		if root := projectRootAbove(cwd); root != "" {
			return root, nil
		}
	}
	if fallbackRoot != "" && isDir(fallbackRoot) {
		abs, err := filepath.Abs(fallbackRoot)
		if err != nil {
			return "", fmt.Errorf("topology: bad scanRoot %q: %w", fallbackRoot, err)
		}
		return abs, nil
	}
	if cwdErr != nil {
		return "", fmt.Errorf("topology: resolve project root: %w (set scanRoot in config.json or pass ?dir=)", cwdErr)
	}
	return "", fmt.Errorf("topology: no project root found above %s; set scanRoot in config.json or pass ?dir=", cwd)
}

// projectRootAbove 从 dir 往上找 go.mod 或 <dir>/center/go.mod（wogo 仓库
// 布局），返回第一个命中的目录；到根都没有则返回空串。
func projectRootAbove(dir string) string {
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		if _, err := os.Stat(filepath.Join(dir, "center", "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

// Dir names never scanned: build output, vendored code, VCS metadata and the
// hidden "base" component folder. The base folder holds common engines (e.g.
// the generic data-sheet editor and the canvas execution engine) that
// subcomponents build on: it must compile and be importable, but must never
// show up in the node panel.
var skippedDirs = map[string]bool{
	"node_modules":    true,
	"vendor":          true,
	"dist":            true,
	"build":           true,
	".git":            true,
	".playwright-mcp": true,
	".omo":            true,
	"base":            true,
}

const maxFileBytes = 512 * 1024

func collectDir(res *Result, dir, root string, seen map[string]bool) error {
	return filepath.WalkDir(dir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			if path != dir && skippedDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		// System rule: components named with a leading "_" or "." are hidden —
		// read out of the panel, not scanned into it. (Go additionally ignores
		// such files at compile time, which is fine: hidden-node logic lives in
		// the base/ package instead and is reachable only from user code.)
		name := d.Name()
		if strings.HasPrefix(name, "_") || strings.HasPrefix(name, ".") {
			return nil
		}
		// 测试文件只服务于 go test：里面的 Test 函数不是可摆放的节点。
		if strings.HasSuffix(name, "_test.go") {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(d.Name()))
		if ext != ".go" && ext != ".ts" && ext != ".tsx" {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.Size() > maxFileBytes {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			rel = path
		}
		key := filepath.ToSlash(rel)
		if seen[key] {
			return nil
		}
		seen[key] = true
		nodes, err := parseSource(key, path)
		if err != nil {
			return err
		}
		res.FileCount++
		for _, n := range nodes {
			n.FilePath = key
			res.Nodes = append(res.Nodes, n)
		}
		return nil
	})
}

// ---------------------------------------------------------------------------
// Go: real AST parsing.
// ---------------------------------------------------------------------------

// debugCallMarkers are the reporting entry points the AST detector looks
// for. Two shapes cover both call styles nodelogic uses:
//   - qualified calls: base.reportToDebugConsole / debuglog.Append /
//     debuglog.AppendDecision (pkg.Func)
//   - bare package-local calls: reportEyeEvent (Func) — the EyeEvent entry's
//     reporting lives in runner.go's dispatch, so detection is per FILE: any
//     reporting call in the file marks every node scanned from that file.
var debugCallMarkers = map[string]bool{
	"reportToDebugConsole": true,
	"AppendDecision":       true,
	"Append":               true,
	"reportEyeEvent":       true,
	"SetDebugLog":          true,
}

// fileReportsDebug walks the file AST looking for a call whose function name
// matches a reporting marker (bare or pkg-qualified). Full-body walk of one
// file per scan is cheap relative to parsing.
func fileReportsDebug(f *ast.File) bool {
	found := false
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if ok {
			switch fn := call.Fun.(type) {
			case *ast.Ident:
				if debugCallMarkers[fn.Name] {
					found = true
				}
			case *ast.SelectorExpr:
				if debugCallMarkers[fn.Sel.Name] {
					found = true
				}
			}
		}
		return !found
	})
	return found
}

func parseGoFile(repoFile, path string) ([]Node, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil
	}
	return parseGoSource(repoFile, raw)
}

// parseGoSource parses one Go source (from disk or embedded) into nodes. A
// malformed @ui block is the one hard error: it is the node's UI authority,
// so the scanner reports it instead of silently falling back (see uiDoc).
func parseGoSource(repoFile string, raw []byte) ([]Node, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, repoFile, raw, parser.ParseComments)
	if err != nil {
		return nil, nil
	}
	var nodes []Node
	// One detection pass per file: EyeEvent's reporting happens in the same
	// file's dispatch (runner.go), so file-level granularity is the contract
	// (see debugCallMarkers).
	reportsDebug := fileReportsDebug(f)
	for _, decl := range f.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Name == nil || fd.Body == nil {
			continue
		}
		// ASCII-lowercase helper functions (e.g. jsonField, parseRules) are
		// implementation internals, not placeable nodes — skip them so the
		// palette stays clean. Chinese-named node funcs have no ASCII case.
		if r := firstRune(fd.Name.Name); r >= 'a' && r <= 'z' {
			continue
		}
		// Methods (receiver funcs) are skipped: a node is a self-contained
		// function, and method names collide across types within one file.
		if fd.Recv != nil {
			continue
		}
		ui, hasUI, err := docUI(fd.Doc)
		if err != nil {
			return nil, fmt.Errorf("topology: %s#%s 的 @ui %w", repoFile, fd.Name.Name, err)
		}
		roles := docRoleAnnotations(fd.Doc)
		n := Node{
			ID:           repoFile + "#" + fd.Name.Name,
			Language:     "go",
			ReturnType:   formatResults(fd.Type.Results),
			ReportsDebug: reportsDebug,
			Role:         roles.role,
			TriggerKind:  roles.kind,
			PeriodParam:  roles.periodParam,
		}
		if hasUI {
			// @ui 存在时它就是 UI 权威：名称/简介/参数/出口/面板隐藏完全
			// 取自它，@name/@in/@config/@options/@out/@hidden 注解全部让位
			//（角色注解是执行/身份元数据，不走 @ui，见 docRoleAnnotations）。
			if err := validateUI(ui, signatureParams(fd.Type.Params)); err != nil {
				return nil, fmt.Errorf("topology: %s#%s 的 @ui %w", repoFile, fd.Name.Name, err)
			}
			n.Name = fd.Name.Name
			if ui.Name != "" {
				n.Name = ui.Name
			}
			n.Description = ui.Description
			n.Params = ui.Params
			markPromotedParams(n.Params, ui.Promote)
			n.Widgets = ui.Widgets
			n.Parts = ui.Parts
			n.Layout = ui.Layout
			n.Groups = ui.Groups
			n.Outs = ui.Outs
			n.Hidden = ui.Hidden
		} else {
			descLines, annots, outs, displayName, hidden := docLines(fd.Doc)
			n.Name = fd.Name.Name
			if displayName != "" {
				n.Name = displayName
			}
			n.Description = strings.Join(descLines, " ")
			n.Outs = outs
			n.Hidden = hidden
			if fd.Type.Params != nil {
				for _, fld := range fd.Type.Params.List {
					typeStr := typeString(fld.Type)
					if len(fld.Names) == 0 {
						continue
					}
					for _, ident := range fld.Names {
						n.Params = append(n.Params, annotateParam(Param{Name: ident.Name, Type: typeStr}, annots[ident.Name]))
					}
				}
			}
		}
		nodes = append(nodes, n)
	}
	for i := range nodes {
		if nodes[i].Params == nil {
			nodes[i].Params = []Param{}
		}
	}
	return dedupeNodes(nodes), nil
}

// dedupeNodes guarantees unique node IDs within one file: same-named
// functions (local helpers reusing a name) get a numeric suffix.
func dedupeNodes(nodes []Node) []Node {
	seen := map[string]int{}
	for i := range nodes {
		base := nodes[i].ID
		if n := seen[base]; n > 0 {
			nodes[i].ID = fmt.Sprintf("%s#%d", base, n+1)
		}
		seen[base]++
	}
	return nodes
}

// formatResults renders the result field list, e.g. "bool" or "(string, error)".
func formatResults(results *ast.FieldList) string {
	if results == nil || len(results.List) == 0 {
		return ""
	}
	var parts []string
	for _, fld := range results.List {
		t := displayType(typeString(fld.Type))
		if len(fld.Names) > 0 {
			names := make([]string, 0, len(fld.Names))
			for _, ident := range fld.Names {
				names = append(names, ident.Name)
			}
			t = strings.Join(names, ", ") + " " + t
		}
		parts = append(parts, t)
	}
	out := strings.Join(parts, ", ")
	if len(parts) > 1 {
		return "(" + out + ")"
	}
	return out
}

// displayType collapses map/struct returns to the single "JSON" output the
// node cards render: node functions hand data downstream as one JSON blob
// whose keys the next node reads.
func displayType(t string) string {
	if strings.Contains(t, "map[") || strings.HasPrefix(t, "struct{") {
		return "JSON"
	}
	return t
}

func typeString(e ast.Expr) string {
	if s, ok := e.(*ast.Ident); ok {
		return s.Name
	}
	if s := types.ExprString(e); s != "" {
		return s
	}
	return "..."
}

// paramAnnot is one parsed @in / @config directive from a function doc.
type paramAnnot struct {
	role string // "in" | "config"
	def  string // @config default literal (quotes stripped later)
	help string
	enum []string // @options choices, split on "|"
}

var (
	configAnchorRe = regexp.MustCompile(`^[-*\s]*@config\s+([\p{L}][\p{L}\p{N}_]*)\s*(.*)$`)
	inAnnotRe      = regexp.MustCompile(`^[-*\s]*@in\s+([\p{L}][\p{L}\p{N}_]*)\s*(?:[:：]\s*(.*))?$`)
	optionsAnnotRe = regexp.MustCompile(`^[-*\s]*@options\s+([\p{L}][\p{L}\p{N}_]*)\s*=\s*(.+)$`)
	outAnnotRe     = regexp.MustCompile(`^[-*\s]*@out\s+([\p{L}\p{N}_.-]+)\s*(?:[:：]\s*(.*))?$`)
	// @hidden：面板隐藏（扫描保留、添加菜单不展示）。
	hiddenAnnotRe = regexp.MustCompile(`^[-*\s]*@hidden\s*$`)
	// @name 覆盖面板显示名：函数名是代码标识符（不能带空格），节点标题可以。
	nameAnnotRe = regexp.MustCompile(`^[-*\s]*@name\s+(.+)$`)
	// 角色注解（触发器容器，见 nodelogic/triggerscope.go）：@role trigger 标记
	// 触发器类型；@triggerkind timer|event 区分种类；@periodparam 给出 Timer 的
	// 周期参数名（引擎按它从容器配置 values 取周期秒）。扫描 JSON 字段名稳定：
	// role / triggerKind / periodParam。
	roleAnnotRe        = regexp.MustCompile(`^[-*\s]*@role\s+([\p{L}\p{N}_-]+)\s*$`)
	triggerKindAnnotRe = regexp.MustCompile(`^[-*\s]*@triggerkind\s+([\p{L}\p{N}_-]+)\s*$`)
	periodParamAnnotRe = regexp.MustCompile(`^[-*\s]*@periodparam\s+([\p{L}\p{N}_]+)\s*$`)
)

// roleAnnot 是函数文档里解析出的角色注解（触发器容器类型）。
type roleAnnot struct {
	role        string // "trigger"
	kind        string // "timer" | "event"
	periodParam string // 周期参数名，如 periodSeconds
}

// docRoleAnnotations 解析角色注解 @role / @triggerkind / @periodparam（角色
// 信息随节点类型生成，前端与引擎都读它识别触发器——不认名字）。
func docRoleAnnotations(doc *ast.CommentGroup) roleAnnot {
	var out roleAnnot
	if doc == nil {
		return out
	}
	for _, raw := range strings.Split(doc.Text(), "\n") {
		line := strings.TrimSpace(raw)
		if m := roleAnnotRe.FindStringSubmatch(line); m != nil {
			out.role = strings.TrimSpace(m[1])
			continue
		}
		if m := triggerKindAnnotRe.FindStringSubmatch(line); m != nil {
			out.kind = strings.TrimSpace(m[1])
			continue
		}
		if m := periodParamAnnotRe.FindStringSubmatch(line); m != nil {
			out.periodParam = strings.TrimSpace(m[1])
		}
	}
	return out
}

// splitConfigRest parses the tail of an "@config name=default：help" line into
// (default, help). The default runs until the first colon and must not itself
// contain one (matching the pre-RE2 behavior); it may be quoted and stays empty
// when absent. When there is no '=', the whole tail is help.
func splitConfigRest(rest string) (def, help string) {
	rest = strings.TrimSpace(rest)
	if strings.HasPrefix(rest, "=") {
		tail := strings.TrimSpace(rest[1:])
		idx := len(tail)
		for _, c := range []rune{'：', ':'} {
			if j := strings.IndexRune(tail, c); j >= 0 && j < idx {
				idx = j
			}
		}
		def = strings.Trim(strings.TrimSpace(tail[:idx]), `"'`)
		help = strings.TrimSpace(strings.TrimLeft(tail[idx:], "：:"))
		return def, help
	}
	help = strings.TrimSpace(strings.TrimLeft(rest, "：:"))
	return "", help
}

// docLines splits a function doc comment into the prose description lines
// (directive lines removed), the per-parameter annotation map, the declared
// "@out" output branches, the "@name" display-name override (empty when
// absent; the card shows it instead of the raw function identifier) and the
// "@hidden" palette-hide flag.
func docLines(doc *ast.CommentGroup) ([]string, map[string]paramAnnot, []Out, string, bool) {
	annots := map[string]paramAnnot{}
	if doc == nil {
		return nil, annots, nil, "", false
	}
	var desc []string
	var outs []Out
	var name string
	var hidden bool
	for _, raw := range strings.Split(doc.Text(), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if hiddenAnnotRe.MatchString(line) {
			hidden = true
			continue
		}
		// 角色注解（@role / @triggerkind / @periodparam）由 docRoleAnnotations
		// 解析，不进节点简介。
		if roleAnnotRe.MatchString(line) || triggerKindAnnotRe.MatchString(line) || periodParamAnnotRe.MatchString(line) {
			continue
		}
		if m := nameAnnotRe.FindStringSubmatch(line); m != nil {
			name = strings.TrimSpace(m[1])
			continue
		}
		if m := outAnnotRe.FindStringSubmatch(line); m != nil {
			outs = append(outs, Out{Name: m[1], Help: strings.TrimSpace(strings.TrimLeft(m[2], "：:"))})
			continue
		}
		if m := configAnchorRe.FindStringSubmatch(line); m != nil {
			a := annots[m[1]]
			a.role = "config"
			a.def, a.help = splitConfigRest(m[2])
			annots[m[1]] = a
			continue
		}
		if m := inAnnotRe.FindStringSubmatch(line); m != nil {
			a := annots[m[1]]
			a.role = "in"
			a.help = strings.TrimSpace(m[2])
			annots[m[1]] = a
			continue
		}
		if m := optionsAnnotRe.FindStringSubmatch(line); m != nil {
			a := annots[m[1]]
			a.enum = splitEnum(m[2])
			annots[m[1]] = a
			continue
		}
		// "输出 JSON：…" 是输出契约说明，不进节点简介：简介只保留一句话，
		// 卡片高度随文字自适应；输出键信息在源码注释里。
		if strings.HasPrefix(line, "输出") {
			continue
		}
		desc = append(desc, line)
	}
	return desc, annots, outs, name, hidden
}

// splitEnum splits an "@options" value on "|" and drops empty entries.
func splitEnum(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, "|") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

// annotateParam merges a doc annotation onto a scanned signature parameter.
func annotateParam(p Param, a paramAnnot) Param {
	if a.role == "" && len(a.enum) == 0 {
		return p
	}
	p.Role = a.role
	p.Help = a.help
	if a.role == "config" && a.def != "" {
		p.HasDefault = true
		p.DefaultText = strings.Trim(a.def, `"'`)
	}
	p.Enum = a.enum
	return p
}

// ---------------------------------------------------------------------------
// @ui：函数文档里的 UI 权威块（节点界面是数据、函数是逻辑）。
// ---------------------------------------------------------------------------

// uiDoc 是函数文档里 @ui 块声明的 UI 数据。@ui 存在时，节点扫描输出的
// 界面字段（name/description/params/widgets/parts/outs/hidden）完全取自它，
// 不再从 @name/@in/@config/@options/@out/@hidden 注解推导；函数签名类型、
// returnType、reportsDebug、文件路径与角色元数据（@role/@triggerkind/
// @periodparam）仍来自代码与角色注解——它们是执行/身份信息，不属于界面数据。
//
// 形状与扫描输出的界面字段一致（可直接把扫描 JSON 的对应字段搬进来）：
//
//	// @ui {
//	//   "name": "Trigger: Timer",
//	//   "description": "……",
//	//   "params": [
//	//     {"name":"periodSeconds","type":"int","hasDefault":true,"defaultText":"30","role":"config","help":"点火周期（秒）"}
//	//   ],
//	//   "widgets": {"periodSeconds": "digits"},
//	//   "parts": [
//	//     {"kind":"condition-rules","title":"规则","params":["rules"]}
//	//   ],
//	//   "promote": ["states"]
//	// }
//
// 规则：@ui 是严格契约，坏块让扫描整体报错（不静默吞）——JSON 必须是标准
// JSON 对象（数组/标量顶层、未知键、类型不符都报错）；params 的名字必须
// 出现在函数签名里（防拼写漂移导致配置值送不到函数）；widgets 的键同样必须
// 是签名参数、值在允许的控件形态集合内；parts 的 kind/title 必填、params
// 必须是签名参数且一个参数最多被一个区块接管；promote 是参数名数组（每个
// 名字必须是签名参数且出现在 params 里、不重复），命中的参数对象会带上
// "promote": true 下发——容器面板只列 promoted 参数（见前端 derivedParamsOf）。
// name 缺省回落到函数名；description/params/widgets/parts/promote/outs/hidden
// 缺省即空。
//
// 新 UI 模型（layout/groups）与上面这些「老界面字段」并存：layout 是行数组
// （元素行 = 元素数组，repeat 行 = {"key": 序列化目标参数, "repeat": 组名}），
// groups 是组的增删声明（row/addLabel/addStart/removable），元素级 showIf 是
// 纯视图条件。硬规则：组件必须在白名单里、props 只许目录声明的、layout 不许
// 未声明/重复/空行且必须完整（参数与声明出口全覆盖）——错一条整个扫描失败
// （节点不上架）。渲染器只读 layout，没有兜底；契约总表见
// shared/node-ui-spec.md。
type uiDoc struct {
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Params      []Param           `json:"params"`
	Widgets     map[string]string `json:"widgets"`
	Parts       []UIPart          `json:"parts"`
	Promote     []string          `json:"promote"`
	Outs        []Out             `json:"outs"`
	Hidden      bool              `json:"hidden"`
	Layout      []any             `json:"layout"`
	Groups      map[string]any    `json:"groups"`
}

// uiMarkerRe 匹配 @ui 标记行（行首允许 "- " / "* " 列表前缀），捕获标记后
// 同行剩余内容（JSON 可以从标记行开始，也可以从下一行开始）。
var uiMarkerRe = regexp.MustCompile(`^[-*\s]*@ui\b\s*(.*)$`)

// docUI 从函数文档注释里提取并解析 @ui 块（单行或多行 JSON）。hasUI=false
// 表示没有 @ui 块——走注解推导的兼容路径。格式/校验错误一律返回 error。
func docUI(doc *ast.CommentGroup) (uiDoc, bool, error) {
	var out uiDoc
	if doc == nil {
		return out, false, nil
	}
	lines := strings.Split(doc.Text(), "\n")
	start := -1
	for i, raw := range lines {
		m := uiMarkerRe.FindStringSubmatch(strings.TrimSpace(raw))
		if m == nil {
			continue
		}
		if start >= 0 {
			return out, false, fmt.Errorf("只允许一个 @ui 块")
		}
		start = i
		lines[i] = m[1]
	}
	if start < 0 {
		return out, false, nil
	}
	raw, err := jsonObjectText(strings.Join(lines[start:], "\n"))
	if err != nil {
		return out, false, err
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out); err != nil {
		return out, false, fmt.Errorf("JSON 不合法: %w", err)
	}
	return out, true, nil
}

// jsonObjectText 从 s 里截出第一个完整的 JSON 对象文本：从首个 '{' 开始按
// 花括号深度匹配到闭合的 '}'（跳过字符串字面量里的括号与反斜杠转义）；块
// 之后的内容不参与——对象闭合即截断。
func jsonObjectText(s string) (string, error) {
	start := strings.IndexByte(s, '{')
	if start < 0 {
		return "", fmt.Errorf("缺少 JSON 对象（应以 { 开始）")
	}
	depth, inStr, esc := 0, false, false
	for i := start; i < len(s); i++ {
		c := s[i]
		if inStr {
			switch {
			case esc:
				esc = false
			case c == '\\':
				esc = true
			case c == '"':
				inStr = false
			}
			continue
		}
		switch c {
		case '"':
			inStr = true
		case '{':
			depth++
		case '}':
			if depth--; depth == 0 {
				return s[start : i+1], nil
			}
		}
	}
	return "", fmt.Errorf("JSON 对象未闭合（缺 }）")
}

// validateUI 校验 @ui 数据自身的内部一致性：params 名非空、不重复、必须
// 出现在函数签名里（扫描输出按名绑定画布配置值），role 只认 in/config；
// widgets 的键必须是签名参数、值在允许的控件形态集合内；parts 的 kind/title
// 必填、kind 不重复、params 必须是签名参数且一个参数最多被一个区块接管；
// promote 的名字必须是签名参数、出现在 params 里（标记要有落点）、不重复；
// outs 名非空；layout/groups 按新 UI 模型的硬规则校验（见 validateUILayout）。
// 错误信息带上出问题的键，便于定位。
func validateUI(ui uiDoc, sigParams map[string]bool) error {
	seen := map[string]bool{}
	for i, p := range ui.Params {
		if p.Name == "" {
			return fmt.Errorf("params[%d] 缺少 name", i)
		}
		if seen[p.Name] {
			return fmt.Errorf("params 里的 %q 重复", p.Name)
		}
		seen[p.Name] = true
		if !sigParams[p.Name] {
			return fmt.Errorf("params 里的 %q 不在函数签名里", p.Name)
		}
		if p.Role != "" && p.Role != "in" && p.Role != "config" {
			return fmt.Errorf("params 里 %q 的 role=%q 不合法（in|config）", p.Name, p.Role)
		}
	}
	seenPromote := map[string]bool{}
	for i, name := range ui.Promote {
		if name == "" {
			return fmt.Errorf("promote[%d] 的参数名不能为空", i)
		}
		if seenPromote[name] {
			return fmt.Errorf("promote 里的 %q 重复", name)
		}
		seenPromote[name] = true
		if !sigParams[name] {
			return fmt.Errorf("promote 里的 %q 不在函数签名里", name)
		}
		if !seen[name] {
			return fmt.Errorf("promote 里的 %q 不在 params 里", name)
		}
	}
	for name, widget := range ui.Widgets {
		if !sigParams[name] {
			return fmt.Errorf("widgets 里的 %q 不在函数签名里", name)
		}
		if !uiWidgetKinds[widget] {
			return fmt.Errorf("widgets 里 %q 的形态 %q 不合法（%s）", name, widget, uiWidgetKindList)
		}
	}
	seenKinds := map[string]bool{}
	seenPartParam := map[string]string{}
	for i, part := range ui.Parts {
		if part.Kind == "" {
			return fmt.Errorf("parts[%d] 缺少 kind", i)
		}
		if !uiPartKinds[part.Kind] {
			return fmt.Errorf("parts[%d] 的 kind=%q 不合法（%s）", i, part.Kind, uiPartKindList)
		}
		if seenKinds[part.Kind] {
			return fmt.Errorf("parts 里的 %q 重复", part.Kind)
		}
		seenKinds[part.Kind] = true
		if strings.TrimSpace(part.Title) == "" {
			return fmt.Errorf("parts 里 %q 缺少 title", part.Kind)
		}
		seenParam := map[string]bool{}
		for _, name := range part.Params {
			if name == "" {
				return fmt.Errorf("parts 里 %q 的参数名不能为空", part.Kind)
			}
			if seenParam[name] {
				return fmt.Errorf("parts 里 %q 的参数 %q 重复", part.Kind, name)
			}
			seenParam[name] = true
			if !sigParams[name] {
				return fmt.Errorf("parts 里 %q 的参数 %q 不在函数签名里", part.Kind, name)
			}
			if owner, taken := seenPartParam[name]; taken {
				return fmt.Errorf("parts 里的参数 %q 被 %q 与 %q 两个区块接管", name, owner, part.Kind)
			}
			seenPartParam[name] = part.Kind
		}
	}
	for i, o := range ui.Outs {
		if o.Name == "" {
			return fmt.Errorf("outs[%d] 缺少 name", i)
		}
	}
	if err := validateUILayout(ui); err != nil {
		return err
	}
	return nil
}

// markPromotedParams 把 @ui promote 声明的参数标记为「上浮到父级面板」：
// 命中的参数对象带上 promote=true 下发（前端 derivedParamsOf 只列这些）。
// validateUI 已保证每个名字都能在 params 里落地，这里只贴标记。
func markPromotedParams(params []Param, promote []string) {
	if len(promote) == 0 {
		return
	}
	wanted := make(map[string]bool, len(promote))
	for _, name := range promote {
		wanted[name] = true
	}
	for i := range params {
		if wanted[params[i].Name] {
			params[i].Promote = true
		}
	}
}

// uiWidgetKinds 是 @ui widgets 允许的控件形态集合：与前端 node-ui.ts 的
// widgetOf 返回值同一份清单（前端按它选控件，缺省回落类型推导）。
var uiWidgetKinds = map[string]bool{
	"enum": true, "bool": true, "union": true, "json": true,
	"digits": true, "number": true, "text": true,
}

const uiWidgetKindList = "enum|bool|union|json|digits|number|text"

// uiPartKinds 是 @ui parts 允许的区块种类：与前端 UIPartKind 同一份清单
// （容器区块 foreach-array-port / loop-* 由前端适配层声明，函数节点不出现）。
var uiPartKinds = map[string]bool{
	"condition-rules": true,
	"sheet-filter":    true, "sheet-mode": true, "sheet-read-fields": true,
	"sheet-write": true, "sheet-create": true,
	"remind-source": true,
}

const uiPartKindList = "condition-rules|sheet-filter|sheet-mode|sheet-read-fields|sheet-write|sheet-create|remind-source"

// signatureParams 收集函数签名的参数名集合（@ui params 一致性校验用）。
func signatureParams(params *ast.FieldList) map[string]bool {
	out := map[string]bool{}
	if params == nil {
		return out
	}
	for _, fld := range params.List {
		for _, ident := range fld.Names {
			out[ident.Name] = true
		}
	}
	return out
}

// ---------------------------------------------------------------------------
// TypeScript: lightweight single-line signature parsing (the system's UI is
// written in TS, so its functions are recognized the same way).
// ---------------------------------------------------------------------------

var (
	tsFnRe    = regexp.MustCompile(`^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?::\s*([^{]+))?\{`)
	tsArrowRe = regexp.MustCompile(`^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::\s*([^=]+?))?\s*=>\s*`)
)

func parseTsFile(repoFile, path string) []Node {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return parseTsSource(repoFile, raw)
}

// parseTsSource parses one TypeScript source (from disk or embedded) into nodes.
func parseTsSource(repoFile string, raw []byte) []Node {
	lines := strings.Split(string(raw), "\n")
	var nodes []Node
	for i, line := range lines {
		key := repoFile
		if m := tsFnRe.FindStringSubmatch(line); m != nil {
			nodes = append(nodes, tsNode(key, m[1], m[2], m[3], lines, i))
			continue
		}
		if m := tsArrowRe.FindStringSubmatch(line); m != nil {
			params := m[2]
			if params == "" {
				params = m[3]
			}
			nodes = append(nodes, tsNode(key, m[1], params, m[4], lines, i))
		}
	}
	for i := range nodes {
		if nodes[i].Params == nil {
			nodes[i].Params = []Param{}
		}
	}
	return dedupeNodes(nodes)
}

func tsNode(key, name, paramsRaw, returnRaw string, lines []string, index int) Node {
	n := Node{
		ID:          key + "#" + name,
		Name:        name,
		Language:    "typescript",
		ReturnType:  strings.TrimSpace(returnRaw),
		Description: commentAbove(lines, index),
		Params:      splitTsParams(paramsRaw),
	}
	return n
}

var paramRe = regexp.MustCompile(`^(\*{0,2}|\.\.\.)?([A-Za-z_$][\w$]*)\s*(\?)?\s*(?::\s*([\s\S]*))?$`)

func splitTsParams(raw string) []Param {
	var params []Param
	for _, chunk := range splitTopLevel(strings.TrimSpace(raw), ',') {
		chunk = strings.TrimSpace(chunk)
		if chunk == "" || chunk == "/" || chunk == "*" {
			continue
		}
		eq := strings.Index(chunk, "=")
		head, defText := chunk, ""
		hasDefault := eq >= 0
		if eq >= 0 {
			head = strings.TrimSpace(chunk[:eq])
			defText = strings.TrimSpace(chunk[eq+1:])
		}
		m := paramRe.FindStringSubmatch(head)
		if m == nil {
			continue
		}
		params = append(params, Param{
			Name:        m[1] + m[2],
			Type:        strings.TrimSpace(m[4]),
			HasDefault:  hasDefault || m[3] == "?",
			DefaultText: defText,
		})
	}
	return params
}

func splitTopLevel(src string, sep byte) []string {
	var out []string
	depth := 0
	cur := ""
	var inStr byte
	for i := 0; i < len(src); i++ {
		ch := src[i]
		if inStr != 0 {
			cur += string(ch)
			if ch == inStr {
				inStr = 0
			}
			continue
		}
		switch {
		case ch == '"' || ch == '\'' || ch == '`':
			inStr = ch
			cur += string(ch)
		case strings.ContainsRune("([{<", rune(ch)):
			depth++
			cur += string(ch)
		case strings.ContainsRune(")]}>", rune(ch)):
			if depth > 0 {
				depth--
			}
			cur += string(ch)
		case ch == sep && depth == 0:
			out = append(out, cur)
			cur = ""
		default:
			cur += string(ch)
		}
	}
	if strings.TrimSpace(cur) != "" {
		out = append(out, cur)
	}
	return out
}

func commentAbove(lines []string, index int) string {
	var out []string
	for i := index - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" {
			break
		}
		if !strings.HasPrefix(line, "//") {
			break
		}
		out = append([]string{strings.TrimSpace(strings.TrimPrefix(line, "//"))}, out...)
	}
	return strings.Join(out, " ")
}

// ---------------------------------------------------------------------------
// Source dispatch.
// ---------------------------------------------------------------------------

func parseSource(key, path string) ([]Node, error) {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".go":
		return parseGoFile(key, path)
	case ".ts", ".tsx":
		return parseTsFile(key, path), nil
	}
	return nil, nil
}
