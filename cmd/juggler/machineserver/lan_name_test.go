//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"net"
	"net/http"
	"net/netip"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"juggler/internal/lanfind"
)

// useLANAddresses makes the machine's LAN addresses whatever *addrs holds
// when asked, and runs every check of the name in place, while the test runs.
func useLANAddresses(t *testing.T, addrs *[]lanAddress) {
	t.Helper()
	prevList, prevCheck := listLANAddresses, checkInBackground
	listLANAddresses = func() []lanAddress { return slices.Clone(*addrs) }
	checkInBackground = func(check func()) { check() }
	t.Cleanup(func() { listLANAddresses, checkInBackground = prevList, prevCheck })
}

// nameAnswers is a network on which each .local name is answered by the
// addresses it maps to, and which records every name asked about.
type nameAnswers struct {
	answers map[string][]string
	asked   []string
}

func (n *nameAnswers) lookup(host string) ([]netip.Addr, error) {
	n.asked = append(n.asked, host)
	var out []netip.Addr
	for _, a := range n.answers[host] {
		out = append(out, netip.MustParseAddr(a))
	}
	return out, nil
}

// TestLANNameTakenElsewhereClaimsTheNext: when another machine answers for the
// name the server claims, the server claims the next number, keeps it for the
// next start, and shows it first once only its own address answers for it.
// A name no one answers for is never shown.
func TestLANNameTakenElsewhereClaimsTheNext(t *testing.T) {
	addrs := []lanAddress{{iface: "en0", ip: "192.168.1.4"}}
	useLANAddresses(t, &addrs)
	name := lanfind.MachineName()
	first, second := lanfind.HostName(name, 1), lanfind.HostName(name, 2)
	net := &nameAnswers{answers: map[string][]string{
		first:  {"192.168.1.4", "192.168.1.77"}, // this machine's answer, and another's
		second: {"192.168.1.4"},
	}}
	ads := &fakeAdverts{}
	path := filepath.Join(t.TempDir(), "lan-name.json")
	s := &Server{reg: newRegistry(), addr: "127.0.0.1:3941", advertise: ads.advertise, lookupName: net.lookup, lanNamePath: path}
	s.setLAN(true)
	defer s.stopAdvertising()

	if !slices.Equal(net.asked, []string{first, second}) {
		t.Fatalf("asked about %v; want %s, then %s once it was taken", net.asked, first, second)
	}
	if got := s.lanHost(); got != second {
		t.Fatalf("shown at %q, want %q", got, second)
	}
	st := s.lanState("")
	if len(st.URLs) == 0 || !st.URLs[0].Name || !strings.Contains(st.URLs[0].URL, "//"+second+":3941/") || st.Host != second {
		t.Errorf("LAN access lists %+v (host %q); want %s first, as the name", st.URLs, st.Host, second)
	}

	again := &nameAnswers{answers: map[string][]string{second: {"192.168.1.4"}}}
	s2 := &Server{reg: newRegistry(), addr: "127.0.0.1:3942", advertise: (&fakeAdverts{}).advertise, lookupName: again.lookup, lanNamePath: path}
	s2.setLAN(true)
	defer s2.stopAdvertising()
	if !slices.Equal(again.asked, []string{second}) || s2.lanHost() != second {
		t.Errorf("the next start asked about %v and is shown at %q; want the name it claimed, %s", again.asked, s2.lanHost(), second)
	}

	silent := &nameAnswers{}
	s3 := &Server{reg: newRegistry(), addr: "127.0.0.1:3943", advertise: (&fakeAdverts{}).advertise, lookupName: silent.lookup}
	s3.setLAN(true)
	defer s3.stopAdvertising()
	if s3.lanHost() != "" || s3.lanState("").Host != "" {
		t.Errorf("a name no one answered for is shown at %q", s3.lanHost())
	}
}

// TestLANNameAnsweredLinkLocalIsNotTaken: the responder answers a check on
// every interface it is asked on, one with only a self-assigned 169.254
// address among them, which the server's LAN addresses leave out. That answer
// is this machine's own, not another's claim on the name.
func TestLANNameAnsweredLinkLocalIsNotTaken(t *testing.T) {
	addrs := []lanAddress{{iface: "en0", ip: "192.168.1.4"}}
	useLANAddresses(t, &addrs)
	first := lanfind.HostName(lanfind.MachineName(), 1)
	net := &nameAnswers{answers: map[string][]string{first: {"192.168.1.4", "169.254.3.9"}}}
	s := &Server{reg: newRegistry(), addr: "127.0.0.1:3941", advertise: (&fakeAdverts{}).advertise, lookupName: net.lookup}
	s.setLAN(true)
	defer s.stopAdvertising()
	if !slices.Equal(net.asked, []string{first}) || s.lanHost() != first {
		t.Errorf("asked about %v and shown at %q; want %s alone, shown", net.asked, s.lanHost(), first)
	}
}

