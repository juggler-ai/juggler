//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bufio"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/ingress"
	"juggler/web"
)

// pageLoad is what a browser sends loading a page for its tab.
var pageLoad = http.Header{"Accept": {"text/html,application/xhtml+xml"}, "Sec-Fetch-Dest": {"document"}}

// socketOpen is what a browser sends opening a WebSocket.
var socketOpen = http.Header{
	"Connection": {"Upgrade"}, "Upgrade": {"websocket"},
	"Sec-Websocket-Version": {"13"}, "Sec-Websocket-Key": {"dGhlIHNhbXBsZSBub25jZQ=="},
}

// machineToken carries the machine's control token.
var machineToken = http.Header{TokenHeader: {testToken}}

// gateServer is a server with pairing, LAN access on, the web tree to serve
// its pages from, and a child at project "/p" that echoes what it is told
// (headerEcho), with its handler.
func gateServer(t *testing.T) (*Server, http.Handler) {
	t.Helper()
	s, _ := tunnelServer(t, nil)
	withPairing(t, s, newTestClock())
	s.assets = web.Files
	s.uiLocale = func() string { return "" }
	s.lan.Store(true)
	headerEcho(t, s)
	return s, s.routes()
}

// gateCall serves one request to h from addr under host, with every header
// given, and returns the recorder.
func gateCall(h http.Handler, addr, host, method, path, body string, headers ...http.Header) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host, req.RemoteAddr = host, addr
	for _, header := range headers {
		for k, v := range header {
			req.Header[k] = v
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// deviceCookie is the cookie a browser paired with cred carries.
func deviceCookie(cred string) http.Header {
	return http.Header{"Cookie": {deviceCookieName(testMachineID) + "=" + cred}}
}

// bearer carries cred in Authorization.
func bearer(cred string) http.Header {
	return http.Header{"Authorization": {"Bearer " + cred}}
}

// tokenOf is the control credential a sessions page carries.
func tokenOf(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("the sessions page: %d %s", rec.Code, rec.Body)
	}
	token, _ := decodePageConfig(t, rec.Body.String())["token"].(string)
	return token
}

// TestUnpairedRemoteCallersMeetThePairingPage: a caller off this machine with
// no credential — over the LAN, through the user's reverse proxy, or through a
// tunnel — loading a page is sent to the pairing page, which then goes on to
// where it was going; calling an API or opening a socket is refused 401, the
// machine's own token notwithstanding. It may read the version, load the
// pairing page and its assets, and redeem a code, and reaches no session.
func TestUnpairedRemoteCallersMeetThePairingPage(t *testing.T) {
	s, h := gateServer(t)
	s.allowedHosts = allowedFor(t, "box.example")
	if _, err := s.startTunnel(fwdMode); err != nil {
		t.Fatal(err)
	}
	link := projectLink("/p")
	ways := []struct {
		name       string
		h          http.Handler
		addr, host string
	}{
		{"lan", h, lanPhone, "192.168.1.5:3939"},
		{"proxy", h, "127.0.0.1:50000", "box.example"},
		{"tunnel", lastForward.Load().srv.Handler, "127.0.0.1:50001", fwdHost},
	}
	for _, way := range ways {
		for _, c := range []struct {
			what, method, path string
			header             http.Header
			want               int
			next               string
		}{
			{"the sessions page", "GET", "/", pageLoad, http.StatusSeeOther, "/"},
			{"a session's page", "GET", link + "?c=abc", pageLoad, http.StatusSeeOther, link + "?c=abc"},
			{"the control API", "GET", "/api/server/sessions", nil, http.StatusUnauthorized, ""},
			{"minting a code", "POST", "/api/server/pairing", nil, http.StatusUnauthorized, ""},
			{"a session's API", "GET", link + "api/conversations", nil, http.StatusUnauthorized, ""},
			{"a session's socket", "GET", link + "ws", socketOpen, http.StatusUnauthorized, ""},
		} {
			rec := gateCall(way.h, way.addr, way.host, c.method, c.path, "", machineToken, c.header)
			if rec.Code != c.want {
				t.Errorf("%s: %s: %d %s; want %d", way.name, c.what, rec.Code, rec.Body, c.want)
				continue
			}
			if c.next != "" {
				if loc := rec.Header().Get("Location"); loc != "/pair?next="+url.QueryEscape(c.next) {
					t.Errorf("%s: %s went to %q; want the pairing page, going on to %s", way.name, c.what, loc, c.next)
				}
			} else if !strings.Contains(rec.Body.String(), notPairedError) {
				t.Errorf("%s: %s: %s; want %q", way.name, c.what, rec.Body, notPairedError)
			}
			if strings.Contains(rec.Body.String(), "child-secret") {
				t.Errorf("%s: %s reached the session", way.name, c.what)
			}
		}

		if rec := gateCall(way.h, way.addr, way.host, "GET", "/api/version", ""); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"pairing":true`) {
			t.Errorf("%s: the version: %d %s", way.name, rec.Code, rec.Body)
		}
		rec := gateCall(way.h, way.addr, way.host, "GET", "/pair?next=%2F", "", pageLoad)
		if rec.Code != http.StatusOK || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/html") {
			t.Errorf("%s: the pairing page: %d %s", way.name, rec.Code, rec.Body)
		}
		for _, ref := range pageRefPattern.FindAllStringSubmatch(rec.Body.String(), -1) {
			if got := gateCall(way.h, way.addr, way.host, "GET", ref[1], ""); got.Code != http.StatusOK {
				t.Errorf("%s: the pairing page's %s: %d", way.name, ref[1], got.Code)
			}
		}
		if rec := gateCall(way.h, way.addr, way.host, "POST", "/api/pair", `{"code":"AAAAAAAA"}`); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), badCodeError) {
			t.Errorf("%s: redeeming a wrong code: %d %s; want %s", way.name, rec.Code, rec.Body, badCodeError)
		}
	}
	// A page load framed by an older desktop app goes to a pairing page it may
	// frame, which says what to do.
	rec := gateCall(h, lanPhone, "192.168.1.5:3939", "GET", "/?embed=1", "", pageLoad)
	if loc := rec.Header().Get("Location"); rec.Code != http.StatusSeeOther || loc != "/pair?embed=1&next="+url.QueryEscape("/?embed=1") {
		t.Errorf("a framed page load: %d to %q; want the framed pairing page", rec.Code, loc)
	}
	rec = gateCall(h, lanPhone, "192.168.1.5:3939", "GET", "/pair?embed=1&next=%2F", "", pageLoad)
	if csp := rec.Header().Get("Content-Security-Policy"); rec.Code != http.StatusOK || !strings.Contains(csp, embedFrameAncestors) {
		t.Errorf("the framed pairing page: %d, CSP %q", rec.Code, csp)
	}
}

// TestLocalCallersNeedNoPairing: a caller on this machine is never asked for
// a credential, and is never put to the checkers — a credential it carries,
// good or bad, changes nothing. Its page carries the machine's own token.
func TestLocalCallersNeedNoPairing(t *testing.T) {
	_, h := gateServer(t)
	const local, host = "127.0.0.1:50000", "127.0.0.1:3939"
	for _, extra := range []http.Header{nil, bearer(deviceCredentialPrefix + "forged_secret"), deviceCookie("jdv1_forged_secret")} {
		if got := tokenOf(t, gateCall(h, local, host, "GET", "/", "", pageLoad, extra)); got != testToken {
			t.Errorf("with %v, the page's token is %q; want the machine's", extra, got)
		}
		if rec := gateCall(h, local, host, "GET", "/api/server/sessions", "", machineToken, extra); rec.Code != http.StatusOK {
			t.Errorf("with %v, the control API: %d %s", extra, rec.Code, rec.Body)
		}
		rec := gateCall(h, local, host, "GET", projectLink("/p"), "", extra)
		if rec.Code != http.StatusOK || forwardedCaller(t, rec.Body.String()) != nil || strings.Contains(rec.Body.String(), "child-secret") {
			t.Errorf("with %v, the session: %d %s; want it reached, untagged", extra, rec.Code, rec.Body)
		}
	}
	if rec := gateCall(h, local, host, "GET", "/pair?next=%2Fp%2Fabc%2F", "", pageLoad); rec.Code != http.StatusOK {
		t.Errorf("the pairing page on this machine: %d", rec.Code)
	}
}

// TestRemoteCallersNeverHoldTheMachineToken: a paired device's sessions page
// carries a grant of its own, never the machine's token, and the control API
// takes the grant from it and refuses it the machine's token. Each page load
// gets a fresh grant. A grant alone, with no credential behind it, reaches
// the control API but cannot pair another device.
func TestRemoteCallersNeverHoldTheMachineToken(t *testing.T) {
	_, h := gateServer(t)
	const host = "192.168.1.5:3939"
	cred := pairDevice(t, h, lanPhone)
	cookie := deviceCookie(cred)

	grant := tokenOf(t, gateCall(h, lanPhone, host, "GET", "/", "", pageLoad, cookie))
	if grant == "" || grant == testToken {
		t.Fatalf("the paired device's page carries %q; want a grant of its own", grant)
	}
	if again := tokenOf(t, gateCall(h, lanPhone, host, "GET", "/", "", pageLoad, cookie)); again == grant {
		t.Error("two page loads share a grant")
	}
	withGrant := http.Header{TokenHeader: {grant}}
	if rec := gateCall(h, lanPhone, host, "GET", "/api/server/sessions", "", cookie, withGrant); rec.Code != http.StatusOK {
		t.Errorf("the control API with the grant: %d %s", rec.Code, rec.Body)
	}
	if rec := gateCall(h, lanPhone, host, "GET", "/api/server/sessions", "", cookie, machineToken); rec.Code != http.StatusUnauthorized {
		t.Errorf("the control API from the paired device with the machine's token: %d; want 401", rec.Code)
	}
	if rec := gateCall(h, lanPhone, host, "GET", "/api/server/sessions", "", cookie); rec.Code != http.StatusUnauthorized {
		t.Errorf("the control API on the cookie alone: %d; want 401", rec.Code)
	}
	if rec := gateCall(h, lanPhone, host, "POST", "/api/server/pairing", `{"next":"/"}`, cookie, withGrant); rec.Code != http.StatusOK {
		t.Errorf("minting with the grant and the cookie: %d %s", rec.Code, rec.Body)
	}

	if rec := gateCall(h, lanLaptop, host, "GET", "/api/server/sessions", "", withGrant); rec.Code != http.StatusOK {
		t.Errorf("the control API on the grant alone: %d %s", rec.Code, rec.Body)
	}
	if rec := gateCall(h, lanLaptop, host, "POST", "/api/server/pairing", `{"next":"/"}`, withGrant); rec.Code != http.StatusForbidden {
		t.Errorf("minting on the grant alone: %d %s; want 403", rec.Code, rec.Body)
	}
	if rec := gateCall(h, lanLaptop, host, "GET", "/", "", pageLoad, withGrant); rec.Code != http.StatusSeeOther {
		t.Errorf("a page load on the grant alone: %d; want the pairing page", rec.Code)
	}
}

// openSocket opens a WebSocket to the session at path through h, served from
// addr, with header, and returns the connection once the child has switched.
func openSocket(t *testing.T, h http.Handler, addr, path string, header http.Header) net.Conn {
	t.Helper()
	front := httptest.NewServer(asCaller(addr, h))
	t.Cleanup(front.Close)
	conn, err := net.Dial("tcp", front.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	req, _ := http.NewRequest("GET", front.URL+path, nil)
	req.Header = socketOpen.Clone()
	for k, v := range header {
		req.Header[k] = v
	}
	if err := req.Write(conn); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		t.Fatalf("open the socket: %v", err)
	}
	// A switch has no body; the connection is the socket.
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("open the socket: %s", resp.Status)
	}
	return conn
}

// ended is whether conn is closed within a while, as a revoked one must be.
func ended(conn net.Conn) bool {
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	_, err := io.ReadAll(conn)
	return err == nil || !isTimeout(err)
}

// TestRevokingADeviceEndsItsConnections: removing a paired device ends what it
// holds open — its sockets to a session, its events stream — and its next
// request fails the gate whatever its pages hold. Another device's stay open.
// A device forgets itself too (POST /pair/forget), with the same effect, which
// a caller with no credential cannot do.
func TestRevokingADeviceEndsItsConnections(t *testing.T) {
	s, _ := gateServer(t)
	// A child whose sockets stay open until the proxy ends them.
	held := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		conn, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		_ = rw.Flush()
		_, _ = io.Copy(io.Discard, conn)
	}))
	t.Cleanup(held.Close)
	sess, _ := s.reg.reserve("/q")
	s.reg.setRunning(sess.ID, &child{addr: strings.TrimPrefix(held.URL, "http://"), ingressSecret: "child-secret"}, 1)
	h := s.routes()
	const host = "192.168.1.5:3939"

	phone := pairDevice(t, h, lanPhone)
	laptop := pairDevice(t, h, lanLaptop)
	phoneID, _, _ := parseDeviceCredential(phone)
	grant := tokenOf(t, gateCall(h, lanPhone, host, "GET", "/", "", pageLoad, deviceCookie(phone)))

	phoneSocket := openSocket(t, h, lanPhone, projectLink("/q")+"ws", deviceCookie(phone))
	laptopSocket := openSocket(t, h, lanLaptop, projectLink("/q")+"ws", bearer(laptop))
	front := httptest.NewServer(asCaller(lanPhone, h))
	t.Cleanup(front.Close)
	req, _ := http.NewRequestWithContext(t.Context(), "GET", front.URL+"/api/server/events", nil)
	req.Header = deviceCookie(phone)
	req.Header.Set(TokenHeader, grant)
	events, err := http.DefaultClient.Do(req)
	if err != nil || events.StatusCode != http.StatusOK {
		t.Fatalf("the phone's events stream: %v %v", events, err)
	}
	defer func() { _ = events.Body.Close() }()
	if _, err := bufio.NewReader(events.Body).ReadString('\n'); err != nil {
		t.Fatalf("the phone's events stream sent nothing: %v", err)
	}

	if rec := call(h, "", "DELETE", "/api/server/devices/"+phoneID, "", true, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("remove the phone: %d %s", rec.Code, rec.Body)
	}
	if !ended(phoneSocket) {
		t.Error("the removed phone's socket stayed open")
	}
	_ = events.Body.Close()
	_ = laptopSocket.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, err := laptopSocket.Read(make([]byte, 1)); err == nil || !isTimeout(err) {
		t.Errorf("the laptop's socket ended with the phone's: %v", err)
	}
	if rec := gateCall(h, lanPhone, host, "GET", "/api/server/sessions", "", deviceCookie(phone), http.Header{TokenHeader: {grant}}); rec.Code != http.StatusUnauthorized {
		t.Errorf("the removed phone's grant: %d; want 401", rec.Code)
	}
	if rec := gateCall(h, lanPhone, host, "GET", "/", "", pageLoad, deviceCookie(phone)); rec.Code != http.StatusSeeOther {
		t.Errorf("the removed phone's page load: %d; want the pairing page", rec.Code)
	}

	if rec := gateCall(h, lanPhone, host, "POST", "/pair/forget", ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("forgetting with no credential: %d; want 401", rec.Code)
	}
	rec := gateCall(h, lanLaptop, host, "POST", "/pair/forget", "", bearer(laptop))
	cleared := rec.Result().Cookies()
	if rec.Code != http.StatusNoContent || len(cleared) != 1 || cleared[0].MaxAge >= 0 || cleared[0].Name != deviceCookieName(testMachineID) {
		t.Errorf("the laptop forgets itself: %d, cookies %v; want 204 and its cookie cleared", rec.Code, cleared)
	}
	_ = laptopSocket.SetReadDeadline(time.Time{})
	if !ended(laptopSocket) {
		t.Error("the laptop's socket stayed open once it forgot itself")
	}
	if len(listDevices(t, h)) != 0 {
		t.Errorf("devices after both went: %+v", listDevices(t, h))
	}
}

// isTimeout is whether err is a read that ran out of time.
func isTimeout(err error) bool {
	ne, ok := err.(net.Error)
	return ok && ne.Timeout()
}

// TestPairedDevicesAreNamedToTheSession: a paired device reaches a session,
// by its cookie or its Bearer credential, named to the child as the owner
// through that device — under its name as it stands.
func TestPairedDevicesAreNamedToTheSession(t *testing.T) {
	_, h := gateServer(t)
	const host = "192.168.1.5:3939"
	cred := pairDevice(t, h, lanPhone)
	id, _, _ := parseDeviceCredential(cred)
	for _, carried := range []http.Header{deviceCookie(cred), bearer(cred)} {
		rec := gateCall(h, lanPhone, host, "GET", projectLink("/p"), "", carried)
		who := forwardedCaller(t, rec.Body.String())
		if rec.Code != http.StatusOK || who == nil || who.Principal.Kind != remoteauth.Owner ||
			who.Credential != (remoteauth.Credential{ID: id, Kind: remoteauth.Device, Name: "iPhone · Safari"}) {
			t.Errorf("the session by %v: %d %s; want the phone named", carried, rec.Code, rec.Body)
		}
	}
	if rec := call(h, "", "PUT", "/api/server/devices/"+id, `{"name":"Jules's iPhone"}`, true, nil); rec.Code != http.StatusOK {
		t.Fatalf("rename: %d %s", rec.Code, rec.Body)
	}
	rec := gateCall(h, lanPhone, host, "GET", projectLink("/p"), "", bearer(cred))
	if who := forwardedCaller(t, rec.Body.String()); who == nil || who.Name() != "Jules's iPhone" {
		t.Errorf("the session once renamed: %s; want the new name", rec.Body)
	}
}

// TestPreviewsPassTheGateOnTheirOwnSecret: a previewed app's requests — framed
// sandboxed, so cookie-less and from Origin null, its socket among them —
// reach the session from a remote caller with no credential, tagged as
// remote, for the child's own preview secret to decide.
func TestPreviewsPassTheGateOnTheirOwnSecret(t *testing.T) {
	_, h := gateServer(t)
	const host = "192.168.1.5:3939"
	preview := projectLink("/p") + "preview/some-secret/5173/"
	for _, c := range []struct {
		what   string
		header http.Header
	}{
		{"a page", pageLoad},
		{"a module", http.Header{"Origin": {"null"}, "Sec-Fetch-Dest": {"script"}}},
		{"a socket", socketOpen},
	} {
		rec := gateCall(h, lanPhone, host, "GET", preview+"src/main.js", "", c.header)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"secret":"child-secret"`) ||
			!strings.Contains(rec.Body.String(), `"kind":"`+ingress.KindLAN+`"`) {
			t.Errorf("%s of the preview: %d %s; want it at the child, tagged remote", c.what, rec.Code, rec.Body)
		}
		if forwardedCaller(t, rec.Body.String()) != nil {
			t.Errorf("%s of the preview named a caller: %s", c.what, rec.Body)
		}
	}
	// What is not a preview is not let through by looking like one.
	for _, path := range []string{projectLink("/p") + "previews/x", projectLink("/p") + "api/preview/x", "/preview/x/"} {
		if rec := gateCall(h, lanPhone, host, "GET", path, "", pageLoad); rec.Code != http.StatusSeeOther {
			t.Errorf("%s: %d; want the pairing page", path, rec.Code)
		}
	}
}

