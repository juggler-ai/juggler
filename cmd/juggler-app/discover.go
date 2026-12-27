//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/machineserver"
	"juggler/internal/lanfind"
	"juggler/internal/tailscalecli"
)

// Finding servers on the network: the sessions page's server chooser lists the
// Juggler servers other computers announce while their LAN access is on
// (lanfind), each to switch to with a click. The page asks with
// the discover action while it shows; the app browses only while some page has
// asked lately, and answers with what it has found.
//
// An announcement proves nothing — anyone on the network can send one — and
// the mDNS layer never says a server has gone. So a server is listed only
// while it answers GET /api/version at an address it announced — or, having
// answered, through the odd ask it misses (missesForgiven) — and what it is
// switched to is that address, shown on its row: never a name the
// announcement chose. A server on one of this machine's own addresses is this
// machine's (there is one per machine) and is not listed.
//
// A server is one row however it was found, by the machine id its GET
// /api/version reports. An announcement's own id (lanfind.Found.MachineID)
// only says which server to ask: anyone can announce any id.
//
// A server this app paired with (paired-servers.json) is asked at the address
// it was paired at, or last framed at (lastURL), and listed while it answers
// there as that machine — so one whose announcements do not arrive, or that
// changed its name or port, is found again across restarts.
//
// Tailscale carries no multicast, so no server on the user's tailnet is ever
// announced. While a page asks, the finder also reads the tailnet's peers from
// the Tailscale CLI (tailscalecli), at most every tailnetReread, and asks each
// online one that can run a server at its tailscale serve address and at its
// tailnet address. A tailnet peer's address is Tailscale's own, which no
// stranger on the Wi-Fi can put in the list; and with no CLI, Tailscale not
// running or its status failing, the tailnet lists nothing and says nothing.
//
// A server a window has been on this run (remember) is listed the same way,
// while it answers at that address, whether or not the network announces it:
// announcements can fail to arrive — a sender's firewall or privacy setting, a
// router that drops multicast — while the server answers at its address, and
// a window switched away from it must still be able to switch back. They are
// kept in memory only, for the run.

// foundServer is one server the discover action lists: at URL, the address it
// answered at, among URLs, every address it was announced or answered at —
// which a page matches the server its window shows against, whichever address
// that is — with MachineID, the machine id it answered with ("" from a server
// that pairs no devices).
//
// One reached at a tailnet address is listed in the tailnet's group
// (Tailnet), under its MagicDNS name (TailnetName). NoPairing is one reached
// through tailscale serve as a machine of the user's own, whose server lets
// the user's login in without pairing. Sharer is the login of whoever shares
// it in from another tailnet, "" for one on the user's own.
type foundServer struct {
	Name        string   `json:"name"`
	URL         string   `json:"url"`
	URLs        []string `json:"urls,omitempty"`
	Version     string   `json:"version,omitempty"`
	MachineID   string   `json:"machineId,omitempty"`
	Tailnet     bool     `json:"tailnet,omitempty"`
	TailnetName string   `json:"tailnetName,omitempty"`
	NoPairing   bool     `json:"noPairing,omitempty"`
	Sharer      string   `json:"sharer,omitempty"`
	// rank is how far its URL is to be preferred over another address of the
	// same server's (rankLAN, rankTailnet, rankServe).
	rank int
}

// How far an address is preferred over another of the same server's: its
// tailscale serve address (https, stable, and the user's own login let in
// without pairing) over its tailnet address (stable) over any other.
const (
	rankLAN = iota
	rankTailnet
	rankServe
)

// serverAnswer is what a server's GET /api/version says that the finder
// reads: its version, its machine id ("" from one that pairs no devices), and
// the name it gives its machine.
type serverAnswer struct {
	Version, MachineID, Name string
}

// maxTailnetPeers is how many of the tailnet's peers an ask asks at most.
const maxTailnetPeers = 64

// tailnetReread is how long the tailnet's peers as last read, or a failure
// to read them, stand before an ask reads them again.
const tailnetReread = 30 * time.Second

// tailnetReadTimeout bounds one read of the tailnet's peers, which an ask
// waits for.
const tailnetReadTimeout = 3 * time.Second

