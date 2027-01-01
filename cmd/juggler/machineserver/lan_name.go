//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"juggler/internal/atomicio"
	"juggler/internal/ingress"
	"juggler/internal/jlog"
	"juggler/internal/lanfind"
)

// The name address: while LAN access is on, the server answers for a .local
// name of its own (lanfind.HostName), and once it has checked that the name
// leads to it, shows that name first, so a device that pairs there keeps its
// pairing when this machine's addresses change.
//
//   - Claiming. The server claims juggler-<name>.local, or the numbered name it
//     claimed last (lan-name.json). Once its responder answers, it asks the
//     network who answers for the name (lookupName). Another machine answering
//     too means the name is taken, and the server claims the next number and
//     starts again; only its own addresses answering means the name works, and
//     it is shown (advertState.verified). No answer at all (multicast blocked,
//     macOS refusing the local network) leaves the addresses leading.
//   - Keeping it current. The responder reads the interfaces' addresses once,
//     as it starts, and answers from them. So while LAN access is on, the
//     server looks at its addresses every lanAddressPoll and, when they have
//     moved, starts its announcement again: a new responder, a new
//     announcement, a new check.

// lanNameChecks is the most numbered names a server tries before it gives up
// and leaves its addresses leading.
const lanNameChecks = 9

// lanNameWait is how long a check of the name waits for answers.
const lanNameWait = time.Second

// lanAddressPoll is how often the server looks for its addresses moving while
// LAN access is on. A wake from sleep that brings a new address is caught
// within it too.
const lanAddressPoll = 10 * time.Second

// lookupLANName is how Serve's server asks the network who answers for its
// name (Server.lookupName).
func lookupLANName(host string) ([]netip.Addr, error) { return lanfind.Lookup(host, lanNameWait) }

// listLANAddresses is how the server reads its LAN addresses (lanAddresses).
// A seam: tests move them.
var listLANAddresses = interfaceLANAddresses

// checkInBackground runs a check of the name off the path that started the
// announcement. A seam: tests run it in place.
var checkInBackground = func(check func()) { go check() }

// lanNameClaim is lan-name.json: the numbered name last claimed for the
// machine called Name (lanfind.HostName's n). A machine renamed starts at 1.
type lanNameClaim struct {
	Name string `json:"name"`
	N    int    `json:"n"`
}

// holdLANClaim takes the lock on the claimed name, and returns its release.
func (s *Server) holdLANClaim() func() {
	s.lanClaimLockOnce.Do(func() { s.lanClaimLock = make(chan struct{}, 1) })
	s.lanClaimLock <- struct{}{}
	return func() { <-s.lanClaimLock }
}

// claimedHost is the .local name this server claims for the machine called
// name, and which claim it is: the one last claimed for that name, else the
// first.
func (s *Server) claimedHost(name string) (string, int) {
	defer s.holdLANClaim()()
	if s.lanClaim == nil {
		s.lanClaim = &lanNameClaim{}
		if s.lanNamePath != "" {
			if data, err := atomicio.RobustReadFile(s.lanNamePath); err == nil {
				_ = json.Unmarshal(data, s.lanClaim)
			} else if !errors.Is(err, fs.ErrNotExist) {
				jlog.Error("[machineserver] reading the claimed LAN name: %v", err)
			}
		}
	}
	n := 1
	if s.lanClaim.Name == name && s.lanClaim.N > 1 {
		n = s.lanClaim.N
	}
	return lanfind.HostName(name, n), n
}

// claim saves claim n as the one for the machine called name. A failure to
// write is logged: it costs only the number at the next start.
func (s *Server) claim(name string, n int) {
	defer s.holdLANClaim()()
	s.lanClaim = &lanNameClaim{Name: name, N: n}
	if s.lanNamePath == "" {
		return
	}
	data, err := json.Marshal(s.lanClaim)
	if err == nil {
		err = os.MkdirAll(filepath.Dir(s.lanNamePath), 0o700)
	}
	if err == nil {
		err = atomicio.WriteFile(s.lanNamePath, data, 0o600)
	}
	if err != nil {
		jlog.Error("[machineserver] saving the claimed LAN name: %v", err)
	}
}

// lanHost is the .local name the server is shown at: its announcement's, once
// checked, else "".
func (s *Server) lanHost() string {
	if st := s.advert.Load(); st != nil && st.verified.Load() {
		return st.host
	}
	return ""
}

// ownAddresses is this machine's LAN addresses, as addresses.
func ownAddresses(addrs []lanAddress) []netip.Addr {
	out := make([]netip.Addr, 0, len(addrs))
	for _, a := range addrs {
		if ip, err := netip.ParseAddr(a.ip); err == nil {
			out = append(out, ip.Unmap())
		}
	}
	return out
}

// hostGone is whether host (hostKey) is an address this machine no longer
// has: an IP literal, not loopback, that none of its interfaces holds. A name
// is never gone: the .local name follows the machine, and the server cannot
// tell a proxy's or a P2P link's name from an old tunnel's.
//
// A machine with no LAN address at all (asleep, between networks, booting
// before its Wi-Fi joins) cannot tell, so no host is gone then.
func hostGone(host string) bool {
	ip, err := netip.ParseAddr(host)
	if err != nil || ip.IsLoopback() {
		return false
	}
	own := ownAddresses(lanAddresses())
	return len(own) > 0 && !slices.Contains(own, ip.WithZone("").Unmap())
}

