//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/userpaths/userpathstest"
)

const (
	// tsOwner is the login the fake machine is signed in to Tailscale as.
	tsOwner = "owner@example.com"
	// tsName is the fake machine's MagicDNS name.
	tsName = "mac.tail1234.ts.net"
	// tsServe is where `tailscale serve` reaches the server from: loopback.
	tsServe = "127.0.0.1:41000"
)

// tailscaleStatus is `tailscale status --json` for a running machine named
// tsName, signed in as login, or tagged with tags (and then signed in as no
// one, as Tailscale has it).
func tailscaleStatus(login string, tags ...string) string {
	tagList, _ := json.Marshal(tags)
	if len(tags) > 0 {
		login = "tagged-devices"
	}
	return fmt.Sprintf(`{"BackendState":"Running","Self":{"UserID":7,"DNSName":%q,"Tags":%s},"User":{"7":{"LoginName":%q}}}`,
		tsName+".", tagList, login)
}

// fakeTailscale is the Tailscale CLI for a test: status answers
// `status --json` (an error, when it holds "!"), serve answers `serve status
// --json`, hold, when set, holds up `serve --bg`, and every call is recorded.
type fakeTailscale struct {
	status atomic.Pointer[string]
	serve  atomic.Pointer[string]
	hold   atomic.Pointer[serveHold]
	calls  atomic.Pointer[[][]string]
}

// serveHold is a `serve --bg` waiting, as on a tailnet where serve is not yet
// enabled: it prints serveEnableLink, closes printed, and finishes with what
// release sends.
type serveHold struct {
	printed chan struct{}
	release chan error
}

// serveEnableLink is what a held serve prints.
const serveEnableLink = "Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=n1"

func newFakeTailscale(status string) *fakeTailscale {
	f := &fakeTailscale{}
	f.setStatus(status)
	empty := "{}"
	f.serve.Store(&empty)
	f.calls.Store(&[][]string{})
	return f
}

func (f *fakeTailscale) setStatus(s string) { f.status.Store(&s) }

func (f *fakeTailscale) run(_ context.Context, stdout, _ io.Writer, args ...string) error {
	calls := append(slices.Clone(*f.calls.Load()), args)
	f.calls.Store(&calls)
	switch strings.Join(args, " ") {
	case "status --json":
		if s := *f.status.Load(); s != "!" {
			_, err := io.WriteString(stdout, s)
			return err
		}
		return errors.New("failed to connect to local Tailscale daemon")
	case "serve status --json":
		_, err := io.WriteString(stdout, *f.serve.Load())
		return err
	}
	if hold := f.hold.Load(); hold != nil && args[0] == "serve" {
		_, _ = io.WriteString(stdout, serveEnableLink)
		close(hold.printed)
		return <-hold.release
	}
	return nil
}

// tailscaleServer is gateServer on a machine whose Tailscale CLI is fake, its
// status read once, with its owner let in (the switch's default).
func tailscaleServer(t *testing.T, status string) (*Server, http.Handler, *fakeTailscale) {
	t.Helper()
	s, _ := gateServer(t)
	fake := newFakeTailscale(status)
	s.tailscale = newTailscale(fake.run, true)
	s.checkers = s.callerCheckers()
	s.refreshTailscale(t.Context())
	return s, s.routes(), fake
}

// serveHeaders is what `tailscale serve` adds for a caller signed in as login.
func serveHeaders(login string) http.Header {
	return http.Header{"Tailscale-User-Login": {login}, "Tailscale-User-Name": {"Someone"}}
}

// sessionVia asks for the fake session as a caller at addr naming host, with
// the headers given; ok is whether it got there.
func sessionVia(t *testing.T, h http.Handler, addr, host string, headers ...http.Header) (*remoteauth.Caller, bool) {
	t.Helper()
	rec := gateCall(h, addr, host, "GET", projectLink("/p"), "", headers...)
	if rec.Code != http.StatusOK {
		return nil, false
	}
	return forwardedCaller(t, rec.Body.String()), true
}