// tailnetPort is the port a Juggler server listens on unless told otherwise,
// which a tailnet peer is asked at.
const tailnetPort = 3939

// tailnetPeer is one peer an ask asks: the name it gives itself, its MagicDNS
// name (lower case, no trailing dot), and its tailnet IPv4 address; own when
// it is the user's own machine, tagged when it is a tagged one; and sharer,
// the login of whoever shares it in from another tailnet, else "".
type tailnetPeer struct {
	name, dnsName, ip, sharer string
	own, tagged               bool
}

// tailnetPeers is every peer in st an ask asks, at most maxTailnetPeers: those
// online, other than phones and tablets (which run no server) and nodes there
// only to reach what the user shared out (ShareeNode). The tailnet's own come
// first, by name, then those shared in, by sharer and name.
//
// Tailscale's status has no flag for a node shared in from another tailnet. A
// node keeps its own tailnet's MagicDNS name, so one whose name is outside
// this tailnet's suffix is shared in, and its sharer is AltSharerUserID, or
// its owner when the owner shared it. A coworker's machine on the same tailnet
// is under this tailnet's suffix, and so is not one.
func tailnetPeers(st *tailscalecli.Status) []tailnetPeer {
	suffix := tailnetSuffix(st)
	var out []tailnetPeer
	for _, n := range st.Peer {
		if n == nil || !n.Online || n.ShareeNode || strings.EqualFold(n.OS, "iOS") || strings.EqualFold(n.OS, "android") {
			continue
		}
		ip := tailnetIPv4(n.TailscaleIPs)
		dns := strings.ToLower(strings.TrimSuffix(n.DNSName, "."))
		if ip == "" || dns == "" {
			continue
		}
		p := tailnetPeer{name: cmp.Or(n.HostName, strings.Split(dns, ".")[0]), dnsName: dns, ip: ip, tagged: len(n.Tags) > 0}
		// Shared in comes first: a tagged node can be shared in too. One whose
		// sharer's login the status leaves out is named by its tailnet.
		switch {
		case suffix != "" && !strings.HasSuffix(dns, "."+suffix):
			_, theirs, _ := strings.Cut(dns, ".")
			p.sharer = cmp.Or(st.User[strconv.FormatInt(cmp.Or(n.AltSharerUserID, n.UserID), 10)].LoginName, theirs)
		case p.tagged:
		case st.Self != nil && len(st.Self.Tags) == 0 && n.UserID == st.Self.UserID:
			p.own = true
		}
		out = append(out, p)
	}
	slices.SortFunc(out, func(a, b tailnetPeer) int {
		// No sharer ("") sorts before any.
		return cmp.Or(
			cmp.Compare(a.sharer, b.sharer),
			cmp.Compare(a.name, b.name),
			cmp.Compare(a.dnsName, b.dnsName),
		)
	})
	if len(out) > maxTailnetPeers {
		out = out[:maxTailnetPeers]
	}
	return out
}

// tailnetSuffix is the MagicDNS suffix of the tailnet this machine is on, in
// lower case: as the status names it, else what follows this machine's own
// name.
func tailnetSuffix(st *tailscalecli.Status) string {
	suffix := st.MagicDNSSuffix
	if st.CurrentTailnet != nil {
		suffix = cmp.Or(st.CurrentTailnet.MagicDNSSuffix, suffix)
	}
	if suffix == "" && st.Self != nil {
		if _, rest, ok := strings.Cut(strings.TrimSuffix(st.Self.DNSName, "."), "."); ok {
			suffix = rest
		}
	}
	return strings.ToLower(strings.Trim(suffix, "."))
}

// tailnetIPv4 is the first IPv4 address among ips, "" for none.
func tailnetIPv4(ips []string) string {
	for _, s := range ips {
		if a, err := netip.ParseAddr(s); err == nil && a.Is4() {
			return a.String()
		}
	}
	return ""
}

// tailnetRead is the tailnet's peers as an ask last read them (none when the
// read failed), and when.
type tailnetRead struct {
	at    time.Time
	peers []tailnetPeer
}

