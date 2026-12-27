//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
)

// withSubnets makes subnets this machine's interfaces' for the test.
func withSubnets(t *testing.T, subnets ...lanSubnet) {
	t.Helper()
	prev := listLANSubnets
	listLANSubnets = func() []lanSubnet { return subnets }
	t.Cleanup(func() { listLANSubnets = prev })
}

// homeSubnets are a home network's: IPv4 and a ULA on Wi-Fi, IPv4 link-local,
// and a public subnet on a second interface, as a machine on the internet
// has.
var homeSubnets = []lanSubnet{
	{"en0", netip.MustParsePrefix("192.168.1.0/24")},
	{"en0", netip.MustParsePrefix("fd12:3456:789a:1::/64")},
	{"en1", netip.MustParsePrefix("169.254.0.0/16")},
	{"en2", netip.MustParsePrefix("203.0.113.0/24")},
}

// TestOpenDoorAdmitsOnlyThisNetwork: the open door lets in an address in a
// private range on-link in one of the machine's subnets, and nothing else: no
// private address on another network, no public one even on-link, nothing in
// Tailscale's ranges.
func TestOpenDoorAdmitsOnlyThisNetwork(t *testing.T) {
	for _, c := range []struct {
		addr string
		want bool
	}{
		{"192.168.1.20", true},
		{"::ffff:192.168.1.20", true},
		{"fd12:3456:789a:1::20", true},
		{"169.254.7.8", true},
		{"192.168.2.20", false},
		{"10.0.0.5", false},
		{"fd12:3456:789a:2::20", false},
		{"203.0.113.9", false},
		{"8.8.8.8", false},
		{"100.101.102.103", false},
		{"fd7a:115c:a1e0::1", false},
		{"127.0.0.1", false},
		{"fe80::1", false},
	} {
		subnets := homeSubnets
		if c.addr == "fd7a:115c:a1e0::1" {
			// Even a subnet that holds it does not make the tailnet this network.
			subnets = append(subnets, lanSubnet{"utun4", netip.MustParsePrefix("fd7a:115c:a1e0::/48")})
		}
		if got := openDoorAdmits(netip.MustParseAddr(c.addr), subnets); got != c.want {
			t.Errorf("openDoorAdmits(%s) = %v, want %v", c.addr, got, c.want)
		}
	}
}

// openDoorCall is a call to h from addr under host, which reaches anything
// only on a caller the gate recognised: minting a ticket.
func openDoorCall(h http.Handler, addr, host string) int {
	return gateCall(h, addr, host, "POST", "/api/pair/ticket", "").Code
}

// TestOpenDoorLetsInThisNetworkUntilItShuts: while the door is open, a LAN
// caller on this network is let in without pairing, and one through the
// user's proxy, on the tailnet, or off this network still meets pairing. A
// caller let in can neither mint a code, answer a request to connect, nor
// switch LAN access. Putting one out keeps it out while the door stays open
// for others; shutting the door, or switching LAN access off, ends what every
// caller it let in holds. The door is never open as a server starts.
func TestOpenDoorLetsInThisNetworkUntilItShuts(t *testing.T) {
	withSubnets(t, homeSubnets...)
	s, h := gateServer(t)
	s.allowedHosts = allowedFor(t, "box.example")
	const host = "192.168.1.5:3939"
	if s.doorOpen() || openDoorCall(h, lanPhone, host) != http.StatusUnauthorized {
		t.Fatal("the door was open before anyone opened it")
	}
	if rec := gateCall(h, lanLaptop, host, "PUT", "/api/server/lan", `{"open":true}`); rec.Code == http.StatusOK || s.doorOpen() {
		t.Fatalf("a LAN caller opened the door: %d", rec.Code)
	}
	if rec := call(h, "", "PUT", "/api/server/lan", `{"open":true}`, true, nil); rec.Code != http.StatusOK || !s.doorOpen() {
		t.Fatalf("open the door here: %d %s", rec.Code, rec.Body)
	}

	if code := openDoorCall(h, lanPhone, host); code != http.StatusOK {
		t.Fatalf("a caller on this network, door open: %d", code)
	}
	for _, c := range []struct{ what, addr, host string }{
		{"through the proxy", "127.0.0.1:50000", "box.example"},
		{"on the tailnet", "100.101.102.103:5000", "100.64.0.1:3939"},
		{"off this network", "10.0.0.5:5000", host},
	} {
		if code := openDoorCall(h, c.addr, c.host); code != http.StatusUnauthorized {
			t.Errorf("a caller %s was let in: %d", c.what, code)
		}
	}
	for _, c := range []struct{ what, method, path, body string }{
		{"mint a code", "POST", "/pair/new", `{}`},
		{"approve a request", "POST", "/pair/requests/approve", `{"number":"42"}`},
		{"list the requests", "GET", "/pair/requests", ""},
		{"switch LAN access", "PUT", "/api/server/lan", `{"enabled":false}`},
	} {
		// The control API refuses it for want of the token, the pairing
		// routes for want of a credential that may pair.
		if rec := gateCall(h, lanPhone, host, c.method, c.path, c.body); rec.Code != http.StatusForbidden && rec.Code != http.StatusUnauthorized {
			t.Errorf("a caller let in without pairing could %s: %d %s", c.what, rec.Code, rec.Body)
		}
	}
	if !s.lan.Load() || !s.doorOpen() {
		t.Fatal("a caller let in without pairing switched LAN access")
	}

	// A ticket stands for what its caller holds: put out, the caller's goes.
	held := ticketOf(t, h, lanPhone, host)
	if rec := call(h, "", "DELETE", "/api/server/lan/open/192.168.1.20", "", true, nil); rec.Code != http.StatusOK {
		t.Fatalf("put out: %d %s", rec.Code, rec.Body)
	}
	if _, ok := s.takeTicket(held, httptest.NewRequest("GET", "/", nil)); ok {
		t.Error("what a caller put out held lives on")
	}
	if code := openDoorCall(h, lanPhone, host); code != http.StatusUnauthorized {
		t.Errorf("a caller put out came back in: %d", code)
	}
	if code := openDoorCall(h, lanLaptop, host); code != http.StatusOK {
		t.Errorf("another caller, after one was put out: %d", code)
	}

	held = ticketOf(t, h, lanLaptop, host)
	if rec := call(h, "", "PUT", "/api/server/lan", `{"enabled":false}`, true, nil); rec.Code != http.StatusOK || s.doorOpen() {
		t.Fatalf("LAN access off left the door open: %d", rec.Code)
	}
	if _, ok := s.takeTicket(held, httptest.NewRequest("GET", "/", nil)); ok {
		t.Error("switching LAN access off left what the door let in alive")
	}
	s.setLAN(true)
	if s.doorOpen() || openDoorCall(h, lanLaptop, host) != http.StatusUnauthorized {
		t.Error("LAN access back on reopened the door")
	}

	// Shutting the door alone, LAN access left on, ends it too.
	s.setDoor(true)
	held = ticketOf(t, h, lanLaptop, host)
	if rec := call(h, "", "PUT", "/api/server/lan", `{"enabled":true,"open":false}`, true, nil); rec.Code != http.StatusOK || s.doorOpen() || !s.lan.Load() {
		t.Fatalf("shut the door: %d", rec.Code)
	}
	if _, ok := s.takeTicket(held, httptest.NewRequest("GET", "/", nil)); ok {
		t.Error("shutting the door left what it let in alive")
	}

	// A server starting with LAN access on starts with the door shut.
	fresh, _ := gateServer(t)
	fresh.setLAN(true)
	if fresh.doorOpen() {
		t.Error("a server started with the door open")
	}
}

