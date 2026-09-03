//go:build linux

package backend

import _ "embed"

//go:embed assets/boss-linux-amd64
var bossBinary []byte