// listing is what one server was last listed as, and how many asks in a row it
// has since failed to answer.
type listing struct {
	server foundServer
	misses int
}

// visit is a server a window has been on this run: its address, and the name
// it last answered with ("" for none yet).
type visit struct {
	url, name string
}

// serverSource is what the finder browses with: a *lanfind.Browser, or a
// test's stand-in.
type serverSource interface {
	Snapshot() []lanfind.Found
	SendFailed() bool
	Close()
}

// lanFinder is the app's one browse for servers, started by the first page to
// ask and stopped once none has asked for finderIdle.
type lanFinder struct {
	// browse starts a browse (lanfind.Browse); probe asks the server at url for
	// its version, ok false when it does not answer as a Juggler server does;
	// localAddrs are this machine's addresses; tailnet reads Tailscale's status
	// (nil: no tailnet); paired is the servers this app paired with, by machine
	// id (nil: none); now is the clock (nil: time.Now).
	browse     func() (serverSource, error)
	probe      func(ctx context.Context, url string) (serverAnswer, bool)
	localAddrs func() map[netip.Addr]bool
	tailnet    func(context.Context) (*tailscalecli.Status, error)
	paired     func() map[string]pairedServer
	now        func() time.Time

	// tailnetLast is the tailnet's peers as last read (tailnetPeersNow), nil
	// before the first ask; tailnetFailing is raised while reads fail, so the
	// log says so once.
	tailnetLast    atomic.Pointer[tailnetRead]
	tailnetFailing atomic.Bool

	src   atomic.Pointer[serverSource]
	asked atomic.Int64 // unix nanos of the latest ask
	// failing is raised while browses fail, so the log says so once, not on
	// every ask.
	failing atomic.Bool

	// listed is what each server found was last listed as, by what it was
	// found as (candidate.key in servers): the address it is listed at again while that answers, and what it
	// is listed as through a missed answer (missesForgiven). Each ask swaps in
	// a whole new map; of two asks at once, the later to finish is kept.
	listed atomic.Pointer[map[string]listing]

	// visited is every server a window has been on this run (remember), in the
	// order first visited. Each change swaps in a whole new slice.
	visited atomic.Pointer[[]visit]

	// heard is the last account the log gave of an ask (outcome), so it says
	// what the browse heard and what was listed each time that changes, not on
	// every ask.
	heard atomic.Pointer[string]
}

// outcome logs what an ask heard and listed when it differs from the last
// one logged: each instance the browse has seen, with its addresses and
// whether it is this machine's, and the address each server listed answered at.
func (f *lanFinder) outcome(found []lanfind.Found, local map[netip.Addr]bool, out []foundServer) {
	var b strings.Builder
	b.WriteString("heard [")
	for i, s := range found {
		if i > 0 {
			b.WriteString(", ")
		}
		fmt.Fprintf(&b, "%s:%d at %v", s.Name, s.Port, s.Addrs)
		if isLocal(s, local) {
			b.WriteString(" (this machine)")
		}
	}
	b.WriteString("], listed [")
	for i, s := range out {
		if i > 0 {
			b.WriteString(", ")
		}
		fmt.Fprintf(&b, "%s at %s", s.Name, s.URL)
	}
	b.WriteString("]")
	now := b.String()
	if p := f.heard.Swap(&now); p == nil || *p != now {
		logf("discover: %s", now)
	}
}

// finderIdle is how long the browse runs after the last page asked. A page
// showing asks every few seconds, so this outlasts any pause between asks.
const finderIdle = 2 * time.Minute

// probeTimeout bounds one GET /api/version: a server that cannot answer that
// quickly on the same network is not listed this time round, and is asked
// again on the page's next ask.
const probeTimeout = 1500 * time.Millisecond

// missesForgiven is how many asks in a row a server listed before may fail to
// answer and still be listed, as it last answered.
const missesForgiven = 2

// discoverOS is the system a browse is read for: on Linux a host firewall
// (ufw, firewalld) drops other computers' answers to this one's queries
// without the browse seeing it, while theirs still find this one. A test
// stands in another.
var discoverOS = runtime.GOOS