// TestServeCallersWithTheOwnersLoginNeedNoPairing: a request through serve
// signed in as the machine's own login is the owner, with no pairing, by its
// Tailscale credential: the session is told so, its sessions page works on a
// grant, and it may pair a device.
func TestServeCallersWithTheOwnersLoginNeedNoPairing(t *testing.T) {
	_, h, _ := tailscaleServer(t, tailscaleStatus(tsOwner))

	who, ok := sessionVia(t, h, tsServe, tsName, serveHeaders(tsOwner))
	if !ok || who == nil || who.Principal.Kind != remoteauth.Owner ||
		who.Credential != (remoteauth.Credential{ID: "tailscale:" + tsOwner, Kind: remoteauth.Tailscale, Name: tsOwner}) {
		t.Fatalf("the session through serve as the owner: reached=%v, caller %+v; want the owner by Tailscale", ok, who)
	}

	page := gateCall(h, tsServe, tsName, "GET", "/", "", pageLoad, serveHeaders(tsOwner))
	grant := tokenOf(t, page)
	if grant == testToken {
		t.Fatal("the sessions page through serve carries the machine's own token")
	}
	header := serveHeaders(tsOwner)
	header.Set(TokenHeader, grant)
	if rec := gateCall(h, tsServe, tsName, "POST", "/api/server/pairing", "{}", header); rec.Code != http.StatusOK {
		t.Errorf("minting a code as the owner through serve: %d %s; want 200", rec.Code, rec.Body)
	}
}

// TestTailscaleHeadersCountOnlyOnLoopbackUnderOurOwnName: serve's header is
// believed only on a request from loopback naming this machine's own tailnet
// name. The same header from the LAN, under another allowed name, or through
// a tunnel is a caller who must pair.
func TestTailscaleHeadersCountOnlyOnLoopbackUnderOurOwnName(t *testing.T) {
	s, h, _ := tailscaleServer(t, tailscaleStatus(tsOwner))
	s.allowedHosts = allowedFor(t, "box.example")
	if _, err := s.startTunnel(fwdMode); err != nil {
		t.Fatal(err)
	}
	if _, ok := sessionVia(t, h, tsServe, strings.ToUpper(tsName)+":443", serveHeaders(tsOwner)); !ok {
		t.Errorf("serve's caller naming the name in capitals, with a port: refused; want it let in")
	}
	for _, c := range []struct {
		what       string
		h          http.Handler
		addr, host string
	}{
		{"from the LAN, naming the tailnet name", h, lanPhone, tsName},
		{"from the LAN, naming an address", h, lanPhone, "192.168.1.5:3939"},
		{"from loopback, under another allowed name", h, tsServe, "box.example"},
		{"through a tunnel", lastForward.Load().srv.Handler, tsServe, fwdHost},
	} {
		if who, ok := sessionVia(t, c.h, c.addr, c.host, serveHeaders(tsOwner)); ok {
			t.Errorf("%s: reached the session as %+v; want it to pair", c.what, who)
		}
	}
}

// TestFunnelTaggedAndSharedCallersMustPair: only the machine's own login is
// let in. A Funnel request, a tagged device (no login), someone the machine
// is shared with, and anyone at all on a machine that is itself tagged must
// pair, as on a LAN.
func TestFunnelTaggedAndSharedCallersMustPair(t *testing.T) {
	_, h, _ := tailscaleServer(t, tailscaleStatus(tsOwner))
	funnel := serveHeaders(tsOwner)
	funnel.Set("Tailscale-Funnel-Request", "?1")
	for _, c := range []struct {
		what   string
		header http.Header
	}{
		{"a Funnel request", funnel},
		{"a tagged device", http.Header{}},
		{"a shared login", serveHeaders("friend@other.example")},
	} {
		if who, ok := sessionVia(t, h, tsServe, tsName, c.header); ok {
			t.Errorf("%s: reached the session as %+v; want it to pair", c.what, who)
		}
		rec := gateCall(h, tsServe, tsName, "GET", "/", "", pageLoad, c.header)
		if rec.Code != http.StatusSeeOther || !strings.HasPrefix(rec.Header().Get("Location"), "/pair?") {
			t.Errorf("%s: the sessions page: %d %s; want the pairing page", c.what, rec.Code, rec.Header().Get("Location"))
		}
	}

	_, tagged, _ := tailscaleServer(t, tailscaleStatus("", "tag:server"))
	for _, login := range []string{tsOwner, "tagged-devices"} {
		if who, ok := sessionVia(t, tagged, tsServe, tsName, serveHeaders(login)); ok {
			t.Errorf("a tagged machine let %s in as %+v; want everyone to pair", login, who)
		}
	}
}

