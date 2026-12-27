//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"context"
	"errors"
	"net/netip"
	"reflect"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"juggler/internal/lanfind"
	"juggler/internal/tailscalecli"
)

// capturedStatus is `tailscale status --json` as a running machine prints it
// (trimmed to the fields Juggler reads, and a few it does not), signed in as
// me@example.com, with: its owner's Mac, online; a tagged build box; a
// coworker's PC on the same tailnet; a Mac alice@example.com shares in from
// her own tailnet (its name under her tailnet's suffix, and she its sharer);
// its owner's phone; an offline laptop; and a node of someone its owner
// shared a machine with.
const capturedStatus = `{
  "Version": "1.78.1-t1234",
  "BackendState": "Running",
  "TailscaleIPs": ["100.64.0.1", "fd7a:115c:a1e0::1"],
  "MagicDNSSuffix": "tail1234.ts.net",
  "CurrentTailnet": {"Name": "me@example.com", "MagicDNSSuffix": "tail1234.ts.net", "MagicDNSEnabled": true},
  "Self": {
    "ID": "n1", "HostName": "this-mac", "DNSName": "this-mac.tail1234.ts.net.",
    "OS": "macOS", "UserID": 1, "TailscaleIPs": ["100.64.0.1", "fd7a:115c:a1e0::1"],
    "Online": true
  },
  "Peer": {
    "nodekey:aa": {
      "ID": "n2", "HostName": "studio", "DNSName": "studio.tail1234.ts.net.",
      "OS": "macOS", "UserID": 1, "TailscaleIPs": ["100.64.0.2", "fd7a:115c:a1e0::2"],
      "Online": true, "Active": true, "Relay": "lhr"
    },
    "nodekey:bb": {
      "ID": "n3", "HostName": "build-box", "DNSName": "build-box.tail1234.ts.net.",
      "OS": "linux", "UserID": 9001, "Tags": ["tag:ci"],
      "TailscaleIPs": ["fd7a:115c:a1e0::3", "100.64.0.3"], "Online": true
    },
    "nodekey:cc": {
      "ID": "n4", "HostName": "alices-mac", "DNSName": "alices-mac.alice-net.ts.net.",
      "OS": "macOS", "UserID": 2, "AltSharerUserID": 2, "TailscaleIPs": ["100.100.7.4"], "Online": true
    },
    "nodekey:c2": {
      "ID": "n8", "HostName": "carols-pc", "DNSName": "carols-pc.tail1234.ts.net.",
      "OS": "windows", "UserID": 4, "TailscaleIPs": ["100.64.0.8"], "Online": true
    },
    "nodekey:dd": {
      "ID": "n5", "HostName": "my-phone", "DNSName": "my-phone.tail1234.ts.net.",
      "OS": "iOS", "UserID": 1, "TailscaleIPs": ["100.64.0.5"], "Online": true
    },
    "nodekey:ee": {
      "ID": "n6", "HostName": "old-laptop", "DNSName": "old-laptop.tail1234.ts.net.",
      "OS": "windows", "UserID": 1, "TailscaleIPs": ["100.64.0.6"], "Online": false
    },
    "nodekey:ff": {
      "ID": "n7", "HostName": "bobs-pc", "DNSName": "bobs-pc.bob-net.ts.net.",
      "OS": "windows", "UserID": 3, "TailscaleIPs": ["100.90.0.7"], "Online": true,
      "ShareeNode": true
    }
  },
  "User": {
    "1": {"ID": 1, "LoginName": "me@example.com", "DisplayName": "Me"},
    "2": {"ID": 2, "LoginName": "alice@example.com", "DisplayName": "Alice"},
    "3": {"ID": 3, "LoginName": "bob@example.com", "DisplayName": "Bob"},
    "4": {"ID": 4, "LoginName": "carol@example.com", "DisplayName": "Carol"},
    "9001": {"ID": 9001, "LoginName": "tagged-devices", "DisplayName": "tagged devices"}
  }
}`

func parsedStatus(t *testing.T) *tailscalecli.Status {
	t.Helper()
	st, err := tailscalecli.ParseStatus([]byte(capturedStatus))
	if err != nil {
		t.Fatal(err)
	}
	return st
}