func newLANFinder() *lanFinder {
	return &lanFinder{
		browse: func() (serverSource, error) {
			b, err := lanfind.Browse()
			if err != nil {
				return nil, err
			}
			return b, nil
		},
		probe:      probeVersion,
		localAddrs: localAddrs,
		tailnet: func(ctx context.Context) (*tailscalecli.Status, error) {
			return tailscalecli.ReadStatus(ctx, tailscalecli.Run)
		},
		paired: func() map[string]pairedServer { return newPairedServers().all() },
	}
}

// clock is the time now, by the finder's clock.
func (f *lanFinder) clock() time.Time {
	if f.now != nil {
		return f.now()
	}
	return time.Now()
}

// tailnetPeersNow is the tailnet's peers to ask: as last read while that read
// is less than tailnetReread old, else read again, bounded by
// tailnetReadTimeout. A read that fails — no CLI, Tailscale not running — is
// no peers, and stands as long.
func (f *lanFinder) tailnetPeersNow(ctx context.Context) []tailnetPeer {
	if f.tailnet == nil {
		return nil
	}
	now := f.clock()
	if p := f.tailnetLast.Load(); p != nil && now.Sub(p.at) < tailnetReread {
		return p.peers
	}
	ctx, cancel := context.WithTimeout(ctx, tailnetReadTimeout)
	defer cancel()
	st, err := f.tailnet(ctx)
	var peers []tailnetPeer
	if err == nil {
		peers = tailnetPeers(st)
		f.tailnetFailing.Store(false)
	} else if !f.tailnetFailing.Swap(true) && !errors.Is(err, tailscalecli.ErrNotInstalled) {
		logf("discover: not reading the tailnet: %v", err)
	}
	f.tailnetLast.Store(&tailnetRead{at: now, peers: peers})
	return peers
}

// source is the running browse, started if none is. Two first asks at once
// both start one; the loser closes its own and takes the winner's — or, should
// that have gone idle and stopped in between, starts again.
//
// A browse whose queries failed and that has found nothing is replaced: on
// macOS it was opened while the app was refused the local network — at the
// first ask, which brings up the prompt, or just after a rebuild — and hears
// nothing even once the user allows it. One that has found servers is
// hearing, and is kept.
func (f *lanFinder) source() (serverSource, error) {
	f.asked.Store(time.Now().UnixNano())
	for {
		if p := f.src.Load(); p != nil {
			if !(*p).SendFailed() || len((*p).Snapshot()) > 0 {
				return *p, nil
			}
			if f.src.CompareAndSwap(p, nil) {
				(*p).Close()
			}
			continue
		}
		src, err := f.browse()
		if err != nil {
			if !f.failing.Swap(true) {
				logf("discover: not browsing the network: %v", err)
			}
			return nil, err
		}
		f.failing.Store(false)
		if f.src.CompareAndSwap(nil, &src) {
			go f.stopWhenIdle(&src)
			return src, nil
		}
		src.Close()
	}
}

// stopWhenIdle closes the browse p once no page has asked for finderIdle.
func (f *lanFinder) stopWhenIdle(p *serverSource) {
	t := time.NewTicker(finderIdle / 4)
	defer t.Stop()
	for range t.C {
		if time.Since(time.Unix(0, f.asked.Load())) < finderIdle {
			continue
		}
		if f.src.CompareAndSwap(p, nil) {
			(*p).Close()
		}
		return
	}
}

// remember notes that a window is on the server at serverURL, answering as
// name ("" when it has not said), so the discover action lists it from then on
// while it answers (servers, visitedAnswering). An address that is not a server's root is
// ignored, as is a name of "" for a server already named. A nil finder (a
// test's app) remembers nothing.
func (f *lanFinder) remember(serverURL, name string) {
	root, ok := serverRoot(serverURL)
	if f == nil || !ok {
		return
	}
	for {
		p := f.visited.Load()
		var cur []visit
		if p != nil {
			cur = *p
		}
		i := slices.IndexFunc(cur, func(v visit) bool { return v.url == root })
		if i >= 0 && (name == "" || cur[i].name == name) {
			return
		}
		next := slices.Clone(cur)
		if i >= 0 {
			next[i].name = name
		} else {
			next = append(next, visit{url: root, name: name})
		}
		if f.visited.CompareAndSwap(p, &next) {
			return
		}
	}
}