// TestAPairedDeviceAddsADeviceFromAnyPage: a paired device mints a code on its
// own credential with POST /pair/new, from a page that holds no grant (a
// session's Settings), and the device the code pairs is added by it. A caller
// with no credential gets nothing.
func TestAPairedDeviceAddsADeviceFromAnyPage(t *testing.T) {
	_, h := gateServer(t)
	host := "192.168.1.5:3939"
	phone := pairDevice(t, h, lanPhone)
	if rec := gateCall(h, lanLaptop, host, "POST", "/pair/new", `{"next":"/"}`); rec.Code != http.StatusUnauthorized {
		t.Errorf("minting with no credential: %d %s; want 401", rec.Code, rec.Body)
	}
	rec := gateCall(h, lanPhone, host, "POST", "/pair/new", `{"next":"/p/abc/"}`, deviceCookie(phone))
	var got mintedCode
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Code == "" {
		t.Fatalf("the phone mints on its cookie: %d %s", rec.Code, rec.Body)
	}
	if r := redeem(h, lanLaptop, got.Code, false); r.Code != http.StatusCreated {
		t.Fatalf("redeeming the phone's code: %d %s", r.Code, r.Body)
	}
	phoneID, _, _ := parseDeviceCredential(phone)
	devices := listDevices(t, h)
	if len(devices) != 2 || devices[1].AddedBy != phoneID {
		t.Errorf("devices: %+v; want the second added by the phone (%s)", devices, phoneID)
	}
}

// TestTheSessionsPageNamesItsRemoteViewer: a sessions page loaded off this
// machine says who it was loaded by — the credential's kind and name — so it
// can show that device its own row; one loaded here names no one.
func TestTheSessionsPageNamesItsRemoteViewer(t *testing.T) {
	_, h := gateServer(t)
	phone := pairDevice(t, h, lanPhone)
	rec := gateCall(h, lanPhone, "192.168.1.5:3939", "GET", "/", "", pageLoad, deviceCookie(phone))
	if rec.Code != http.StatusOK {
		t.Fatalf("the phone's sessions page: %d %s", rec.Code, rec.Body)
	}
	you, _ := decodePageConfig(t, rec.Body.String())["you"].(map[string]any)
	phoneID, _, _ := parseDeviceCredential(phone)
	if you["kind"] != "device" || you["id"] != phoneID || you["name"] != "iPhone · Safari" {
		t.Errorf("the phone's page names %v; want the device, its id and name", you)
	}
	rec = gateCall(h, "127.0.0.1:50000", "127.0.0.1:3939", "GET", "/", "", pageLoad)
	if you, ok := decodePageConfig(t, rec.Body.String())["you"]; ok {
		t.Errorf("a page loaded on this machine names %v", you)
	}
}