// TestOpenDoorShutAsACallerComesInEndsIt: a caller the checker let in just
// before the door shut, or just before it was put out, is not yet held when
// the door revokes what it let in; its request is ended as it is held, so
// nothing it opens (a socket) outlives the door.
func TestOpenDoorShutAsACallerComesInEndsIt(t *testing.T) {
	withSubnets(t, homeSubnets...)
	s, _ := gateServer(t)
	for _, shut := range []struct {
		what string
		do   func()
	}{
		{"the door shut", func() { s.setDoor(false) }},
		{"the caller put out", func() { s.putOut("192.168.1.20") }},
	} {
		s.setDoor(true)
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr, r.Host = lanPhone, "192.168.1.5:3939"
		caller, ok, err := openLANChecker{s}.Check(r)
		if !ok || err != nil {
			t.Fatalf("the door did not let %s in: %v", lanPhone, err)
		}
		shut.do()
		live := false
		s.serveHeld(httptest.NewRecorder(), r, caller.Credential.ID, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			live = r.Context().Err() == nil
		}))
		if live {
			t.Errorf("a request let in as %s carried on", shut.what)
		}
		s.setDoor(false)
	}
}

// TestOpenDoorRefusesForwardedCallers: a caller on this network that forwards
// for someone else — a reverse proxy on another machine, naming the user's
// public host or saying whom it forwards for — still meets pairing.
func TestOpenDoorRefusesForwardedCallers(t *testing.T) {
	withSubnets(t, homeSubnets...)
	s, h := gateServer(t)
	s.allowedHosts = allowedFor(t, "box.example")
	s.setDoor(true)
	const host = "192.168.1.5:3939"
	if code := openDoorCall(h, lanLaptop, host); code != http.StatusOK {
		t.Fatalf("a caller on this network, door open: %d", code)
	}
	for _, c := range []struct {
		what   string
		host   string
		header http.Header
	}{
		{"naming the user's public host", "box.example", nil},
		{"with X-Forwarded-For", host, http.Header{"X-Forwarded-For": {"203.0.113.50"}}},
		{"with Forwarded", host, http.Header{"Forwarded": {"for=203.0.113.50"}}},
		{"with X-Real-Ip", host, http.Header{"X-Real-Ip": {"203.0.113.50"}}},
	} {
		if rec := gateCall(h, lanPhone, c.host, "POST", "/api/pair/ticket", "", c.header); rec.Code != http.StatusUnauthorized {
			t.Errorf("a forwarded caller %s was let in: %d", c.what, rec.Code)
		}
	}
}

// ticketOf mints a ticket as the caller from addr, which the gate must let in:
// it stands for what that caller holds.
func ticketOf(t *testing.T, h http.Handler, addr, host string) string {
	t.Helper()
	rec := gateCall(h, addr, host, "POST", "/api/pair/ticket", "")
	var got ticketResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Ticket == "" {
		t.Fatalf("%s is not let in: %d %s", addr, rec.Code, rec.Body)
	}
	return got.Ticket
}