// servers is every server found that answers, other than this machine's own,
// in the order the browse lists them (by name), then those found on the
// tailnet, then every server a window has been on, then every server this app
// paired with, that answers and was not otherwise asked at that address; and
// whether the browse has heard any server but this machine's, listed or not.
//
// A server is one row however many addresses it was reached at: by the
// machine id it answered with, or, from one that gives none, by the name and
// port it answered with — so one visited at an address it did not announce is
// that one's row, the address among its URLs, which is what the page matches
// the server its window shows against. The row is at the address preferred
// (rank): serve, then tailnet, then any other, the first found of a rank.
// Each server is asked at once, so one that does not answer costs
// probeTimeout, not one per server.
//
// A browse that cannot start is err, and the servers visited, paired with and
// on the tailnet are still listed.
//
// A server is listed at the address it was listed at before while that
// answers, whichever of its addresses answers first, so the row a window's
// server is listed as holds still from one ask to the next; and one listed
// before that misses an ask is listed as before until it has missed
// missesForgiven in a row. One that answers as another machine (a paired
// server's address, taken since) has not missed: it is gone.
func (f *lanFinder) servers(ctx context.Context) (out []foundServer, heardOther bool, err error) {
	var found []lanfind.Found
	src, err := f.source()
	if err == nil {
		found = src.Snapshot()
	}
	local := f.localAddrs()
	before := map[string]listing{}
	if p := f.listed.Load(); p != nil {
		before = *p
	}

	// Each server to ask: those the browse found, then those on the tailnet,
	// then those visited and those paired with at an address not otherwise
	// asked and not this machine's. key is what it is remembered as from one
	// ask to the next (listed): an announcement by the machine id it announced
	// — the first to announce one, should two — else by its name and port.
	// same is who a server is when it answers with no machine id — the name it
	// gives its machine and its port — or "" when it has not said.
	type candidate struct {
		key, same string
		local     bool
		ask       func() (s *foundServer, gone bool)
	}
	var cands []candidate
	asked := map[string]bool{}
	keys := map[string]bool{}
	for _, s := range found {
		same := s.Name + "\x00" + strconv.Itoa(s.Port)
		key := same
		if s.MachineID != "" && !keys["id\x00"+s.MachineID] {
			key = "id\x00" + s.MachineID
		}
		keys[key] = true
		for _, u := range announcedURLs(s) {
			asked[u] = true
		}
		prefer := before[key].server.URL
		cands = append(cands, candidate{key: key, same: same, local: isLocal(s, local), ask: func() (*foundServer, bool) {
			return f.answering(ctx, s, local, prefer), false
		}})
	}
	visited := []visit{}
	if p := f.visited.Load(); p != nil {
		visited = *p
	}
	for _, peer := range f.tailnetPeersNow(ctx) {
		urls := peerURLs(peer, visited)
		for _, u := range urls {
			asked[u] = true
		}
		cands = append(cands, candidate{key: "tailnet\x00" + peer.dnsName, ask: func() (*foundServer, bool) {
			return f.peerAnswering(ctx, peer, urls), false
		}})
	}
	for _, v := range visited {
		if asked[v.url] || isLocalURL(v.url, local) {
			continue
		}
		asked[v.url] = true
		same := ""
		if v.name != "" {
			same = v.name + "\x00" + strconv.Itoa(urlPort(v.url))
		}
		cands = append(cands, candidate{key: "\x01" + v.url, same: same, ask: func() (*foundServer, bool) {
			return f.visitedAnswering(ctx, v), false
		}})
	}
	if f.paired != nil {
		paired := f.paired()
		ids := slices.Sorted(maps.Keys(paired))
		for _, id := range ids {
			entry := paired[id]
			root, ok := serverRoot(entry.LastURL)
			if !ok || asked[root] || isLocalURL(root, local) {
				continue
			}
			asked[root] = true
			cands = append(cands, candidate{key: "paired\x00" + id, ask: func() (*foundServer, bool) {
				return f.pairedAnswering(ctx, id, entry, root)
			}})
		}
	}

	type result struct {
		s    *foundServer
		gone bool
	}
	answers := make([]chan result, len(cands))
	for i, c := range cands {
		answers[i] = make(chan result, 1)
		go func() {
			s, gone := c.ask()
			answers[i] <- result{s, gone}
		}()
	}
	listed := make(map[string]listing, len(cands))
	out = []foundServer{}
	// at is where in out each server is listed, by who it is: its machine id,
	// or candidate.same. A server reached at another address is that row, with
	// the address added, never a row of its own.
	at := map[string]int{}
	for i, c := range cands {
		got := <-answers[i]
		s := got.s
		announcedHere := i < len(found)
		if announcedHere && !c.local {
			heardOther = true
		}
		if got.gone {
			continue
		}
		if s == nil {
			l, ok := before[c.key]
			if !ok || l.misses >= missesForgiven || c.local {
				continue
			}
			l.misses++
			listed[c.key] = l
			s = &l.server
		} else {
			listed[c.key] = listing{server: *s}
		}
		var who []string
		if s.MachineID != "" {
			who = append(who, "id\x00"+s.MachineID)
		}
		if c.same != "" {
			who = append(who, c.same)
		}
		j, merged := -1, false
		for _, k := range who {
			if row, ok := at[k]; ok {
				j, merged = row, true
				break
			}
		}
		if merged {
			out[j] = mergeRow(out[j], *s)
		} else {
			j = len(out)
			out = append(out, *s)
		}
		for _, k := range who {
			if _, ok := at[k]; !ok {
				at[k] = j
			}
		}
	}
	f.listed.Store(&listed)
	if err == nil {
		f.outcome(found, local, out)
	}
	return out, heardOther, err
}

