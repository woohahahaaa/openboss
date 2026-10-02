package app

import (
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
)

// devViteProxyEnv names the env var holding the Vite dev-server base URL
// (e.g. http://127.0.0.1:18006). Set by alive.sh in dev mode.
const devViteProxyEnv = "OPENBOSS_VITE_URL"

// devViteProxy returns a catch-all handler that reverse-proxies every request
// not already claimed by /api or /eye to the Vite dev server named by
// OPENBOSS_VITE_URL. That lets `boss serve --dev` publish BOTH the frontend
// and the backend on the single Center port while Vite still provides HMR.
// Returns nil when the env var is unset/invalid, so the caller keeps the
// embedded PWA (or the nil handler of a pwa_dev build) unchanged.
func devViteProxy() http.Handler {
	raw := strings.TrimSpace(os.Getenv(devViteProxyEnv))
	if raw == "" {
		return nil
	}
	target, err := url.Parse(raw)
	if err != nil || target.Scheme == "" || target.Host == "" {
		return nil
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	// Rewrite the Host header to the Vite server so its host check (which we
	// keep permissive anyway) never sees the public Center port.
	director := proxy.Director
	proxy.Director = func(r *http.Request) {
		director(r)
		r.Host = target.Host
	}
	return proxy
}
