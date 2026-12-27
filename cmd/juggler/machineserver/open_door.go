//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/ingress"
	"juggler/internal/jlog"
)

// The open door: LAN access's third state, "Anyone on this network", which
// lets a LAN caller in as the owner without pairing — only one on this
// machine's own network (openDoorAdmits), and only while the door is open. It
// is opened from this machine alone (PUT /api/server/lan {"open": true}),
// never saved, so every start of the server begins with it shut, and shut
// again whenever LAN access is switched off. A caller let in through it can do
// what a paired device can, except pair another device or answer a request
// to connect through the pairing routes (mayPair). It acts as the owner, so
// it could still run a command that leaves itself a way back (juggler server
// devices add); the door bars only the direct way. Shutting it ends every
// connection it let in.

// networkCredentialPrefix begins the credential a caller let in through the
// open door is held under: network:<address>.
const networkCredentialPrefix = "network:"

// lanSubnet is one of this machine's interfaces' subnets, which a caller on
// it is on-link in.
type lanSubnet struct {
	iface  string
	prefix netip.Prefix
}

// listLANSubnets reads the subnets the open door lets callers in from. A seam
// for tests.
var listLANSubnets = interfaceLANSubnets

// tailnetPrefixes are Tailscale's address ranges: an interface holding one is
// the tailnet, never this network.
var tailnetPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
}

// inTailnet is whether ip is in Tailscale's ranges.
func inTailnet(ip netip.Addr) bool {
	return slices.ContainsFunc(tailnetPrefixes, func(p netip.Prefix) bool { return p.Contains(ip) })
}

// interfaceLANSubnets is the subnets of this machine's interfaces that are
// up, neither loopback nor point-to-point (a VPN's tunnel), and not the
// tailnet's.
func interfaceLANSubnets() []lanSubnet {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []lanSubnet
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		var subnets []lanSubnet
		tailnet := false
		for _, a := range addrs {
			ipnet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip, ok := netip.AddrFromSlice(ipnet.IP)
			if !ok {
				continue
			}
			ip = ip.Unmap()
			if inTailnet(ip) {
				tailnet = true
				break
			}
			bits, _ := ipnet.Mask.Size()
			if ip.Is4() && bits > 32 {
				bits -= 96
			}
			subnets = append(subnets, lanSubnet{iface: iface.Name, prefix: netip.PrefixFrom(ip, bits).Masked()})
		}
		if !tailnet {
			out = append(out, subnets...)
		}
	}
	return out
}

// openDoorAdmits is whether the open door lets a LAN caller at ip in: an
// address in a private range (RFC 1918, ULA, IPv4 link-local), outside
// Tailscale's, and on-link in one of subnets. A public address never is, so
// a machine sitting on the internet does not take the internet for its LAN.
func openDoorAdmits(ip netip.Addr, subnets []lanSubnet) bool {
	ip = ip.WithZone("").Unmap()
	if !ip.IsValid() || inTailnet(ip) || !privateLAN(ip) {
		return false
	}
	return slices.ContainsFunc(subnets, func(s lanSubnet) bool { return s.prefix.Contains(ip) })
}

// privateLAN is whether ip is in a range a home network's devices are in:
// RFC 1918, ULA, or IPv4 link-local.
func privateLAN(ip netip.Addr) bool {
	return ip.IsPrivate() || (ip.Is4() && ip.IsLinkLocalUnicast())
}

// openCaller is an address let in through the open door, and when.
type openCaller struct {
	first, last time.Time
}

// openDoorState is the door: whether it is open, the addresses it has let in
// since it opened, and those the owner has put out again. In memory only.
type openDoorState struct {
	// lock is held, by a send, around every read and change of what follows.
	lock    chan struct{}
	open    bool
	callers map[string]openCaller
	shut    map[string]bool
}

// door is the server's open door, made on first use.
func (s *Server) door() *openDoorState {
	s.doorOnce.Do(func() {
		s.openDoor = &openDoorState{lock: make(chan struct{}, 1)}
	})
	return s.openDoor
}

func (d *openDoorState) hold() func() {
	d.lock <- struct{}{}
	return func() { <-d.lock }
}

// doorOpen is whether the door is open.
func (s *Server) doorOpen() bool {
	d := s.door()
	defer d.hold()()
	return d.open
}

// setDoor opens or shuts the door. Shutting it ends the connections of every
// caller it let in. Opening it turns LAN access on, if it is off.
func (s *Server) setDoor(open bool) {
	d := s.door()
	release := d.hold()
	was := d.open
	var gone []string
	if open && !was {
		d.open, d.callers, d.shut = true, map[string]openCaller{}, map[string]bool{}
	}
	if !open && was {
		for addr := range d.callers {
			gone = append(gone, addr)
		}
		d.open, d.callers, d.shut = false, nil, nil
	}
	release()
	if open && !was {
		s.setLAN(true)
		jlog.Info("🚪 LAN access open to anyone on this network: devices on %s use Juggler as you without pairing, until LAN access is switched off or the server stops", strings.Join(s.doorNetworks(), ", "))
	}
	if !open && was {
		for _, addr := range gone {
			s.revoke(networkCredentialPrefix + addr)
		}
		jlog.Info("🚪 LAN access closed to devices that are not paired (%d let in while it was open)", len(gone))
	}
}