// mergeRow is row with s, another answer from the same server, folded in:
// every address of both, and the address, and what it says of it, of
// whichever ranks higher — row's of two of a rank.
func mergeRow(row, s foundServer) foundServer {
	urls := slices.Clone(row.URLs)
	for _, u := range append([]string{s.URL}, s.URLs...) {
		if !slices.Contains(urls, u) {
			urls = append(urls, u)
		}
	}
	if s.rank > row.rank {
		name := row.Name
		row = s
		row.Name = name
	}
	row.URLs = urls
	row.MachineID = cmp.Or(row.MachineID, s.MachineID)
	return row
}

// peerURLs is every address peer is asked at: its tailscale serve address;
// its tailnet address on the port a server listens on unless told otherwise;
// and on every other port a window this run has been on it at, by either.
func peerURLs(peer tailnetPeer, visited []visit) []string {
	urls := []string{"https://" + peer.dnsName, tailnetURL(peer.ip, tailnetPort)}
	for _, v := range visited {
		u, err := url.Parse(v.url)
		if err != nil || u.Scheme != "http" {
			continue
		}
		if host := strings.ToLower(u.Hostname()); host != peer.ip && host != peer.dnsName {
			continue
		}
		if p := tailnetURL(peer.ip, urlPort(v.url)); !slices.Contains(urls, p) {
			urls = append(urls, p)
		}
	}
	return urls
}

// tailnetURL is the address of a server on port at a tailnet IP.
func tailnetURL(ip string, port int) string {
	return (&url.URL{Scheme: "http", Host: net.JoinHostPort(ip, strconv.Itoa(port))}).String()
}

