//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package lanfind is how Juggler servers on one network find each other:
// DNS-SD over multicast DNS (RFC 6762/6763), service type _juggler._tcp. A
// machine server with LAN access on advertises itself (Advertise); the desktop
// app browses for the others (Browse) to offer them under "Connect to another
// computer".
//
// An announcement is unauthenticated — anyone on the network can send one —
// so what it carries is a hint of where to look, never a reason to trust. The
// mDNS layer reports an instance when it first resolves and when it changes,
// but never that it has gone (a server that stops sends no goodbye), so
// whether a found server still answers is the browser's caller's question,
// asked of the server itself.
package lanfind

import (
	"context"
	"maps"
	"net"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"unicode"
	"unicode/utf8"

	"github.com/pion/logging"
	"github.com/pion/mdns/v2"
	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/ipv4"
	"golang.org/x/net/ipv6"
)

// ServiceType is the DNS-SD service type every Juggler server advertises.
const ServiceType = "_juggler._tcp"

// txtVersion is the TXT key carrying the advertising server's version, and
// txtMachineID the one carrying the first machineIDPrefix characters of its
// machine id (public already, through GET /api/version), by which a client
// knows a server again whatever it is called and wherever it is.
const (
	txtVersion   = "v"
	txtMachineID = "id"
)

// machineIDPrefix is how much of a machine id an announcement carries.
const machineIDPrefix = 16

// maxInstanceName is the DNS label limit (RFC 6763 §4.1.1) on an instance
// name, in bytes.
const maxInstanceName = 63

// maxFound is how many instances a Browser records. Anyone on the network can
// announce, so a flood of instances must not grow the record, or the probes
// the app makes of each, without bound; a network with more Juggler servers on
// it than this is not one a list to pick from serves anyway.
const maxFound = 64

// Found is one server a Browser has seen.
type Found struct {
	// Name is its instance name: the advertising machine's name.
	Name string
	// Addrs are the addresses it resolved to, IPv4 first.
	Addrs []netip.Addr
	// Port is its HTTP port.
	Port int
	// Version is the version it announced, "" when it announced none.
	Version string
	// MachineID is the start of the machine id it announced (machineIDPrefix
	// characters), "" when it announced none. Anyone can announce any id, so
	// it says which server to ask, never which one answered: that is the
	// machine id the server itself reports.
	MachineID string
}

// transport is what this package asks of an mDNS responder: pion's *mdns.Conn,
// or a test's stand-in.
type transport interface {
	Register(svc mdns.ServiceInstance) error
	OnServiceDiscovered(handler func(mdns.ServiceEvent))
	Browse(ctx context.Context, serviceType string) error
	Close() error
}

// openTransport opens the responder; hostName is the name its SRV records
// point at, "" for a browser that answers nothing of its own, and logs is
// where its warnings go (responderLogs).
var openTransport = openMulticast

// openMulticast opens an mDNS responder on every interface. The sockets bind
// the multicast group addresses, which is what makes Go set SO_REUSEADDR (and
// SO_REUSEPORT where there is one), so they share port 5353 with the system's
// own responder (mDNSResponder, avahi). Either family alone is enough.
func openMulticast(hostName string, logs logging.LoggerFactory) (transport, error) {
	var v4 *ipv4.PacketConn
	var v6 *ipv6.PacketConn
	var firstErr error
	if addr, err := net.ResolveUDPAddr("udp4", mdns.DefaultAddressIPv4); err == nil {
		if l, err := net.ListenUDP("udp4", addr); err == nil {
			v4 = ipv4.NewPacketConn(l)
		} else {
			firstErr = err
		}
	}
	if addr, err := net.ResolveUDPAddr("udp6", mdns.DefaultAddressIPv6); err == nil {
		if l, err := net.ListenUDP("udp6", addr); err == nil {
			v6 = ipv6.NewPacketConn(l)
		} else if firstErr == nil {
			firstErr = err
		}
	}
	if v4 == nil && v6 == nil {
		return nil, firstErr
	}
	opts := []mdns.ServerOption{mdns.WithLoggerFactory(logs)}
	if hostName != "" {
		opts = append(opts, mdns.WithLocalNames(hostName))
		if types := answerTypes(interfaceAddrs()); types != nil {
			opts = append(opts, mdns.WithRecordTypes(types...))
		}
	}
	conn, err := mdns.NewServer(v4, v6, opts...)
	if err != nil {
		if v4 != nil {
			_ = v4.Close()
		}
		if v6 != nil {
			_ = v6.Close()
		}
		return nil, err
	}
	return conn, nil
}