// TestTailnetAddressCallersPairLikeLAN: a caller on the machine's tailnet
// address is a LAN caller, whatever header it sends: refused while LAN access
// is off, and otherwise let in once it pairs.
func TestTailnetAddressCallersPairLikeLAN(t *testing.T) {
	s, h, _ := tailscaleServer(t, tailscaleStatus(tsOwner))
	const peer, host = "100.101.102.103:52000", "100.64.0.7:3939"
	if who, ok := sessionVia(t, h, peer, host, serveHeaders(tsOwner)); ok {
		t.Fatalf("the tailnet address, unpaired: reached the session as %+v; want it to pair", who)
	}
	s.lan.Store(false)
	if rec := gateCall(h, peer, host, "GET", "/api/version", ""); rec.Code != http.StatusForbidden {
		t.Errorf("the tailnet address with LAN access off: %d; want 403", rec.Code)
	}
	s.lan.Store(true)
	cred := pairDevice(t, h, peer)
	if who, ok := sessionVia(t, h, peer, host, bearer(cred)); !ok || who == nil || who.Credential.Kind != remoteauth.Device {
		t.Errorf("the tailnet address, paired: reached=%v as %+v; want the device", ok, who)
	}
}

// TestNoTailscaleMeansPairing: while the CLI does not answer, or Tailscale is
// not running, nothing is let in on serve's header and the tailnet name is
// not allowed. A serve caller of a name the user allowed themselves meets the
// pairing page. Once the CLI answers again, the owner is back in.
func TestNoTailscaleMeansPairing(t *testing.T) {
	s, h, fake := tailscaleServer(t, "!")
	if rec := gateCall(h, tsServe, tsName, "GET", "/api/version", ""); rec.Code != http.StatusForbidden {
		t.Errorf("the tailnet name with no Tailscale: %d; want the Host refused", rec.Code)
	}
	s.allowedHosts = allowedFor(t, tsName)
	if who, ok := sessionVia(t, h, tsServe, tsName, serveHeaders(tsOwner)); ok {
		t.Errorf("no Tailscale: serve's owner reached the session as %+v; want it to pair", who)
	}
	if rec := gateCall(h, tsServe, tsName, "GET", "/", "", pageLoad, serveHeaders(tsOwner)); rec.Code != http.StatusSeeOther {
		t.Errorf("no Tailscale: serve's owner loading the page: %d; want the pairing page", rec.Code)
	}

	fake.setStatus(tailscaleStatus(tsOwner))
	s.refreshTailscale(t.Context())
	if _, ok := sessionVia(t, h, tsServe, tsName, serveHeaders(tsOwner)); !ok {
		t.Fatal("Tailscale answering again: serve's owner refused; want it in")
	}
	fake.setStatus(`{"BackendState":"Stopped","Self":{"UserID":7,"DNSName":"` + tsName + `."},"User":{"7":{"LoginName":"` + tsOwner + `"}}}`)
	s.refreshTailscale(t.Context())
	if who, ok := sessionVia(t, h, tsServe, tsName, serveHeaders(tsOwner)); ok {
		t.Errorf("Tailscale stopped: serve's owner reached the session as %+v; want it to pair", who)
	}
}

