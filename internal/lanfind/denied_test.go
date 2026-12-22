//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package lanfind

import (
	"syscall"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

// TestLocalNetworkDeniedAsksTheNetworkForServers: whether macOS refuses this
// process the local network is read from a query for Juggler servers sent on
// every interface — denied only on macOS, and only when every send was refused
// with "no route to host". A refusal of a connection to one computer cannot
// tell that from the computer being off; a multicast send does not depend on
// any other computer.
func TestLocalNetworkDeniedAsksTheNetworkForServers(t *testing.T) {
	refused, down := writeFailed(syscall.EHOSTUNREACH), writeFailed(syscall.ENETDOWN)
	prevOS := goos
	t.Cleanup(func() { goos = prevOS })
	for _, c := range []struct {
		name   string
		goos   string
		errs   []error
		denied bool
	}{
		{"every send refused on macOS", "darwin", []error{refused, refused}, true},
		{"one interface takes it", "darwin", []error{refused, nil}, false},
		{"another failure is not a refusal", "darwin", []error{down}, false},
		{"no route elsewhere is the network's", "linux", []error{refused}, false},
	} {
		goos = c.goos
		sends := useSends(t, addrs("192.168.1.4"), c.errs...)
		if got := LocalNetworkDenied(); got != c.denied {
			t.Errorf("%s: LocalNetworkDenied = %v, want %v", c.name, got, c.denied)
		}
		if c.goos != "darwin" {
			if len(sends.packets) != 0 {
				t.Errorf("%s: sent %d packets; only macOS has anything to ask", c.name, len(sends.packets))
			}
			continue
		}
		if len(sends.packets) != 1 {
			t.Fatalf("%s: sent %d packets, want 1", c.name, len(sends.packets))
		}
		var msg dnsmessage.Message
		if err := msg.Unpack(sends.packets[0]); err != nil {
			t.Fatal(err)
		}
		if msg.Response || len(msg.Questions) != 1 || msg.Questions[0].Name.String() != ServiceType+".local." || msg.Questions[0].Type != dnsmessage.TypePTR {
			t.Errorf("%s: sent %+v, want a query for %s.local. PTR", c.name, msg, ServiceType)
		}
	}
}
