package nodelogic

import "embed"

// Sources carries this package's Go sources compiled into the binary.
//
// The topology scanner's auto mode reads node definitions from
// <root>/center/internal/nodelogic when a checkout exists (dev / repo runs).
// Installed builds have no checkout on disk, so topology.Scan falls back to
// these embedded sources — the node palette (and therefore the default canvas
// and Session Sheet row creation) then works out of the box. File keys stay
// "center/internal/nodelogic/<file>.go" so node IDs match the live scan
// exactly and saved canvases keep restoring.
//
//go:embed *.go
var Sources embed.FS
