//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package lanfind

import (
	"errors"
	"net"
	"net/netip"
	"slices"
	"strings"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/ipv4"
)

// Lookup asks the network which addresses answer for host (a .local name),
// and returns every IPv4 address any responder gave for it within wait, from
// whichever machines answered: one answer naming another machine's address
// is a name already taken (RFC 6762 §8.1), and one naming this machine's is
// the name working. It asks as a one-shot querier (RFC 6762 §5.1), from a
// port of its own, so every responder answers it directly and none of the
// answers is shared with the system's responder. A nil error with no
// addresses is a name no one answered for: free, or a network that carries
// no multicast.
func Lookup(host string, wait time.Duration) ([]netip.Addr, error) {
	name, err := dnsmessage.NewName(strings.TrimSuffix(host, ".") + ".")
	if err != nil {
		return nil, err
	}
	query, err := (&dnsmessage.Message{
		Questions: []dnsmessage.Question{{Name: name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}},
	}).Pack()
	if err != nil {
		return nil, err
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close() }()
	p := ipv4.NewPacketConn(conn)
	_ = p.SetMulticastTTL(255)
	group := &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: 5353}
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	var sent bool
	var sendErr error
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 || ifc.Flags&net.FlagMulticast == 0 ||
			!slices.ContainsFunc(addrsOf(ifc), netip.Addr.Is4) {
			continue
		}
		if err := send4(p, &ifc, query, group); err != nil {
			sendErr = cmpErr(sendErr, err)
			continue
		}
		sent = true
	}
	if !sent {
		return nil, cmpErr(sendErr, errNoInterface)
	}
	_ = conn.SetReadDeadline(time.Now().Add(wait))
	var out []netip.Addr
	buf := make([]byte, 9000)
	for {
		n, _, err := conn.ReadFromUDP(buf)
		if err != nil {
			var timeout net.Error
			if errors.As(err, &timeout) && timeout.Timeout() {
				return out, nil
			}
			return out, err
		}
		for _, addr := range answersFor(buf[:n], name) {
			if !slices.Contains(out, addr) {
				out = append(out, addr)
			}
		}
	}
}

// answersFor is every A record for name in the DNS message pkt, answers and
// additionals both; nothing for a packet that is not a response.
func answersFor(pkt []byte, name dnsmessage.Name) []netip.Addr {
	var msg dnsmessage.Message
	if err := msg.Unpack(pkt); err != nil || !msg.Response {
		return nil
	}
	var out []netip.Addr
	for _, rr := range slices.Concat(msg.Answers, msg.Additionals) {
		a, ok := rr.Body.(*dnsmessage.AResource)
		if ok && strings.EqualFold(rr.Header.Name.String(), name.String()) {
			out = append(out, netip.AddrFrom4(a.A))
		}
	}
	return out
}

// cmpErr is the first of a and b that is not nil.
func cmpErr(a, b error) error {
	if a != nil {
		return a
	}
	return b
}