// peerAnswering is peer as listed, at the first of urls (its serve address
// first) that answers as a Juggler server, with every other that answers as
// the same machine among its addresses; nil when none answers. Its addresses
// are asked at once and every answer awaited, each bounded by probeTimeout,
// so a serve address that answers is preferred however late.
func (f *lanFinder) peerAnswering(ctx context.Context, peer tailnetPeer, urls []string) *foundServer {
	type answer struct {
		got serverAnswer
		ok  bool
	}
	answers := make([]chan answer, len(urls))
	for i, u := range urls {
		answers[i] = make(chan answer, 1)
		go func() {
			got, ok := f.probe(ctx, u)
			answers[i] <- answer{got, ok}
		}()
	}
	var s *foundServer
	for i, u := range urls {
		a := <-answers[i]
		switch {
		case !a.ok:
		case s == nil:
			rank := rankTailnet
			if i == 0 {
				rank = rankServe
			}
			s = &foundServer{
				Name: cmp.Or(a.got.Name, peer.name), URL: u, URLs: []string{u},
				Version: a.got.Version, MachineID: a.got.MachineID,
				Tailnet: true, TailnetName: peer.dnsName,
				NoPairing: rank == rankServe && peer.own, Sharer: peer.sharer, rank: rank,
			}
		case a.got.MachineID == s.MachineID:
			s.URLs = append(s.URLs, u)
		}
	}
	return s
}

// pairedAnswering is the server this app paired with as machine id, entry,
// as listed at root, its last address, when it answers there as that
// machine, under the name it answers with; nil when nothing answers, and gone
// when another machine does.
func (f *lanFinder) pairedAnswering(ctx context.Context, id string, entry pairedServer, root string) (*foundServer, bool) {
	got, ok := f.probe(ctx, root)
	if !ok {
		return nil, false
	}
	if got.MachineID != id {
		return nil, true
	}
	name := cmp.Or(got.Name, entry.Name)
	if name == "" {
		if u, err := url.Parse(root); err == nil {
			name = u.Host
		}
	}
	return &foundServer{Name: name, URL: root, URLs: []string{root}, Version: got.Version, MachineID: id}, false
}

// visitedAnswering is v as listed, when it answers at its address as a
// Juggler server, else nil. It is named as it last answered a window, or by its
// address when it has not said.
func (f *lanFinder) visitedAnswering(ctx context.Context, v visit) *foundServer {
	answer, ok := f.probe(ctx, v.url)
	if !ok {
		return nil
	}
	name := v.name
	if name == "" {
		if u, err := url.Parse(v.url); err == nil {
			name = u.Host
		}
	}
	return &foundServer{Name: name, URL: v.url, URLs: []string{v.url}, Version: answer.Version, MachineID: answer.MachineID}
}

// urlPort is the port serverURL is reached at: the one it names, else its
// scheme's.
func urlPort(serverURL string) int {
	u, err := url.Parse(serverURL)
	if err != nil {
		return 0
	}
	if p, err := strconv.Atoi(u.Port()); err == nil {
		return p
	}
	if u.Scheme == "https" {
		return 443
	}
	return 80
}

