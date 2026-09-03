//go:build windows

package backend

import _ "embed"

//go:embed assets/boss-windows-amd64.exe
var bossBinary []byte
