// Package courier is the public re-export surface that lets the OpenBoss
// Courier module reuse the Wails shell's shared internals — the static
// asset proxy and the embedded EYE bundle — without violating Go's
// internal-package rule (an "internal" package may only be imported from
// within its own tree). It lives in its own nested module whose import path
// sits under github.com/woohahahaaa/wogo/wails, so wails/ itself stays
// untouched.
package courier

import (
	"embed"

	"github.com/woohahahaaa/wogo/wails/internal/eyeembed"
	"github.com/woohahahaaa/wogo/wails/internal/proxy"
)

// Proxy mirrors wails/internal/proxy.Proxy (all methods are usable).
type Proxy = proxy.Proxy

// NewProxy constructs the shared static-assets + loopback proxy rooted at
// frontend/dist inside the given embed.
func NewProxy(assetsFS embed.FS) *Proxy {
	return proxy.New(assetsFS)
}

// ExtractEye materialises the embedded EYE tree under ~/.openboss/eye and
// returns that path.
func ExtractEye(logf func(string, ...any)) (string, error) {
	return eyeembed.Extract(logf)
}