//go:build !pwa_dev

// Production web UI embedding: the built web/dist is copied here by
// alive.sh before `go build`. In dev mode (pwa_dev tag) this file is
// excluded and webui_dev.go provides a nil handler instead.
package app

import (
	"embed"
	"io/fs"
	"mime"
	"net/http"
	"strings"
)

//go:embed all:webui/dist
var webuiFS embed.FS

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