// doorNetworks is the subnets the door lets callers in from, as shown.
func (s *Server) doorNetworks() []string {
	var out []string
	for _, sn := range listLANSubnets() {
		if privateLAN(sn.prefix.Addr()) {
			out = append(out, sn.prefix.String()+" ("+sn.iface+")")
		}
	}
	return out
}

// putOut ends the connections of a caller the door let in, and keeps it out
// until the door next opens. It reports whether it was in.
func (s *Server) putOut(addr string) bool {
	d := s.door()
	release := d.hold()
	_, in := d.callers[addr]
	if d.open {
		delete(d.callers, addr)
		d.shut[addr] = true
	}
	release()
	if in {
		s.revoke(networkCredentialPrefix + addr)
		jlog.Info("🚪 put %s out of the open door", addr)
	}
	return in
}

// doorStillHolds is whether credential, when it is the open door's, is one the
// door still lets in: open, and its address let in and not put out. Any other
// credential it holds. serveHeld asks once it holds a request, as shutting the
// door revokes only what is held by then.
func (s *Server) doorStillHolds(credential string) bool {
	addr, ok := strings.CutPrefix(credential, networkCredentialPrefix)
	if !ok {
		return true
	}
	d := s.door()
	defer d.hold()()
	_, in := d.callers[addr]
	return d.open && in && !d.shut[addr]
}

// forwarded is whether r says it was forwarded for another caller, as a
// reverse proxy's request does: the caller it names is not the one on this
// network.
func forwarded(r *http.Request) bool {
	for _, h := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-IP"} {
		if r.Header.Get(h) != "" {
			return true
		}
	}
	return false
}

// openCallerView is a caller let in through the door, as the LAN state shows
// it.
type openCallerView struct {
	Address   string    `json:"address"`
	FirstSeen time.Time `json:"firstSeen"`
	LastSeen  time.Time `json:"lastSeen"`
}

// openCallers is the callers the door has let in, the latest first.
func (s *Server) openCallers() []openCallerView {
	d := s.door()
	defer d.hold()()
	out := []openCallerView{}
	for addr, c := range d.callers {
		out = append(out, openCallerView{Address: addr, FirstSeen: c.first, LastSeen: c.last})
	}
	slices.SortFunc(out, func(a, b openCallerView) int { return b.LastSeen.Compare(a.LastSeen) })
	return out
}

// openLANChecker lets in, as the owner, a LAN caller the open door admits,
// under the credential network:<address>. It passes every other caller: one
// through a proxy or a tunnel, one off this network, and any while the door
// is shut. A proxy on another machine of this network reaches the server as
// a LAN caller, so one naming the user's own public host (hostAllowed) or
// saying it forwards for someone (forwarded) is passed too. A router that
// forwards a port from the internet without saying so cannot be told apart.
type openLANChecker struct{ s *Server }

func (c openLANChecker) Check(r *http.Request) (remoteauth.Caller, bool, error) {
	s := c.s
	if s.devices == nil || s.callerKind(r) != ingress.KindLAN || s.hostAllowed(r.Host) || forwarded(r) {
		return remoteauth.Caller{}, false, nil
	}
	ip, err := netip.ParseAddr(addrHost(r.RemoteAddr))
	if err != nil {
		return remoteauth.Caller{}, false, nil
	}
	ip = ip.WithZone("").Unmap()
	addr := ip.String()
	d := s.door()
	release := d.hold()
	if !d.open || d.shut[addr] {
		release()
		return remoteauth.Caller{}, false, nil
	}
	release()
	if !openDoorAdmits(ip, listLANSubnets()) {
		return remoteauth.Caller{}, false, nil
	}
	owner, err := s.devices.ownerID()
	if err != nil {
		return remoteauth.Caller{}, false, err
	}
	now := s.clock()
	release = d.hold()
	if !d.open || d.shut[addr] {
		release()
		return remoteauth.Caller{}, false, nil
	}
	seen, known := d.callers[addr]
	if !known {
		seen.first = now
	}
	seen.last = now
	d.callers[addr] = seen
	release()
	if !known {
		jlog.Info("🚪 let %s in through the open door, without pairing", addr)
	}
	return remoteauth.Caller{
		Principal:  remoteauth.Principal{ID: owner, Kind: remoteauth.Owner},
		Credential: remoteauth.Credential{ID: networkCredentialPrefix + addr, Kind: remoteauth.Network, Name: addr},
	}, true, nil
}

// mayPair is whether caller may pair another device or answer a request to
// connect: the owner, through any credential but the open door's.
func mayPair(caller remoteauth.Caller) bool {
	return caller.Principal.Kind == remoteauth.Owner && caller.Credential.Kind != remoteauth.Network
}

// handlePutOut puts a caller the open door let in out again: its
// connections end, and it is kept out until the door next opens. DELETE
// /api/server/lan/open/{address}; this machine only (localOnly).
func (s *Server) handlePutOut(w http.ResponseWriter, r *http.Request) {
	addr := mux.Vars(r)["address"]
	if !s.putOut(addr) {
		writeMessageError(w, http.StatusNotFound, msg.New("No device at {address} was let in without pairing.", "address", addr))
		return
	}
	writeJSON(w, http.StatusOK, s.lanState(s.askedSession(r)))
}