// TestOurTailnetNameIsAllowed: while Tailscale runs, the machine's own tailnet
// name passes the Host check with no --allow-host, and its callers on
// loopback are remote (a reverse proxy's). No other name of the tailnet is.
func TestOurTailnetNameIsAllowed(t *testing.T) {
	_, h, _ := tailscaleServer(t, tailscaleStatus(tsOwner))
	if rec := gateCall(h, tsServe, tsName, "GET", "/api/version", ""); rec.Code != http.StatusOK {
		t.Errorf("the tailnet name: %d %s; want it allowed", rec.Code, rec.Body)
	}
	rec := gateCall(h, tsServe, tsName, "GET", "/", "", pageLoad)
	if rec.Code != http.StatusSeeOther {
		t.Errorf("the tailnet name's caller with no login: %d; want it remote, sent to pair", rec.Code)
	}
	for _, other := range []string{"other.tail1234.ts.net", "tail1234.ts.net", "mac.tail1234.ts.net.evil.example"} {
		if rec := gateCall(h, tsServe, other, "GET", "/api/version", ""); rec.Code != http.StatusForbidden {
			t.Errorf("%s: %d; want the Host refused", other, rec.Code)
		}
	}
}

// TestTheTailscaleOwnerSwitchIsThisMachines: "Let my own Tailscale devices in
// without pairing" is on by default, saved as connectivity.tailscaleOwner,
// and changed, like running serve, from this machine only. Off, the owner's
// serve requests pair like anyone's.
func TestTheTailscaleOwnerSwitchIsThisMachines(t *testing.T) {
	userpathstest.Isolate(t)
	s, h, fake := tailscaleServer(t, tailscaleStatus(tsOwner))
	s.addr = "127.0.0.1:3939"
	view := func(rec *httptest.ResponseRecorder) tailscaleView {
		t.Helper()
		var v tailscaleView
		if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
			t.Fatalf("decoding %s: %v", rec.Body, err)
		}
		return v
	}
	if v := view(call(h, "", "GET", "/api/server/tailscale", "", true, nil)); !v.Owner || !v.Running || v.Login != tsOwner || v.Name != tsName || v.Command != "tailscale serve --bg 3939" {
		t.Errorf("GET tailscale: %+v; want it running as the owner, the switch on, the serve command", v)
	}

	cred := pairDevice(t, h, lanPhone)
	for _, c := range []struct{ method, path, body string }{
		{"PUT", "/api/server/tailscale", `{"owner":false}`},
		{"POST", "/api/server/tailscale/serve", ""},
	} {
		if rec := gateCall(h, lanPhone, "192.168.1.5:3939", c.method, c.path, c.body, bearer(cred)); rec.Code != http.StatusForbidden {
			t.Errorf("%s %s from a paired device: %d; want 403", c.method, c.path, rec.Code)
		}
	}
	if _, ok := sessionVia(t, h, tsServe, tsName, serveHeaders(tsOwner)); !ok {
		t.Fatal("a paired device switched the owner off")
	}

	rec := call(h, "", "PUT", "/api/server/tailscale", `{"owner":false}`, true, nil)
	if rec.Code != http.StatusOK || view(rec).Owner || savedTailscaleOwner(t) {
		t.Fatalf("PUT owner off: %d %s, saved %v; want it off and saved off", rec.Code, rec.Body, savedTailscaleOwner(t))
	}
	if who, ok := sessionVia(t, h, tsServe, tsName, serveHeaders(tsOwner)); ok {
		t.Errorf("the switch off: serve's owner reached the session as %+v; want it to pair", who)
	}
	rec = call(h, "", "PUT", "/api/server/tailscale", `{"owner":true}`, true, nil)
	if rec.Code != http.StatusOK || !view(rec).Owner || !savedTailscaleOwner(t) {
		t.Errorf("PUT owner on: %d %s; want it on and saved on", rec.Code, rec.Body)
	}

	fake.serve.Store(ptr(`{"TCP":{"443":{"HTTPS":true}},"Web":{"` + tsName + `:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3939"}}}}}`))
	rec = call(h, "", "POST", "/api/server/tailscale/serve", "", true, nil)
	if rec.Code != http.StatusOK || view(rec).Serving != "https://"+tsName+"/" {
		t.Errorf("POST serve: %d %s; want serve on at the https address", rec.Code, rec.Body)
	}
	if !slices.ContainsFunc(*fake.calls.Load(), func(args []string) bool { return slices.Equal(args, []string{"serve", "--bg", "3939"}) }) {
		t.Errorf("POST serve ran %v; want tailscale serve --bg 3939", *fake.calls.Load())
	}
}

