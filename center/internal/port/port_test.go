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
	if _, err := Allocate("", port); err == nil {
		t.Fatalf("Allocate(\"\", %d) succeeded while the preferred port was occupied", port)
	}
}

func TestAllocateChoosesDynamicPortWhenNoPreferredPortIsConfigured(t *testing.T) {
	port, err := Allocate("", 0)
	if err != nil {
		t.Fatalf("Allocate(\"\", 0): %v", err)
	}
	if port <= 0 {
		t.Fatalf("Allocate(\"\", 0) returned invalid port %d", port)
	}
}

// TestAllocateBindsRequestedHost verifies a non-empty host is honored: the
// port is bindable on 0.0.0.0, not only on loopback.
func TestAllocateBindsRequestedHost(t *testing.T) {
	port, err := Allocate("0.0.0.0", 0)
	if err != nil {
		t.Fatalf("Allocate(0.0.0.0, 0): %v", err)
	}
	if port <= 0 {
		t.Fatalf("Allocate(0.0.0.0, 0) returned invalid port %d", port)
	}
	ln, err := Listen("0.0.0.0", port)
	if err != nil {
		t.Fatalf("Listen(0.0.0.0, %d): %v", port, err)
	}
	defer ln.Close()
	if addr := ln.Addr().(*net.TCPAddr); addr.IP.IsLoopback() {
		t.Fatalf("listener on %v is loopback-only, want the requested 0.0.0.0", addr)
	}
}

// TestAllocateEmptyHostMeansLoopback verifies the empty-host default really
// targets 127.0.0.1: a port occupied on loopback makes Allocate("", port) fail.
func TestAllocateEmptyHostMeansLoopback(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	defer listener.Close()

	port := listener.Addr().(*net.TCPAddr).Port
	if _, err := Allocate("", port); err == nil {
		t.Fatalf("Allocate(\"\", %d) succeeded while 127.0.0.1:%d was occupied", port, port)
	}
}

// TestAllocateRejectsNonIPHost verifies an obviously invalid host fails with an
// error instead of a DNS lookup at bind time.
func TestAllocateRejectsNonIPHost(t *testing.T) {
	if _, err := Allocate("not-an-ip", 0); err == nil {
		t.Fatal("Allocate accepted a non-IP bind host")
	}
	if _, err := Listen("not-an-ip", 0); err == nil {
		t.Fatal("Listen accepted a non-IP bind host")
	}
}
