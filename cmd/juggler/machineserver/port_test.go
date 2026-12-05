//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"net"
	"strconv"
	"strings"
	"testing"
)

// TestTheServerListensOnItsPortOrTheNextFreeOne: the machine server listens on
// every interface — the LAN gate, not the bind, decides who gets in — at the
// port it is given (DefaultPort unless told otherwise) or, when that is taken,
// the first free port after it, so its address stays one a person can
// remember. A port something else holds on loopback alone counts as taken: on
// some systems a bind on every interface still succeeds beside it, and every
// client on this machine, which dials loopback, would reach that other thing.
// Port 0 is any port the OS assigns. Clients dial the loopback address.
func TestTheServerListensOnItsPortOrTheNextFreeOne(t *testing.T) {
	if DefaultPort != 3939 {
		t.Fatalf("DefaultPort = %d, want 3939", DefaultPort)
	}
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = held.Close() }()
	busy := held.Addr().(*net.TCPAddr).Port

	ln, err := listenAll(busy, false)
	if err != nil {
		t.Fatalf("listen from busy port %d: %v", busy, err)
	}
	got := ln.Addr().(*net.TCPAddr)
	dial := dialAddr(ln)
	_ = ln.Close()
	if got.Port <= busy || got.Port > busy+10 || !got.IP.IsUnspecified() {
		t.Fatalf("starting from port %d, busy on loopback, listened on %s; want every interface, a port just after it", busy, got)
	}
	if want := "127.0.0.1:" + strconv.Itoa(got.Port); dial != want {
		t.Errorf("dial address %q, want %q", dial, want)
	}

	ln, err = listenAll(0, false)
	if err != nil {
		t.Fatalf("listen on port 0: %v", err)
	}
	got = ln.Addr().(*net.TCPAddr)
	defer func() { _ = ln.Close() }()
	if got.Port == 0 || !got.IP.IsUnspecified() {
		t.Fatalf("port 0 listened on %s; want an OS-assigned port on every interface", got)
	}

	// Reachable at this machine's own LAN address, not only on loopback.
	addrs := lanAddresses()
	if len(addrs) == 0 {
		t.Skip("this machine has no LAN address to dial")
	}
	conn, err := net.Dial("tcp", net.JoinHostPort(addrs[0].ip, strconv.Itoa(got.Port)))
	if err != nil {
		t.Fatalf("dial %s on the LAN address %s: %v", got, addrs[0].ip, err)
	}
	_ = conn.Close()
}

// TestAStrictPortNeverMoves: under --port-strict the server listens at the
// port it is given or not at all — a reverse proxy's upstream names that port,
// and a server that moved off it would look healthy while the proxy failed. A
// port something else holds on loopback alone counts as taken here too.
// --port-strict with port 0, which names no port, is refused as a usage error.
func TestAStrictPortNeverMoves(t *testing.T) {
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = held.Close() }()
	busy := held.Addr().(*net.TCPAddr).Port

	if ln, err := listenAll(busy, true); err == nil {
		got := ln.Addr()
		_ = ln.Close()
		t.Fatalf("strict on busy port %d listened on %s; want an error", busy, got)
	} else if !strings.Contains(err.Error(), "port "+strconv.Itoa(busy)+" is in use") {
		t.Fatalf("strict on busy port %d: error %q does not say that port is in use", busy, err)
	}

	// A port let go is free to anything on this machine — another test run's
	// server — that binds it first. A refusal of a port something then answers
	// on is listenAll right, and another freed port is tried; a refusal of one
	// nothing answers on is the fault.
	_ = held.Close()
	var ln net.Listener
	for range 8 {
		if ln, err = listenAll(busy, true); err == nil {
			break
		}
		conn, derr := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(busy))
		if derr != nil {
			t.Fatalf("strict on free port %d: %v", busy, err)
		}
		_ = conn.Close()
		if busy, err = freedPort(); err != nil {
			t.Fatal(err)
		}
	}
	if ln == nil {
		t.Fatal("strict: every freed port was taken by something else before it could be bound")
	}
	got := ln.Addr().(*net.TCPAddr)
	_ = ln.Close()
	if got.Port != busy || !got.IP.IsUnspecified() {
		t.Fatalf("strict on free port %d listened on %s; want that port on every interface", busy, got)
	}

	if code := RunCommand([]string{"--port", "0", "--port-strict"}, nil, nil, nil); code != 2 {
		t.Fatalf("serve --port 0 --port-strict exited %d, want 2 (usage)", code)
	}
}

// freedPort is a port the OS gave a loopback listener, let go again.
func freedPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer func() { _ = ln.Close() }()
	return ln.Addr().(*net.TCPAddr).Port, nil
}
