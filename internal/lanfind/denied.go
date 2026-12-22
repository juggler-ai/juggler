//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package lanfind

import (
	"errors"
	"net/netip"

	"golang.org/x/net/dns/dnsmessage"
)

// LocalNetworkDenied reports whether macOS's Local Network privacy refuses
// this process the local network right now: a query for Juggler servers, sent
// on every interface as Announce sends, refused on all of them with "no route
// to host" (outcome). A refused connection to one computer cannot tell that
// from the computer being off or gone; a multicast send depends on no other
// computer. Just after launch macOS refuses a process it has allowed for a few
// seconds too, so a caller that acts on it asks again. False on any other
// system, and when a send left or failed for another reason.
func LocalNetworkDenied() bool {
	if goos != "darwin" {
		return false
	}
	return errors.Is(outcome(sendAnnouncement(serviceQuery), goos), ErrLocalNetworkDenied)
}

// serviceQuery is an mDNS query (RFC 6762 §5) for every Juggler server's PTR
// record — what a browse asks, so anyone who hears it hears nothing new.
func serviceQuery([]netip.Addr) ([]byte, error) {
	name, err := dnsmessage.NewName(ServiceType + ".local.")
	if err != nil {
		return nil, err
	}
	msg := dnsmessage.Message{
		Questions: []dnsmessage.Question{{Name: name, Type: dnsmessage.TypePTR, Class: dnsmessage.ClassINET}},
	}
	return msg.Pack()
}
