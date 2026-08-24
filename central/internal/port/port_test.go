package port

import (
	"net"
	"testing"
)

func TestAllocateReturnsErrorWhenPreferredPortIsOccupied(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	defer listener.Close()

	port := listener.Addr().(*net.TCPAddr).Port
	if _, err := Allocate(port); err == nil {
		t.Fatalf("Allocate(%d) succeeded while the preferred port was occupied", port)
	}
}

func TestAllocateChoosesDynamicPortWhenNoPreferredPortIsConfigured(t *testing.T) {
	port, err := Allocate(0)
	if err != nil {
		t.Fatalf("Allocate(0): %v", err)
	}
	if port <= 0 {
		t.Fatalf("Allocate(0) returned invalid port %d", port)
	}
}
