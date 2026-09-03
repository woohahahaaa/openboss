//go:build darwin

package backend

import _ "embed"

//go:embed assets/boss-darwin-universal
var bossBinary []byte