// isLocalURL is whether serverURL's host is one of this machine's own
// addresses, or names this machine.
func isLocalURL(serverURL string, local map[netip.Addr]bool) bool {
	u, err := url.Parse(serverURL)
	if err != nil {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	a, err := netip.ParseAddr(host)
	return err == nil && local[a.Unmap()]
}

// isLocal is whether s is on one of this machine's own addresses.
func isLocal(s lanfind.Found, local map[netip.Addr]bool) bool {
	for _, a := range s.Addrs {
		if local[a] {
			return true
		}
	}
	return false
}

// answering is s as listed, at prefer — the address it was listed at before —
// when that answers as a Juggler server, else at whichever of its addresses
// first does, or nil when s is this machine's or none of them answer. Its
// addresses are asked at once — one it has since left costs nothing while
// another answers — and the asks still out are called off once one is chosen,
// and waited for, so none outlives the discover action that made it.
func (f *lanFinder) answering(ctx context.Context, s lanfind.Found, local map[netip.Addr]bool, prefer string) *foundServer {
	if isLocal(s, local) {
		return nil
	}
	urls := announcedURLs(s)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type answer struct {
		url string
		got serverAnswer
		ok  bool
	}
	answers := make(chan answer, len(urls))
	for _, u := range urls {
		go func() {
			got, ok := f.probe(ctx, u)
			answers <- answer{u, got, ok}
		}()
	}
	// chosen is the answer listed, once known: prefer's, or — once prefer has
	// failed, or with none to wait for — the first other.
	var chosen, other *answer
	waiting := slices.Contains(urls, prefer)
	for range urls {
		got := <-answers
		switch {
		case got.url == prefer:
			waiting = false
			if got.ok && chosen == nil {
				chosen = &got
			}
		case got.ok && other == nil:
			other = &got
		}
		if chosen == nil && !waiting {
			chosen = other
		}
		if chosen != nil {
			cancel()
		}
	}
	if chosen == nil {
		return nil
	}
	return &foundServer{Name: s.Name, URL: chosen.url, URLs: urls, Version: chosen.got.Version, MachineID: chosen.got.MachineID}
}

// announcedURLs is the address of the server s at each of the addresses it
// was announced at that a window can open.
func announcedURLs(s lanfind.Found) []string {
	var urls []string
	for _, a := range s.Addrs {
		if a.Is6() && a.IsLinkLocalUnicast() {
			// Unusable without its zone, and a window cannot open a URL with
			// one: the WHATWG URL a web view parses has no zone syntax, so
			// WebKit and WebView2 both refuse it. Listed, it would answer the
			// probe here and then fail as the window's address.
			continue
		}
		u := url.URL{Scheme: "http", Host: net.JoinHostPort(a.String(), strconv.Itoa(s.Port))}
		urls = append(urls, u.String())
	}
	return urls
}

// probeHTTP is the client a probe asks with; its timeout is probeTimeout. It
// follows no redirect: the server listed is the one at the address announced,
// which is what Connect opens, so an answer from anywhere else is no answer.
var probeHTTP = &http.Client{
	Timeout: probeTimeout,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// probeVersion asks the server at serverURL for GET /api/version, which a
// Juggler machine server answers without a token from anyone its LAN gate
// lets in: its version, machine id and name.
func probeVersion(ctx context.Context, serverURL string) (serverAnswer, bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, serverURL+"/api/version", nil)
	if err != nil {
		return serverAnswer{}, false
	}
	resp, err := probeHTTP.Do(req) //nolint:gosec // an address announced on this network, asked only for its version
	if err != nil {
		return serverAnswer{}, false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return serverAnswer{}, false
	}
	var v struct {
		Version   string `json:"version"`
		MachineID string `json:"machineId"`
		Name      string `json:"name"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<12)).Decode(&v); err != nil || v.Version == "" {
		return serverAnswer{}, false
	}
	return serverAnswer{Version: v.Version, MachineID: v.MachineID, Name: v.Name}, true
}

// localAddrs is every address on this machine's interfaces.
func localAddrs() map[netip.Addr]bool {
	out := map[netip.Addr]bool{}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return out
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			if ip, ok := netip.AddrFromSlice(n.IP); ok {
				out[ip.Unmap()] = true
			}
		}
	}
	return out
}

// controlDiscover answers a sessions page asking which servers are on the
// network: {"servers": [{name, url, version}]}. A browse that cannot start
// (no multicast here, the OS refusing it) answers with only the servers
// windows have been on, as a network with no others on it would: the page
// offers the address field either way.
//
// On Linux, a browse that has heard no server but this machine's adds
// "firewall": true, for the page to say what a host firewall must let in
// (discoverOS): the answers this machine's queries draw are what one drops.
//
// While macOS refuses this app the local network (localNetworkDenied), which
// leaves the list empty whatever is out there, it adds "localNetworkDenied":
// true, and "localNetworkRemovable", whether the Local Network list can remove
// the app (machineserver.LocalNetworkListRemovable), for the page to say how
// to let it on.
//
// Refused to a page a server by URL sent (windowActions), as switch-server
// is: the list is for choosing a server to switch to, which only this
// machine's server's pages may do.
func (a *appState) controlDiscover(w http.ResponseWriter, r *http.Request, _ *winEntry) {
	servers, heardOther, err := a.finder.servers(r.Context())
	body := map[string]any{"servers": servers}
	if err == nil && !heardOther && discoverOS == "linux" {
		body["firewall"] = true
	}
	if localNetworkDenied() {
		body["localNetworkDenied"] = true
		body["localNetworkRemovable"] = machineserver.LocalNetworkListRemovable()
	}
	writeJSON(w, http.StatusOK, body)
}