// TestNoAddressesStrandsNothing: a machine with no LAN address at all (asleep,
// booting before its Wi-Fi joins, between networks) cannot say which of its
// addresses are gone, so no device's host counts as gone then; were it to,
// devices.json's pruning would remove every device last used 30 days ago.
func TestNoAddressesStrandsNothing(t *testing.T) {
	var addrs []lanAddress
	useLANAddresses(t, &addrs)
	if hostGone("192.168.1.11") {
		t.Error("with no addresses, 192.168.1.11 counts as gone")
	}
	addrs = []lanAddress{{iface: "en0", ip: "192.168.1.4"}}
	if !hostGone("192.168.1.11") || hostGone("192.168.1.4") {
		t.Error("with 192.168.1.4, want 192.168.1.11 gone and 192.168.1.4 not")
	}
}

// TestLANAnnouncementFollowsTheAddresses: the responder answers for the name
// from the addresses it read as it started, so when this machine's addresses
// move, the server starts its announcement again, and checks the name again;
// while they stay, it does nothing.
func TestLANAnnouncementFollowsTheAddresses(t *testing.T) {
	addrs := []lanAddress{{iface: "en0", ip: "192.168.1.4"}}
	useLANAddresses(t, &addrs)
	host := lanfind.HostName(lanfind.MachineName(), 1)
	ads := &fakeAdverts{}
	s := &Server{reg: newRegistry(), addr: "127.0.0.1:3941", advertise: ads.advertise, lookupName: (&nameAnswers{answers: map[string][]string{host: {"192.168.1.4"}}}).lookup}
	s.setLAN(true)
	defer s.stopAdvertising()
	st := s.advert.Load()
	if s.refreshIfMoved(st) || len(ads.started) != 1 {
		t.Fatalf("with the addresses unmoved: started %d announcements; want the one", len(ads.started))
	}

	addrs = []lanAddress{{iface: "en0", ip: "192.168.1.9"}}
	s.lookupName = (&nameAnswers{answers: map[string][]string{host: {"192.168.1.9"}}}).lookup
	if !s.refreshIfMoved(st) {
		t.Fatal("the addresses moved, and the announcement was not started again")
	}
	if len(ads.started) != 2 || ads.stopped.Load() != 1 {
		t.Errorf("after the move: started %d, stopped %d; want the old one stopped and a second started", len(ads.started), ads.stopped.Load())
	}
	cur := s.advert.Load()
	if cur == st || !sameAddresses(cur.addrs, addrs) || s.lanHost() != host {
		t.Errorf("the announcement after the move answers from %v and is shown at %q; want %v and %s", cur.addrs, s.lanHost(), addrs, host)
	}
	if s.refreshIfMoved(st) {
		t.Error("an announcement no longer the server's started another")
	}
}

// TestVersionAnswersOnlyItsOwnAddressesAcrossOrigins: a page this server
// served at one of its LAN addresses asks GET /api/version at its .local name,
// to learn whether its device reaches the name. That is the one cross-origin
// request the server answers, and only from an origin that is itself: one of
// its own addresses or names, on its own port. Any other origin, port, path
// or method is refused as before.
func TestVersionAnswersOnlyItsOwnAddressesAcrossOrigins(t *testing.T) {
	addrs := []lanAddress{{iface: "en0", ip: "192.168.1.4"}, {iface: "en0", ip: "fd00::4"}}
	useLANAddresses(t, &addrs)
	s, h, _ := pairingServer(t)
	_, port, _ := net.SplitHostPort(s.addr)
	name := lanfind.HostName(lanfind.MachineName(), 1)
	ask := func(method, path, origin string) (int, string) {
		rec := gateCall(h, "192.168.1.20:5000", net.JoinHostPort(name, port), method, path, "", http.Header{"Origin": {origin}})
		return rec.Code, rec.Header().Get("Access-Control-Allow-Origin")
	}
	for _, origin := range []string{"http://192.168.1.4:" + port, "http://[fd00::4]:" + port} {
		if code, allow := ask("GET", "/api/version", origin); code != http.StatusOK || allow != origin {
			t.Errorf("GET /api/version from its own address %s: %d, allowing %q; want 200 allowing it", origin, code, allow)
		}
	}
	for _, c := range []struct{ method, path, origin string }{
		{"GET", "/api/version", "http://192.168.1.4:1"},
		{"GET", "/api/version", "http://192.168.1.99:" + port},
		{"GET", "/api/version", "http://evil.example:" + port},
		{"GET", "/api/server/status", "http://192.168.1.4:" + port},
		{"POST", "/api/pair", "http://192.168.1.4:" + port},
	} {
		if code, allow := ask(c.method, c.path, c.origin); code != http.StatusForbidden || allow != "" {
			t.Errorf("%s %s from %s: %d, allowing %q; want 403", c.method, c.path, c.origin, code, allow)
		}
	}
}