// TestAServeStillRunningIsShownUntilItEnds: a serve that outlives the run's
// answer — one waiting for the user to enable serve on their tailnet — shows
// as running, with what it printed, in every read of Tailscale until it ends,
// not only in the answer to the click; running serve again meanwhile starts
// no second one; and how it ended shows after: a failure, with what it said,
// until serve publishes the server.
func TestAServeStillRunningIsShownUntilItEnds(t *testing.T) {
	userpathstest.Isolate(t)
	s, h, fake := tailscaleServer(t, tailscaleStatus(tsOwner))
	s.addr = "127.0.0.1:3939"
	view := func(rec *httptest.ResponseRecorder) tailscaleView {
		t.Helper()
		var v tailscaleView
		if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
			t.Fatalf("decoding %d %s: %v", rec.Code, rec.Body, err)
		}
		return v
	}
	get := func() tailscaleView {
		t.Helper()
		return view(call(h, "", "GET", "/api/server/tailscale", "", true, nil))
	}
	serves := func() int {
		return len(slices.DeleteFunc(slices.Clone(*fake.calls.Load()), func(args []string) bool { return !slices.Equal(args, []string{"serve", "--bg", "3939"}) }))
	}
	hold := &serveHold{printed: make(chan struct{}), release: make(chan error)}
	fake.hold.Store(hold)
	s.tailscale.serveWait = 0

	if rec := call(h, "", "POST", "/api/server/tailscale/serve", "", true, nil); rec.Code != http.StatusAccepted || !view(rec).ServePending {
		t.Fatalf("POST serve, serve held: %d %s; want 202, pending", rec.Code, rec.Body)
	}
	<-hold.printed
	if v := get(); !v.ServePending || v.ServeOutput != serveEnableLink {
		t.Errorf("GET while serve waits: pending %v, output %q; want pending, with the link it printed", v.ServePending, v.ServeOutput)
	}
	if rec := call(h, "", "POST", "/api/server/tailscale/serve", "", true, nil); rec.Code != http.StatusAccepted || !view(rec).ServePending || serves() != 1 {
		t.Errorf("POST serve again while it waits: %d %s, serve run %d times; want 202, pending, run once", rec.Code, rec.Body, serves())
	}

	run := s.tailscale.serveRun.Load()
	hold.release <- errors.New("exit status 1")
	<-run.done
	if v := get(); v.ServePending || v.ServeOutput != "" || v.ServeError != serveEnableLink {
		t.Errorf("GET after serve failed: pending %v, output %q, error %q; want what it said as the error", v.ServePending, v.ServeOutput, v.ServeError)
	}

	fake.hold.Store(nil)
	fake.serve.Store(ptr(`{"Web":{"` + tsName + `:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3939"}}}}}`))
	s.tailscale.serveWait = time.Minute
	if rec := call(h, "", "POST", "/api/server/tailscale/serve", "", true, nil); rec.Code != http.StatusOK || view(rec).Serving != "https://"+tsName+"/" || view(rec).ServeError != "" || serves() != 2 {
		t.Errorf("POST serve once enabled: %d %s, serve run %d times; want 200, serving, no error, a second run", rec.Code, rec.Body, serves())
	}
}

// savedTailscaleOwner is connectivity.tailscaleOwner as the settings file
// holds it, absent being on.
func savedTailscaleOwner(t *testing.T) bool {
	t.Helper()
	gs, err := core.LoadGlobalSettings()
	if err != nil {
		t.Fatal(err)
	}
	return gs.Connectivity.TailscaleOwnerOn()
}

func ptr[T any](v T) *T { return &v }