// InstanceName is the name a server on the machine called hostname advertises
// as: the hostname's first label (a macOS "Mac.local" is "Mac"), without
// control characters, cut to the DNS-SD limit on a rune boundary. A hostname
// that leaves nothing is "Juggler".
func InstanceName(hostname string) string {
	name, _, _ := strings.Cut(hostname, ".")
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == utf8.RuneError {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)
	for len(name) > maxInstanceName {
		_, size := utf8.DecodeLastRuneInString(name)
		name = name[:len(name)-size]
	}
	if name == "" {
		return "Juggler"
	}
	return name
}

// MachineName is the name a Juggler server on this machine goes by: the
// machine's host name, cut to an instance name (InstanceName). LAN access
// announces it, and GET /api/version reports it, so a window on another
// computer's server can say which computer that is.
func MachineName() string {
	host, _ := os.Hostname()
	return InstanceName(host)
}

// answerTypes is what the responder answers questions of, for a machine with
// addrs: nil for every type, or every type but AAAA while it has an IPv4
// address. The responder answers an AAAA question with the first IPv6 address
// of the interface asked on, which is most often a link-local fe80:: one, and
// a browser given that for a name drops its zone and fails to connect (Chrome
// tries it before the A record). A machine with IPv4 is reached by that; one
// with none has nothing better to answer with.
func answerTypes(addrs []netip.Addr) []dnsmessage.Type {
	if !slices.ContainsFunc(addrs, netip.Addr.Is4) {
		return nil
	}
	return []dnsmessage.Type{dnsmessage.TypeA, dnsmessage.TypePTR, dnsmessage.TypeSRV, dnsmessage.TypeTXT}
}

// interfaceAddrs is every address of this machine's interfaces that are up,
// not loopback, and multicast: the ones the responder answers on.
func interfaceAddrs() []netip.Addr {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []netip.Addr
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 || ifc.Flags&net.FlagMulticast == 0 {
			continue
		}
		out = append(out, addrsOf(ifc)...)
	}
	return out
}

// addrsOf is ifc's unicast addresses, IPv4 unmapped.
func addrsOf(ifc net.Interface) []netip.Addr {
	ifAddrs, err := ifc.Addrs()
	if err != nil {
		return nil
	}
	var out []netip.Addr
	for _, a := range ifAddrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		if addr, ok := netip.AddrFromSlice(ipNet.IP); ok {
			out = append(out, addr.Unmap())
		}
	}
	return out
}

// HostName is the .local name a server called instance claims, n being which
// claim: 1 for juggler-<label>.local, 2 for juggler-<label>-2.local, and so on,
// a later one taken when another machine answers for an earlier (RFC 6762 §9).
// It is its own name, so this responder never contends with the system's for
// the machine's hostname.
func HostName(instance string, n int) string {
	suffix := ""
	if n > 1 {
		suffix = "-" + strconv.Itoa(n)
	}
	label := hostLabel(instance, maxInstanceName-len("juggler-")-len(suffix))
	return "juggler-" + label + suffix + ".local"
}

// hostLabel is instance as a DNS label of at most limit bytes: lower-case
// letters, digits and hyphens.
func hostLabel(instance string, limit int) string {
	label := strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			return r
		case r >= 'A' && r <= 'Z':
			return r + ('a' - 'A')
		default:
			return '-'
		}
	}, instance)
	label = strings.Trim(label, "-")
	if label == "" {
		label = "server"
	}
	if len(label) > limit {
		label = strings.TrimRight(label[:limit], "-")
	}
	return label
}

// Spec is what a server advertises: its instance Name, the .local Host it
// answers for (HostName), its HTTP Port, and its Version and MachineID, either
// "" to announce none.
type Spec struct {
	Name      string
	Host      string
	Port      int
	Version   string
	MachineID string
}