// TestTailnetPeersFromStatus: the peers the finder asks are read from
// `tailscale status --json`: every online one that can run a server — its
// owner's, tagged ones, other people's on the same tailnet, and ones shared in
// from another tailnet, under the sharer's login — by its MagicDNS name and
// IPv4 tailnet address, the tailnet's own by name, then the shared ones.
// Offline machines, phones, and machines there only to reach what this one's
// owner shared are not asked.
func TestTailnetPeersFromStatus(t *testing.T) {
	got := tailnetPeers(parsedStatus(t))
	want := []tailnetPeer{
		{name: "build-box", dnsName: "build-box.tail1234.ts.net", ip: "100.64.0.3", tagged: true},
		{name: "carols-pc", dnsName: "carols-pc.tail1234.ts.net", ip: "100.64.0.8"},
		{name: "studio", dnsName: "studio.tail1234.ts.net", ip: "100.64.0.2", own: true},
		{name: "alices-mac", dnsName: "alices-mac.alice-net.ts.net", ip: "100.100.7.4", sharer: "alice@example.com"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("tailnet peers = %+v,\nwant %+v", got, want)
	}
}

// TestTailnetPeersAreBounded: at most maxTailnetPeers peers are asked.
func TestTailnetPeersAreBounded(t *testing.T) {
	st := parsedStatus(t)
	st.Peer = map[string]*tailscalecli.Node{}
	for i := range maxTailnetPeers + 10 {
		ip := netip.AddrFrom4([4]byte{100, 64, byte(i / 256), byte(i % 256)})
		st.Peer[ip.String()] = &tailscalecli.Node{HostName: ip.String(), DNSName: ip.String() + ".ts.net.", TailscaleIPs: []string{ip.String()}, Online: true, UserID: 1, OS: "linux"}
	}
	if n := len(tailnetPeers(st)); n != maxTailnetPeers {
		t.Errorf("%d peers asked of %d, want %d", n, len(st.Peer), maxTailnetPeers)
	}
}

// fixedStatus is a tailnet read that always says st.
func fixedStatus(st *tailscalecli.Status) func(context.Context) (*tailscalecli.Status, error) {
	return func(context.Context) (*tailscalecli.Status, error) { return st, nil }
}

// TestDiscoverPrefersServeThenTailnetThenLAN: one server found on the LAN and
// on the tailnet — one machine id, whatever its addresses — is one row, at
// its tailscale serve address while that answers, which connects its owner
// without pairing; else at its tailnet address; else at its LAN address. Its
// row names every address it answered at, so a window on any is matched.
func TestDiscoverPrefersServeThenTailnetThenLAN(t *testing.T) {
	const (
		id    = "0123456789abcdef0123456789abcdef"
		serve = "https://studio.tail1234.ts.net"
		tail  = "http://100.64.0.2:3939"
		lan   = "http://192.168.1.9:3939"
	)
	st := parsedStatus(t)
	for k, p := range st.Peer {
		if p.HostName != "studio" {
			delete(st.Peer, k)
		}
	}
	// down is the addresses that do not answer, swapped whole.
	var down atomic.Pointer[map[string]bool]
	down.Store(&map[string]bool{})
	f := &lanFinder{
		browse: func() (serverSource, error) {
			return &fakeSource{found: []lanfind.Found{{Name: "Studio", Addrs: addrs("192.168.1.9"), Port: 3939, MachineID: id[:16]}}}, nil
		},
		probe: func(_ context.Context, u string) (serverAnswer, bool) {
			return serverAnswer{Version: "v1", MachineID: id, Name: "Studio"}, !(*down.Load())[u]
		},
		tailnet:    fixedStatus(st),
		localAddrs: func() map[netip.Addr]bool { return nil },
	}
	ask := func() foundServer {
		t.Helper()
		got, _, err := f.servers(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 {
			t.Fatalf("listed %+v, want one row for the one machine", got)
		}
		return got[0]
	}

	got := ask()
	if got.URL != serve || !got.Tailnet || !got.NoPairing || got.MachineID != id {
		t.Errorf("with every address answering, listed %+v; want it at %s, on the tailnet, without pairing", got, serve)
	}
	for _, u := range []string{serve, tail, lan} {
		if !slices.Contains(got.URLs, u) {
			t.Errorf("row's addresses %q lack %s", got.URLs, u)
		}
	}

	down.Store(&map[string]bool{serve: true})
	if got := ask(); got.URL != tail || !got.Tailnet || got.NoPairing {
		t.Errorf("with serve gone, listed %+v; want it at %s, on the tailnet, pairing", got, tail)
	}

	down.Store(&map[string]bool{serve: true, tail: true})
	for range missesForgiven + 1 {
		got = ask()
	}
	if got.URL != lan || got.Tailnet {
		t.Errorf("with only the LAN answering, listed %+v; want it at %s, on the LAN", got, lan)
	}
}

// TestDiscoverReadsTheTailnetOnlyWhileAsked: nothing reads the tailnet or asks
// its peers but a page's ask; an ask reads the peer list again only once
// tailnetReread has passed since the last read, a failed one included; and a
// tailnet that cannot be read lists nothing from it, and is no error.
func TestDiscoverReadsTheTailnetOnlyWhileAsked(t *testing.T) {
	var reads, probes atomic.Int32
	var broken atomic.Bool
	st := parsedStatus(t)
	var clock atomic.Int64
	clock.Store(time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC).UnixNano())
	f := &lanFinder{
		browse: func() (serverSource, error) { return &fakeSource{}, nil },
		probe: func(context.Context, string) (serverAnswer, bool) {
			probes.Add(1)
			return serverAnswer{Version: "v1"}, true
		},
		tailnet: func(context.Context) (*tailscalecli.Status, error) {
			reads.Add(1)
			if broken.Load() {
				return nil, errors.New("tailscale is Stopped")
			}
			return st, nil
		},
		localAddrs: func() map[netip.Addr]bool { return nil },
		now:        func() time.Time { return time.Unix(0, clock.Load()) },
	}
	time.Sleep(50 * time.Millisecond)
	if reads.Load() != 0 || probes.Load() != 0 {
		t.Fatalf("before any ask: %d reads, %d probes; want none", reads.Load(), probes.Load())
	}
	ask := func() []foundServer {
		t.Helper()
		got, _, err := f.servers(context.Background())
		if err != nil {
			t.Fatalf("ask: %v", err)
		}
		return got
	}
	if got := ask(); reads.Load() != 1 || probes.Load() == 0 || len(got) == 0 {
		t.Fatalf("first ask: %d reads, %d probes, listed %+v; want one read, and its peers asked and listed", reads.Load(), probes.Load(), got)
	}
	after := probes.Load()
	time.Sleep(50 * time.Millisecond)
	if probes.Load() != after {
		t.Errorf("peers asked %d times after the ask had answered", probes.Load()-after)
	}

	clock.Add(int64(tailnetReread / 2))
	ask()
	if reads.Load() != 1 {
		t.Errorf("an ask within tailnetReread read the peer list again (%d reads)", reads.Load())
	}
	clock.Add(int64(tailnetReread))
	broken.Store(true)
	got := ask()
	if reads.Load() != 2 {
		t.Errorf("an ask after tailnetReread did not read the peer list again (%d reads)", reads.Load())
	}
	if slices.ContainsFunc(got, func(s foundServer) bool { return s.Tailnet }) {
		t.Errorf("with Tailscale stopped, listed %+v from the tailnet", got)
	}
	clock.Add(int64(tailnetReread / 2))
	ask()
	if reads.Load() != 2 {
		t.Errorf("a failed read was tried again within tailnetReread (%d reads)", reads.Load())
	}
}

// TestDiscoverListsASharedNodeUnderItsSharer: a machine someone shares into
// the tailnet is listed with the sharer's login, and pairs even through its
// serve address, whose server lets in only its own owner; a tagged machine,
// and a coworker's on the same tailnet, pair through serve too, under no
// sharer. Only the owner's own machine through serve
// connects without pairing.
func TestDiscoverListsASharedNodeUnderItsSharer(t *testing.T) {
	ids := map[string]string{
		"https://alices-mac.alice-net.ts.net": "alice-machine-id",
		"https://build-box.tail1234.ts.net":   "build-machine-id",
		"https://studio.tail1234.ts.net":      "studio-machine-id",
		"https://carols-pc.tail1234.ts.net":   "carol-machine-id",
	}
	f := &lanFinder{
		browse: func() (serverSource, error) { return &fakeSource{}, nil },
		probe: func(_ context.Context, u string) (serverAnswer, bool) {
			id, ok := ids[u]
			return serverAnswer{Version: "v1", MachineID: id}, ok
		},
		tailnet:    fixedStatus(parsedStatus(t)),
		localAddrs: func() map[netip.Addr]bool { return nil },
	}
	got, _, err := f.servers(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]foundServer{}
	for _, s := range got {
		byID[s.MachineID] = s
	}
	if s := byID["alice-machine-id"]; !s.Tailnet || s.Sharer != "alice@example.com" || s.NoPairing || s.Name != "alices-mac" {
		t.Errorf("alice's shared Mac listed as %+v; want it named alices-mac, on the tailnet, under alice@example.com, pairing", s)
	}
	if s := byID["build-machine-id"]; !s.Tailnet || s.Sharer != "" || s.NoPairing {
		t.Errorf("the tagged box listed as %+v; want it on the tailnet, under no sharer, pairing", s)
	}
	if s := byID["carol-machine-id"]; !s.Tailnet || s.Sharer != "" || s.NoPairing {
		t.Errorf("a coworker's PC on the same tailnet listed as %+v; want it on the tailnet, under no sharer, pairing", s)
	}
	if s := byID["studio-machine-id"]; !s.Tailnet || s.Sharer != "" || !s.NoPairing {
		t.Errorf("the owner's own Mac listed as %+v; want it on the tailnet without pairing", s)
	}
	if i := slices.IndexFunc(got, func(s foundServer) bool { return s.Sharer != "" }); i >= 0 && slices.ContainsFunc(got[i:], func(s foundServer) bool { return s.Sharer == "" }) {
		t.Errorf("listed %+v; want shared machines after the tailnet's own", got)
	}
}

// TestDiscoverFindsAPairedServerAtItsLastAddress: a server this app paired
// with is listed at the address it was last on while it answers there as that
// machine, under the name it answers with, whatever it was called at pairing
// and whether or not anything announces it; found elsewhere as the same
// machine, it is that one row. A server at that address answering as another
// machine is not listed for it.
func TestDiscoverFindsAPairedServerAtItsLastAddress(t *testing.T) {
	const (
		id   = "fedcba9876543210fedcba9876543210"
		last = "http://192.168.1.50:4000"
		now  = "http://192.168.1.51:4000"
	)
	var announced, impostor atomic.Bool
	f := &lanFinder{
		browse: func() (serverSource, error) {
			if announced.Load() {
				return &fakeSource{found: []lanfind.Found{{Name: "Renamed", Addrs: addrs("192.168.1.51"), Port: 4000, MachineID: id[:16]}}}, nil
			}
			return &fakeSource{}, nil
		},
		probe: func(_ context.Context, u string) (serverAnswer, bool) {
			switch {
			case u == last && impostor.Load():
				return serverAnswer{Version: "v1", MachineID: "someone-else", Name: "Impostor"}, true
			case u == last || u == now:
				return serverAnswer{Version: "v1", MachineID: id, Name: "Renamed"}, true
			}
			return serverAnswer{}, false
		},
		paired: func() map[string]pairedServer {
			return map[string]pairedServer{id: {Credential: "c", LastURL: last + "/", Name: "Old name"}}
		},
		localAddrs: func() map[netip.Addr]bool { return nil },
	}
	ask := func() []foundServer {
		t.Helper()
		got, _, err := f.servers(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	want := []foundServer{{Name: "Renamed", URL: last, URLs: []string{last}, Version: "v1", MachineID: id}}
	if got := ask(); !reflect.DeepEqual(got, want) {
		t.Errorf("unannounced, listed %+v, want %+v", got, want)
	}

	announced.Store(true)
	f.src.Store(nil)
	if got := ask(); len(got) != 1 || got[0].MachineID != id || !slices.Contains(got[0].URLs, last) || !slices.Contains(got[0].URLs, now) {
		t.Errorf("announced elsewhere too, listed %+v; want one row naming both its addresses", got)
	}

	announced.Store(false)
	impostor.Store(true)
	f.src.Store(nil)
	for _, s := range ask() {
		if s.URL == last {
			t.Errorf("another machine at the paired server's last address is listed for it: %+v", s)
		}
	}
}
