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
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Param is one function parameter. The node card decides how to show it:
// Role "in" (or, by fallback, a parameter without a default) becomes an input
// port; Role "config" (or any parameter carrying a default) becomes an
// auto-rendered user-setting control. Help carries the description written
// next to the @in / @config annotation.
type Param struct {
	Name        string `json:"name"`
	Type        string `json:"type"`
	HasDefault  bool   `json:"hasDefault"`
	DefaultText string `json:"defaultText"`
	Role        string `json:"role,omitempty"` // "in" | "config"
	Help        string `json:"help,omitempty"`
}

// Node is one scanned function rendered as a node card.
type Node struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Language    string  `json:"language"` // "go" | "typescript"
	FilePath    string  `json:"filePath"` // relative to the scan root
	Description string  `json:"description"`
	Params      []Param `json:"params"`
	ReturnType  string  `json:"returnType"`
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
// resolved and the single dedicated folder (<root>/center/internal/nodelogic)
// is scanned — the folder where Center ↔ activity sheet ↔ bridge logic is
// meant to live. Nothing outside that folder is auto-scanned.
func Scan(dir string) (*Result, error) {
	resolved, err := ResolveRoot(dir)
	if err != nil {
		return nil, err
	}
	res := &Result{Dir: resolved, RootName: filepath.Base(resolved)}
	var targets []string
	if dir == "" {
		// Auto mode: only the node-logic directory, never the whole repo.
		if nd := filepath.Join(resolved, "center", "internal", "nodelogic"); isDir(nd) {
			targets = []string{nd}
		}
		if len(targets) == 0 {
			return res, nil
		}
	} else {
		targets = []string{resolved}
	}
	seen := map[string]bool{}
	for _, sub := range targets {
		collectDir(res, sub, resolved, seen)
	}
	sort.Slice(res.Nodes, func(i, j int) bool {
		a, b := res.Nodes[i], res.Nodes[j]
		if a.FilePath != b.FilePath {
			return a.FilePath < b.FilePath
		}
		return a.Name < b.Name
	})
	res.NodeCount = len(res.Nodes)
	return res, nil
}

func isDir(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// ResolveRoot answers "which folder should the scanner look in?". An explicit
// path wins; otherwise Center's project root is found by walking up from the
// working directory until a go.mod (or a <root>/center/go.mod — the wogo repo
// layout) appears.
func ResolveRoot(explicit string) (string, error) {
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
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for dir := cwd; ; dir = filepath.Dir(dir) {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		if _, err := os.Stat(filepath.Join(dir, "center", "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("topology: no go.mod or center/go.mod found above %s", cwd)
		}
	}
}

// Dir names never scanned: build output, vendored code and VCS metadata.
var skippedDirs = map[string]bool{
	"node_modules": true,
	"vendor":       true,
	"dist":         true,
	"build":        true,
	".git":         true,
	".playwright-mcp": true,
	".omo":         true,
}

const maxFileBytes = 512 * 1024

func collectDir(res *Result, dir, root string, seen map[string]bool) {
	_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			if path != dir && skippedDirs[d.Name()] {
				return filepath.SkipDir
			}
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
		res.FileCount++
		nodes := parseSource(key, path)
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

func parseGoFile(repoFile, path string) []Node {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, raw, parser.ParseComments)
	if err != nil {
		return nil
	}
	var nodes []Node
	for _, decl := range f.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Name == nil || fd.Body == nil {
			continue
		}
		// Methods (receiver funcs) are skipped: a node is a self-contained
		// function, and method names collide across types within one file.
		if fd.Recv != nil {
			continue
		}
		descLines, annots := docLines(fd.Doc)
		n := Node{
			ID:          repoFile + "#" + fd.Name.Name,
			Name:        fd.Name.Name,
			Language:    "go",
			ReturnType:  formatResults(fd.Type.Results),
			Description: strings.Join(descLines, " "),
		}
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
		nodes = append(nodes, n)
	}
	return dedupeNodes(nodes)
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
}

var (
	inAnnotRe     = regexp.MustCompile(`^[-*\s]*@in\s+([\p{L}][\p{L}\p{N}_]*)\s*(?:[:：]\s*(.*))?$`)
	configAnnotRe = regexp.MustCompile(`^[-*\s]*@config\s+([\p{L}][\p{L}\p{N}_]*)(?:=\s*("[^"]*"|'[^']*'|[^\s:：]+))?\s*(?:[:：]\s*(.*))?$`)
)

// docLines splits a function doc comment into the prose description lines
// (directive lines removed) and the per-parameter annotation map.
func docLines(doc *ast.CommentGroup) ([]string, map[string]paramAnnot) {
	annots := map[string]paramAnnot{}
	if doc == nil {
		return nil, annots
	}
	var desc []string
	for _, raw := range strings.Split(doc.Text(), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if m := configAnnotRe.FindStringSubmatch(line); m != nil {
			a := annots[m[1]]
			a.role = "config"
			a.def = strings.TrimSpace(m[2])
			a.help = strings.TrimSpace(m[3])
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
		desc = append(desc, line)
	}
	return desc, annots
}

// annotateParam merges a doc annotation onto a scanned signature parameter.
func annotateParam(p Param, a paramAnnot) Param {
	if a.role == "" {
		return p
	}
	p.Role = a.role
	p.Help = a.help
	if a.role == "config" && a.def != "" {
		p.HasDefault = true
		p.DefaultText = strings.Trim(a.def, `"'`)
	}
	return p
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

func parseSource(key, path string) []Node {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".go":
		return parseGoFile(key, path)
	case ".ts", ".tsx":
		return parseTsFile(key, path)
	}
	return nil
}