// Advertise answers for a Juggler server as spec says, on every interface
// until the advertisement is stopped: whoever asks the network for Juggler
// servers, or for its host name, is told of it. It sends nothing unasked;
// Announce does. The responder reads the interfaces' addresses as it starts,
// so a server whose addresses change advertises anew.
func Advertise(spec Spec) (*Advertisement, error) {
	host := spec.Host
	if host == "" {
		host = HostName(spec.Name, 1)
	}
	ad := &Advertisement{}
	conn, err := openTransport(host, responderLogs{&ad.sendFailed})
	if err != nil {
		return nil, err
	}
	var text []mdns.TXTEntry
	if spec.Version != "" {
		text = append(text, mdns.NewTXTString(txtVersion, spec.Version))
	}
	if id := spec.MachineID; id != "" {
		if len(id) > machineIDPrefix {
			id = id[:machineIDPrefix]
		}
		text = append(text, mdns.NewTXTString(txtMachineID, id))
	}
	ad.conn = conn
	ad.svc = mdns.ServiceInstance{
		Instance: spec.Name,
		Service:  ServiceType,
		Host:     host + ".",
		Port:     uint16(spec.Port), //nolint:gosec // a listening TCP port
		Text:     text,
	}
	if err := conn.Register(ad.svc); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return ad, nil
}

// Browser keeps the Juggler servers it has seen on the network, from Browse
// until Close.
type Browser struct {
	conn   transport
	cancel context.CancelFunc

	// found is every instance seen, by seen's key. The map is never written
	// once published: seen swaps in a changed copy, so a Snapshot reads one
	// whole state however the responder's readers interleave.
	found atomic.Pointer[map[string]Found]

	// sendFailed is a query sent that failed (responderLogs).
	sendFailed atomic.Bool
}

// Browse starts looking for Juggler servers.
func Browse() (*Browser, error) {
	b := &Browser{}
	b.found.Store(&map[string]Found{})
	conn, err := openTransport("", responderLogs{&b.sendFailed})
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	b.conn, b.cancel = conn, cancel
	conn.OnServiceDiscovered(b.seen)
	if err := conn.Browse(ctx, ServiceType); err != nil {
		cancel()
		_ = conn.Close()
		return nil, err
	}
	return b, nil
}

// seen records one resolved instance. An instance is keyed by its name and
// port; each address it resolves to is added to it, IPv4 first. Once maxFound
// are recorded, an instance not among them is ignored.
func (b *Browser) seen(evt mdns.ServiceEvent) {
	inst := evt.Instance
	if !strings.EqualFold(strings.TrimSuffix(inst.Service, "."), ServiceType) || inst.Port == 0 {
		return
	}
	var version, machineID string
	for _, e := range inst.Text {
		switch {
		case e.Value == nil:
		case e.Key == txtVersion:
			version = string(e.Value)
		case e.Key == txtMachineID && len(e.Value) <= machineIDPrefix:
			machineID = string(e.Value)
		}
	}
	addr := evt.Addr.Unmap()
	key := inst.Instance + "\x00" + strconv.Itoa(int(inst.Port))
	for {
		old := b.found.Load()
		f, known := (*old)[key]
		if !known && len(*old) >= maxFound {
			return
		}
		next := maps.Clone(*old)
		f.Name, f.Port, f.Version, f.MachineID = inst.Instance, int(inst.Port), version, machineID
		if addr.IsValid() && !slices.Contains(f.Addrs, addr) {
			f.Addrs = append(slices.Clone(f.Addrs), addr)
			slices.SortStableFunc(f.Addrs, func(a, b netip.Addr) int {
				switch {
				case a.Is4() == b.Is4():
					return 0
				case a.Is4():
					return -1
				default:
					return 1
				}
			})
		}
		next[key] = f
		if b.found.CompareAndSwap(old, &next) {
			return
		}
	}
}

// Snapshot is every server seen so far that resolved to an address, by name.
func (b *Browser) Snapshot() []Found {
	found := *b.found.Load()
	out := make([]Found, 0, len(found))
	for _, f := range found {
		if len(f.Addrs) == 0 {
			continue
		}
		f.Addrs = slices.Clone(f.Addrs)
		out = append(out, f)
	}
	slices.SortFunc(out, func(a, b Found) int {
		if c := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return a.Port - b.Port
	})
	return out
}

// SendFailed is whether a query the browse sent has failed. One opened while
// macOS refused this process the local network (before the user answered its
// prompt, or just after a rebuild) joined its groups then, and hears no answer
// even once allowed: a browse to replace, unless it has found servers, which
// proves it hears.
func (b *Browser) SendFailed() bool { return b.sendFailed.Load() }

// Close stops looking.
func (b *Browser) Close() {
	b.cancel()
	_ = b.conn.Close()
}