// nameHostFor is the host (with port) a page served to r may move its device
// to, and the machine id the name must answer with: the server's checked
// .local name (lanHost), for a LAN caller that reached it at an IP address
// at the root; "" for any other, which has nowhere better to go. The page
// moves only once it has fetched /api/version there itself and seen that id,
// so a device that cannot resolve the name stays where it is.
func (s *Server) nameHostFor(r *http.Request) (string, string) {
	name := s.lanHost()
	if name == "" || s.callerKind(r) != ingress.KindLAN || s.requestBase(r) != "" {
		return "", ""
	}
	if _, err := netip.ParseAddr(hostKey(r.Host)); err != nil {
		return "", ""
	}
	machine, _ := s.machineID(false)
	if machine == "" {
		return "", ""
	}
	_, port, err := net.SplitHostPort(r.Host)
	if _, bad := strconv.ParseUint(port, 10, 16); err != nil || bad != nil {
		_, port, _ = net.SplitHostPort(s.addr)
	}
	return net.JoinHostPort(name, port), machine
}

// isVersionRead is whether r is GET /api/version, the one route another of
// this server's own origins may read (ownOrigin).
func isVersionRead(r *http.Request) bool {
	return r.Method == http.MethodGet && r.URL.Path == "/api/version"
}

// ownOrigin is whether u is this server at another of its LAN hosts: plain
// http, on its own port, at one of this machine's LAN addresses or the .local
// name it claims.
func (s *Server) ownOrigin(u *url.URL) bool {
	_, port, err := net.SplitHostPort(s.addr)
	if err != nil || u.Scheme != "http" || u.Port() != port {
		return false
	}
	host := hostKey(u.Host)
	if st := s.advert.Load(); st != nil && strings.EqualFold(host, st.host) {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && slices.Contains(ownAddresses(lanAddresses()), ip.Unmap())
}

// checkName asks the network who answers for st's name and acts on it: taken
// by another machine, it claims the next number and starts the announcement
// again; answered by this one alone, it marks the name verified; unanswered,
// it leaves the addresses leading. A check of an announcement no longer the
// server's does nothing.
func (s *Server) checkName(st *advertState) {
	answers, err := s.lookupName(st.host)
	if s.advert.Load() != st {
		return
	}
	if err != nil {
		jlog.Info("   could not check the name %s: %v (other devices can still use the addresses above)", st.host, err)
		return
	}
	// A link-local answer is not another machine's claim: the responder
	// answers on every interface it is asked on, one with only a
	// self-assigned 169.254 address among them, which st.addrs leave out.
	own := ownAddresses(st.addrs)
	if slices.ContainsFunc(answers, func(a netip.Addr) bool { return !a.IsLinkLocalUnicast() && !slices.Contains(own, a) }) {
		if st.claim >= lanNameChecks {
			jlog.Info("   %s is taken on this network, and so are the next %d: other devices can use the addresses above", st.host, lanNameChecks-1)
			return
		}
		next := lanfind.HostName(st.name, st.claim+1)
		jlog.Info("   another computer on this network answers for %s; using %s", st.host, next)
		s.claim(st.name, st.claim+1)
		s.startAdvertising()
		return
	}
	if len(answers) == 0 {
		jlog.Info("   the name %s did not answer on this network: other devices can use the addresses above", st.host)
		return
	}
	if !st.verified.Swap(true) {
		jlog.Info("   %s leads to this computer", st.host)
	}
}

// watchAddresses starts the announcement again whenever this machine's LAN
// addresses move from those st started with, every lanAddressPoll, until st
// stops.
func (s *Server) watchAddresses(st *advertState) {
	t := time.NewTicker(lanAddressPoll)
	defer t.Stop()
	for {
		select {
		case <-st.done:
			return
		case <-t.C:
			s.refreshIfMoved(st)
		}
	}
}

// refreshIfMoved starts the announcement again if this machine's LAN
// addresses are no longer those st started with, and st is still the
// server's: the responder answers for its name from what it read as it
// started, so after a move it would go on naming an address this machine no
// longer has. It reports whether it did.
func (s *Server) refreshIfMoved(st *advertState) bool {
	now := listLANAddresses()
	if sameAddresses(now, st.addrs) || s.advert.Load() != st || !s.lan.Load() {
		return false
	}
	jlog.Info("📡 this computer's addresses changed; announcing it again")
	for _, a := range now {
		jlog.Info("   %s (%s)", a.ip, a.iface)
	}
	s.startAdvertising()
	return true
}

// sameAddresses is whether a and b name the same addresses, in any order.
func sameAddresses(a, b []lanAddress) bool {
	key := func(l []lanAddress) []string {
		out := make([]string, len(l))
		for i, x := range l {
			out[i] = x.iface + " " + x.ip
		}
		slices.Sort(out)
		return out
	}
	return slices.Equal(key(a), key(b))
}
