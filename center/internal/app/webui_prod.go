//go:build !pwa_dev

// Production web UI embedding: the built web/dist is copied here by
// alive.sh before `go build`. In dev mode (pwa_dev tag) this file is
// excluded and webui_dev.go provides a nil handler instead.
package app

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"strings"
)

//go:embed all:webui/dist
var webuiFS embed.FS

// webuiBuildInfoWarning compares the build stamp the web build writes into
// webui/dist/build-info.json (see web/vite.config.ts) with the canvas feature
// markers the center requires. A binary that embeds a web UI older than its own
// required features serves a client whose every save is rejected with 422
// (the 2026-10 incident) — refreshing the page and unregistering the service
// worker cannot help, because the stale bundle is what the server itself
// ships. Returns "" when the embedded UI is current; otherwise one line to log
// loudly at startup (and to fail the build-info regression test).
func webuiBuildInfoWarning(required []string) string {
	raw, err := fs.ReadFile(webuiFS, "webui/dist/build-info.json")
	if err != nil {
		return "embedded web UI has no build-info.json (predates the build stamp) — rebuild web (npm run build) before building center, or served clients will be rejected by the save gate"
	}
	var info struct {
		Features []string `json:"features"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return fmt.Sprintf("embedded web UI build-info.json is unreadable: %v", err)
	}
	have := map[string]bool{}
	for _, f := range info.Features {
		have[f] = true
	}
	var missing []string
	for _, f := range required {
		if !have[f] {
			missing = append(missing, f)
		}
	}
	if len(missing) > 0 {
		return fmt.Sprintf(
			"embedded web UI is STALE: it lacks canvas features %s — the save gate will reject every canvas save from the served UI; rebuild web (npm run build) before building center",
			strings.Join(missing, ", "))
	}
	return ""
}

// makeStaticHandler returns an http.Handler that serves the embedded
// PWA frontend (index.html + hashed assets + sw.js) with SPA fallback.
func makeStaticHandler() http.Handler {
	// Go 的 mime 表不认识 .webmanifest，FileServer 会把 manifest 嗅探成
	// text/plain；装 PWA 时部分浏览器按 JSON MIME 校验，这里显式声明。
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
	sub, _ := fs.Sub(webuiFS, "webui/dist")
	fileServer := http.FileServer(http.FS(sub))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		// SPA fallback: any path without a file extension serves index.html
		// so client-side routing works.
		if !strings.Contains(path[strings.LastIndex(path, "/")+1:], ".") {
			// 入口 HTML 每次回源校验：没有这个头，浏览器会按 Last-Modified 启发式
			// 缓存 index.html，升级后长驻标签页一直引用已删除的哈希资源。没有 SW
			// 兜底的访问（局域网 http、非安全上下文）尤其依赖这里。
			w.Header().Set("Cache-Control", "no-cache")
			r2 := r.Clone(r.Context())
			r2.URL.Path = "/"
			fileServer.ServeHTTP(w, r2)
			return
		}
		// sw.js 与 manifest 必须回源：autoUpdate 靠新脚本生效，启发式缓存会拖住
		// 升级；manifest 改了图标/名称也要被安装判定立刻看到。
		if strings.HasSuffix(path, "/sw.js") || strings.HasSuffix(path, "/manifest.webmanifest") {
			w.Header().Set("Cache-Control", "no-cache")
		}
		fileServer.ServeHTTP(w, r)
	})
}
