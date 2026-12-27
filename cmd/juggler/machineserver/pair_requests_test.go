//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/tunnel"
)

// askedRequest is POST /api/pair/requests's answer.
type askedRequest struct {
	ID        string    `json:"id"`
	Secret    string    `json:"secret"`
	Number    string    `json:"number"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// requestState is GET /api/pair/requests/{id}'s answer.
type requestState struct {
	State string `json:"state"`
	Code  string `json:"code"`
	Next  string `json:"next"`
}

// listedRequest is a request as the owner's list shows it.
type listedRequest struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Addr   string `json:"addr"`
	Via    string `json:"via"`
	Number string `json:"number"`
}

// askToConnect sends a pairing request from addr, named name.
func askToConnect(t *testing.T, h http.Handler, addr, name, next string) (int, askedRequest) {
	t.Helper()
	rec := call(h, addr, "POST", "/api/pair/requests", fmt.Sprintf(`{"name":%q,"next":%q}`, name, next), false, nil)
	var got askedRequest
	if rec.Code == http.StatusCreated {
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("ask: %s: %v", rec.Body, err)
		}
	}
	return rec.Code, got
}

// pollRequest asks how request id is going, from addr, with secret.
func pollRequest(t *testing.T, h http.Handler, addr, id, secret string) (int, requestState) {
	t.Helper()
	rec := call(h, addr, "GET", "/api/pair/requests/"+id, "", false, http.Header{requestSecretHeader: {secret}})
	var got requestState
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	return rec.Code, got
}

// listRequests is the requests waiting, as this machine lists them.
func listRequests(t *testing.T, h http.Handler) []listedRequest {
	t.Helper()
	rec := call(h, "", "GET", "/api/server/pair-requests", "", true, nil)
	var got struct {
		Requests []listedRequest `json:"requests"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil {
		t.Fatalf("list requests: %d %s", rec.Code, rec.Body)
	}
	return got.Requests
}

// approve approves request id with number, from addr ("" for this machine),
// on cred when set.
func approve(h http.Handler, addr, cred, id, number string) *httptest.ResponseRecorder {
	var header http.Header
	if cred != "" {
		header = http.Header{"Authorization": {"Bearer " + cred}}
	}
	return call(h, addr, "POST", "/api/server/pair-requests/approve", fmt.Sprintf(`{"id":%q,"number":%q}`, id, number), addr == "", header)
}

// otherNumber is a two-digit number that is not n.
func otherNumber(n string) string {
	v, _ := strconv.Atoi(n)
	return strconv.Itoa(10 + (v-10+1)%90)
}

// TestAPairingRequestNeedsTheOwnersApproval: an unpaired device asks to
// connect and is told a two-digit number; until the owner approves, its
// request is pending and it holds nothing. Approved, its own poll hands it a
// code that pairs it through POST /api/pair, going on to where it asked, and
// added by whoever approved. A declined request says so.
func TestAPairingRequestNeedsTheOwnersApproval(t *testing.T) {
	_, h, _ := pairingServer(t)
	code, asked := askToConnect(t, h, lanLaptop, "PC-DOWNSTAIRS", "/p/abc/")
	if code != http.StatusCreated || asked.ID == "" || asked.Secret == "" || len(asked.Number) != 2 {
		t.Fatalf("ask: %d %+v", code, asked)
	}
	if code, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret); code != http.StatusOK || st.State != "pending" || st.Code != "" {
		t.Fatalf("poll before approval: %d %+v", code, st)
	}
	listed := listRequests(t, h)
	if len(listed) != 1 || listed[0].Name != "PC-DOWNSTAIRS" || listed[0].Addr != "192.168.1.21" || listed[0].Via != "lan" {
		t.Fatalf("listed: %+v", listed)
	}
	if rec := approve(h, "", "", asked.ID, asked.Number); rec.Code != http.StatusOK {
		t.Fatalf("approve: %d %s", rec.Code, rec.Body)
	}
	_, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret)
	if st.State != "approved" || st.Code == "" || st.Next != "/p/abc/" {
		t.Fatalf("poll after approval: %+v", st)
	}
	if rec := redeem(h, lanLaptop, st.Code, true); rec.Code != http.StatusCreated {
		t.Fatalf("redeeming the approved code: %d %s", rec.Code, rec.Body)
	}
	if got := listRequests(t, h); len(got) != 0 {
		t.Errorf("requests after approval: %+v; want none waiting", got)
	}

	_, again := askToConnect(t, h, lanPhone, "Phone", "/")
	if rec := call(h, "", "POST", "/api/server/pair-requests/decline", fmt.Sprintf(`{"id":%q}`, again.ID), true, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("decline: %d %s", rec.Code, rec.Body)
	}
	if _, st := pollRequest(t, h, lanPhone, again.ID, again.Secret); st.State != "declined" || st.Code != "" {
		t.Errorf("poll after declining: %+v", st)
	}
}

// TestApprovingNeedsTheNumberTheDeviceShows: approving a request takes the
// number its device shows, which the owner's list never gives. A wrong
// number declines it. By number alone (the CLI), the request showing it is
// approved; a number no request shows approves and declines nothing.
func TestApprovingNeedsTheNumberTheDeviceShows(t *testing.T) {
	_, h, _ := pairingServer(t)
	_, asked := askToConnect(t, h, lanLaptop, "PC", "/")
	if listed := listRequests(t, h); len(listed) != 1 || listed[0].Number != "" {
		t.Fatalf("the owner's list gives the number: %+v", listed)
	}
	if rec := approve(h, "", "", asked.ID, otherNumber(asked.Number)); rec.Code != http.StatusBadRequest {
		t.Fatalf("approving with the wrong number: %d %s; want 400", rec.Code, rec.Body)
	}
	if _, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret); st.State != "declined" {
		t.Errorf("after a wrong number: %+v; want declined", st)
	}

	_, asked = askToConnect(t, h, lanLaptop, "PC", "/")
	_, other := askToConnect(t, h, lanPhone, "Phone", "/")
	none := "10"
	for none == asked.Number || none == other.Number {
		none = otherNumber(none)
	}
	byNumber := func(n string) int {
		return call(h, "", "POST", "/api/server/pair-requests/approve", fmt.Sprintf(`{"number":%q}`, n), true, nil).Code
	}
	if code := byNumber(none); code != http.StatusNotFound {
		t.Errorf("a number no request shows: %d; want 404", code)
	}
	if got := listRequests(t, h); len(got) != 2 {
		t.Errorf("after a number no request shows: %+v; want both still waiting", got)
	}
	if code := byNumber(asked.Number); code != http.StatusOK {
		t.Fatalf("approving by number: %d", code)
	}
	if _, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret); st.State != "approved" {
		t.Errorf("the request showing that number: %+v", st)
	}
	if _, st := pollRequest(t, h, lanPhone, other.ID, other.Secret); st.State != "pending" {
		t.Errorf("the other request: %+v; want it still pending", st)
	}
}

// TestOnlyTheOwnerApprovesRequests: this machine and a paired device approve
// requests (a paired device also on its own credential, from a session's
// page); an unpaired caller and a bare grant do not, and never see the list.
func TestOnlyTheOwnerApprovesRequests(t *testing.T) {
	s, h, _ := pairingServer(t)
	phone := pairDevice(t, h, lanPhone)

	_, asked := askToConnect(t, h, lanLaptop, "PC", "/")
	if rec := approve(h, "192.168.1.30:1000", "", asked.ID, asked.Number); rec.Code != http.StatusUnauthorized {
		t.Errorf("an unpaired caller approves: %d %s; want 401", rec.Code, rec.Body)
	}
	id, _, _ := parseDeviceCredential(phone)
	grant := s.mintGrant(id)
	if rec := call(h, lanLaptop, "GET", "/api/server/pair-requests", "", false, http.Header{TokenHeader: {grant}}); rec.Code != http.StatusForbidden {
		t.Errorf("a bare grant lists requests: %d %s; want 403", rec.Code, rec.Body)
	}
	rec := call(h, lanLaptop, "POST", "/api/server/pair-requests/approve", fmt.Sprintf(`{"id":%q,"number":%q}`, asked.ID, asked.Number), false, http.Header{TokenHeader: {grant}})
	if rec.Code != http.StatusForbidden {
		t.Errorf("a bare grant approves: %d %s; want 403", rec.Code, rec.Body)
	}
	if _, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret); st.State != "pending" {
		t.Fatalf("after refused approvals: %+v; want pending", st)
	}
	if rec := approve(h, lanPhone, phone, asked.ID, asked.Number); rec.Code != http.StatusOK {
		t.Fatalf("a paired device approves: %d %s", rec.Code, rec.Body)
	}
	_, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret)
	if rec := redeem(h, lanLaptop, st.Code, false); rec.Code != http.StatusCreated {
		t.Fatalf("redeem: %d %s", rec.Code, rec.Body)
	}
	if devices := listDevices(t, h); len(devices) != 2 || devices[1].AddedBy != id {
		t.Errorf("devices: %+v; want the PC added by the phone (%s)", devices, id)
	}

	// From a session's page, which holds no grant: on the device's own cookie.
	_, asked = askToConnect(t, h, "192.168.1.40:1000", "Tablet", "/")
	host := "192.168.1.5:3939"
	if rec := gateCall(h, lanPhone, host, "GET", "/pair/requests", "", deviceCookie(phone)); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Tablet") {
		t.Errorf("the phone lists on its cookie: %d %s", rec.Code, rec.Body)
	}
	if rec := gateCall(h, "192.168.1.50:1000", host, "GET", "/pair/requests", ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("an unpaired caller lists: %d; want 401", rec.Code)
	}
	body := fmt.Sprintf(`{"id":%q,"number":%q}`, asked.ID, asked.Number)
	if rec := gateCall(h, lanPhone, host, "POST", "/pair/requests/approve", body, deviceCookie(phone)); rec.Code != http.StatusOK {
		t.Errorf("the phone approves on its cookie: %d %s", rec.Code, rec.Body)
	}
}

// TestOnlyTheRequesterReceivesItsCode: an approved request's code goes only
// to a poll carrying that request's secret; any other poll learns nothing of
// it, not even that it exists. The requester can cancel its own request.
func TestOnlyTheRequesterReceivesItsCode(t *testing.T) {
	_, h, _ := pairingServer(t)
	_, asked := askToConnect(t, h, lanLaptop, "PC", "/")
	approve(h, "", "", asked.ID, asked.Number)
	for _, secret := range []string{"", "wrong", asked.Secret[:len(asked.Secret)-1]} {
		code, st := pollRequest(t, h, lanPhone, asked.ID, secret)
		if code != http.StatusNotFound || st.Code != "" {
			t.Errorf("polled with secret %q: %d %+v; want 404 and no code", secret, code, st)
		}
	}
	if _, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret); st.Code == "" {
		t.Errorf("the requester's own poll: %+v; want its code", st)
	}

	_, mine := askToConnect(t, h, lanPhone, "Phone", "/")
	if rec := call(h, lanPhone, "DELETE", "/api/pair/requests/"+mine.ID, "", false, http.Header{requestSecretHeader: {"wrong"}}); rec.Code != http.StatusNotFound {
		t.Errorf("cancelling without the secret: %d; want 404", rec.Code)
	}
	if rec := call(h, lanPhone, "DELETE", "/api/pair/requests/"+mine.ID, "", false, http.Header{requestSecretHeader: {mine.Secret}}); rec.Code != http.StatusNoContent {
		t.Errorf("cancelling: %d", rec.Code)
	}
	if got := listRequests(t, h); len(got) != 0 {
		t.Errorf("after cancelling: %+v", got)
	}
}

// TestPairingRequestsAreLimitedAndExpire: one request waits per address, a
// newer one replacing it; a few are asked a minute from one address, and a
// few wait in all. A pending request lasts while its requester keeps polling
// it, and ends pairRequestIdle after the last poll, so an abandoned one frees
// its place at once; an approved one lasts as long as its code.
func TestPairingRequestsAreLimitedAndExpire(t *testing.T) {
	_, h, clock := pairingServer(t)
	_, first := askToConnect(t, h, lanLaptop, "PC", "/")
	_, second := askToConnect(t, h, lanLaptop, "PC", "/")
	if code, _ := pollRequest(t, h, lanLaptop, first.ID, first.Secret); code != http.StatusNotFound {
		t.Errorf("the replaced request: %d; want 404", code)
	}
	if got := listRequests(t, h); len(got) != 1 || got[0].ID != second.ID {
		t.Errorf("requests from one address: %+v; want the newer alone", got)
	}
	for i := 2; i < pairRequestsPerAddress; i++ {
		askToConnect(t, h, lanLaptop, "PC", "/")
	}
	if code, _ := askToConnect(t, h, lanLaptop, "PC", "/"); code != http.StatusTooManyRequests {
		t.Errorf("asking past the limit a minute: %d; want 429", code)
	}
	clock.advance(time.Minute)
	if code, _ := askToConnect(t, h, lanLaptop, "PC", "/"); code != http.StatusCreated {
		t.Errorf("asking a minute later: %d", code)
	}

	if pairRequestsWaiting != 16 {
		t.Errorf("%d requests may wait; want 16", pairRequestsWaiting)
	}
	for i := 1; i < pairRequestsWaiting; i++ {
		if code, _ := askToConnect(t, h, fmt.Sprintf("192.168.2.%d:1000", i), "Device", "/"); code != http.StatusCreated {
			t.Fatalf("request %d: %d", i+1, code)
		}
	}
	if code, _ := askToConnect(t, h, "192.168.3.1:1000", "One too many", "/"); code != http.StatusServiceUnavailable {
		t.Errorf("a request past those waiting: %d; want 503", code)
	}
	clock.advance(pairRequestIdle)
	if got := listRequests(t, h); len(got) != 0 {
		t.Errorf("%s after their last poll: %+v; want none", pairRequestIdle, got)
	}

	_, kept := askToConnect(t, h, lanPhone, "Phone", "/")
	for range 20 {
		clock.advance(pairRequestIdle - time.Second)
		if code, st := pollRequest(t, h, lanPhone, kept.ID, kept.Secret); code != http.StatusOK || st.State != "pending" {
			t.Fatalf("a request polled within %s of its last poll: %d %+v; want pending", pairRequestIdle, code, st)
		}
	}
	clock.advance(pairRequestIdle)
	if code, _ := pollRequest(t, h, lanPhone, kept.ID, kept.Secret); code != http.StatusNotFound {
		t.Errorf("a request unpolled for %s: %d; want 404", pairRequestIdle, code)
	}

	_, asked := askToConnect(t, h, lanPhone, "Phone", "/")
	clock.advance(pairRequestIdle - time.Second)
	approve(h, "", "", asked.ID, asked.Number)
	clock.advance(pairingCodeLife - time.Second)
	if _, st := pollRequest(t, h, lanPhone, asked.ID, asked.Secret); st.State != "approved" {
		t.Errorf("an approved request near its code's end: %+v; want approved", st)
	}
	clock.advance(time.Second)
	if code, _ := pollRequest(t, h, lanPhone, asked.ID, asked.Secret); code != http.StatusNotFound {
		t.Errorf("an approved request past its code's end: %d; want 404", code)
	}
}

// TestPairingLimitsGroupIPv6By64: one host makes itself as many IPv6
// addresses in its /64 as it likes, so every pairing limit keys an IPv6
// caller by its /64: one request waits per /64, asks and tries at a code are
// counted per /64. Another /64, and every IPv4 address, is a key of its own.
// A request still shows the whole address it came from.
func TestPairingLimitsGroupIPv6By64(t *testing.T) {
	_, h, _ := pairingServer(t)
	_, a := askToConnect(t, h, "[2001:db8:1:2::a]:1000", "A", "/")
	_, b := askToConnect(t, h, "[2001:db8:1:2:ffff::b]:1000", "B", "/")
	_, c := askToConnect(t, h, "[2001:db8:1:3::c]:1000", "C", "/")
	if code, _ := pollRequest(t, h, "[2001:db8:1:2::a]:1000", a.ID, a.Secret); code != http.StatusNotFound {
		t.Errorf("a request from the same /64 as a newer one: %d; want replaced", code)
	}
	byID := map[string]string{}
	for _, q := range listRequests(t, h) {
		byID[q.ID] = q.Addr
	}
	if len(byID) != 2 || byID[b.ID] != "2001:db8:1:2:ffff::b" || byID[c.ID] == "" {
		t.Errorf("requests by id: %v; want B (shown at its whole address) and C", byID)
	}
	for i := 3; i <= pairRequestsPerAddress; i++ {
		askToConnect(t, h, fmt.Sprintf("[2001:db8:1:2::%x]:1000", i), "More", "/")
	}
	if code, _ := askToConnect(t, h, "[2001:db8:1:2::99]:1000", "Past", "/"); code != http.StatusTooManyRequests {
		t.Errorf("asking past the limit from new addresses in one /64: %d; want 429", code)
	}
	for i := range redeemsPerAddress {
		if rec := redeem(h, fmt.Sprintf("[2001:db8:9:9::%x]:1000", i+1), "WRONGCODE", false); rec.Code != http.StatusBadRequest {
			t.Fatalf("try %d at a code: %d %s; want 400", i+1, rec.Code, rec.Body)
		}
	}
	if rec := redeem(h, "[2001:db8:9:9::77]:1000", "WRONGCODE", false); rec.Code != http.StatusTooManyRequests {
		t.Errorf("a try at a code past the limit, from a new address in the /64: %d; want 429", rec.Code)
	}
	if rec := redeem(h, "[2001:db8:9:a::1]:1000", "WRONGCODE", false); rec.Code != http.StatusBadRequest {
		t.Errorf("a try from another /64: %d; want counted on its own (400)", rec.Code)
	}
	for _, c := range []struct{ in, want string }{
		{"2001:db8:1:2::a", "2001:db8:1:2::/64"},
		{"192.168.1.20", "192.168.1.20"},
		{"::ffff:192.168.1.20", "192.168.1.20"},
		{"link:abc", "link:abc"},
		{"relay:2001:db8::1", "relay:2001:db8::/64"},
	} {
		if got := pairingKey(c.in); got != c.want {
			t.Errorf("pairingKey(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// TestDeclineAllRequests: the owner can turn every waiting request away at
// once; each requester's poll then says declined.
func TestDeclineAllRequests(t *testing.T) {
	_, h, _ := pairingServer(t)
	_, a := askToConnect(t, h, lanLaptop, "PC", "/")
	_, b := askToConnect(t, h, lanPhone, "Phone", "/")
	rec := call(h, "", "POST", "/api/server/pair-requests/decline", `{"all":true}`, true, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"declined":2`) {
		t.Fatalf("decline all: %d %s; want 200 declining 2", rec.Code, rec.Body)
	}
	for _, q := range []struct {
		addr string
		r    askedRequest
	}{{lanLaptop, a}, {lanPhone, b}} {
		if _, st := pollRequest(t, h, q.addr, q.r.ID, q.r.Secret); st.State != "declined" {
			t.Errorf("after declining all: %+v; want declined", st)
		}
	}
	if got := listRequests(t, h); len(got) != 0 {
		t.Errorf("waiting after declining all: %+v", got)
	}
}

// TestTunnelCallersAreLimitedOnTheirOwn: callers through one tunnel are told
// apart for the pairing limits, as LAN callers are by their addresses — each
// data channel's caller by its own link, a relay's by the address its
// forwarder names (the mode's CallerAddrHeader) — so a caller holding the link
// can neither replace another's request to connect nor spend its tries. A data
// channel's caller is shown from no address. The forwarder's word is believed
// only through the forwarder: the same header from a LAN caller names nothing.
func TestTunnelCallersAreLimitedOnTheirOwn(t *testing.T) {
	p := &fakePeer{answer: make(chan struct{})}
	s, local := tunnelServer(t, p)
	withPairing(t, s, newTestClock())
	s.lan.Store(true)
	h := s.routes()
	startTunnel := func(mode tunnel.Mode) {
		t.Helper()
		if code, body := tunnelCall(t, http.DefaultClient, "PUT", local+"/api/server/tunnel", "", fmt.Sprintf(`{"mode":%q}`, mode), nil); code != http.StatusOK {
			t.Fatalf("PUT tunnel %q: %d %s", mode, code, body)
		}
	}
	// send makes one request through c to base as host, with no credential.
	send := func(c *http.Client, base, host, method, path, body string, header http.Header) (int, []byte) {
		t.Helper()
		req, err := http.NewRequest(method, base+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Host = host
		for k, v := range header {
			req.Header[k] = v
		}
		resp, err := c.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, b
	}
	ask := func(c *http.Client, base, host string, header http.Header) askedRequest {
		t.Helper()
		code, body := send(c, base, host, "POST", "/api/pair/requests", `{"name":"Device","next":"/"}`, header)
		var got askedRequest
		if code != http.StatusCreated || json.Unmarshal(body, &got) != nil {
			t.Fatalf("ask: %d %s", code, body)
		}
		return got
	}
	try := func(c *http.Client, base, host string, header http.Header) int {
		t.Helper()
		code, _ := send(c, base, host, "POST", "/api/pair", `{"code":"AAAAAAAA"}`, header)
		return code
	}
	listedAt := func(id string) (listedRequest, bool) {
		for _, q := range listRequests(t, h) {
			if q.ID == id {
				return q, true
			}
		}
		return listedRequest{}, false
	}

	// Two links of one rendezvous tunnel.
	startTunnel(offerMode)
	host := *lastOfferHost.Load()
	links := make([]*http.Client, 2)
	for i := range links {
		p.answer = make(chan struct{})
		if _, err := host.AcceptWebRTCOffer(t.Context(), tunnel.SessionDescription{Type: "offer", SDP: "v=0"}, tunnel.OfferOptions{}, tunnel.Trickle{}); err != nil {
			t.Fatalf("offer %d: %v", i+1, err)
		}
		dial := p.dial
		links[i] = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) }}}
		t.Cleanup(links[i].CloseIdleConnections)
	}
	base := "http://" + s.addr
	first := ask(links[0], base, s.addr, nil)
	second := ask(links[1], base, s.addr, nil)
	for _, q := range []askedRequest{first, second} {
		if got, ok := listedAt(q.ID); !ok || got.Addr != "" {
			t.Errorf("a link's request %s: %+v, listed %v; want it waiting, shown from no address", q.ID, got, ok)
		}
	}
	for i := range redeemsPerAddress {
		if code := try(links[0], base, s.addr, nil); code != http.StatusBadRequest {
			t.Fatalf("the first link's try %d: %d", i+1, code)
		}
	}
	if code := try(links[0], base, s.addr, nil); code != http.StatusTooManyRequests {
		t.Errorf("the first link past its limit: %d; want 429", code)
	}
	if code := try(links[1], base, s.addr, nil); code != http.StatusBadRequest {
		t.Errorf("the second link after the first spent its tries: %d; want 400", code)
	}

	// Two callers of one relay, as its forwarder names them.
	startTunnel("")
	startTunnel(fwdMode)
	relay := &http.Client{}
	t.Cleanup(relay.CloseIdleConnections)
	via := "http://" + lastForward.Load().addr
	from := func(addr string) http.Header { return http.Header{testCallerAddrHeader: {addr}} }
	one := ask(relay, via, fwdHost, from("203.0.113.5"))
	other := ask(relay, via, fwdHost, from("203.0.113.6"))
	for addr, q := range map[string]askedRequest{"203.0.113.5": one, "203.0.113.6": other} {
		if got, ok := listedAt(q.ID); !ok || got.Addr != addr {
			t.Errorf("the relay's caller at %s: %+v, listed %v; want it waiting, shown from its address", addr, got, ok)
		}
	}
	for i := range redeemsPerAddress {
		if code := try(relay, via, fwdHost, from("203.0.113.5")); code != http.StatusBadRequest {
			t.Fatalf("the relay's first caller's try %d: %d", i+1, code)
		}
	}
	if code := try(relay, via, fwdHost, from("203.0.113.5")); code != http.StatusTooManyRequests {
		t.Errorf("the relay's first caller past its limit: %d; want 429", code)
	}
	if code := try(relay, via, fwdHost, from("203.0.113.6")); code != http.StatusBadRequest {
		t.Errorf("the relay's other caller: %d; want 400", code)
	}

	rec := call(h, lanLaptop, "POST", "/api/pair/requests", `{"name":"PC","next":"/"}`, false, from("203.0.113.9"))
	var lan askedRequest
	if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &lan) != nil {
		t.Fatalf("ask from the LAN: %d %s", rec.Code, rec.Body)
	}
	if got, _ := listedAt(lan.ID); got.Addr != "192.168.1.21" {
		t.Errorf("a LAN caller naming another address: shown from %q; want its own", got.Addr)
	}
}

// TestPairingRequestsReachOnlyTheOwnersEvents: the sessions events of this
// machine and of a paired device carry the requests waiting; those of a bare
// grant do not.
func TestPairingRequestsReachOnlyTheOwnersEvents(t *testing.T) {
	s, h, _ := pairingServer(t)
	phone := pairDevice(t, h, lanPhone)
	askToConnect(t, h, lanLaptop, "PC-DOWNSTAIRS", "/")

	local := httptest.NewRequest("GET", "/api/server/events", nil)
	local.RemoteAddr = "127.0.0.1:50000"
	if got := s.sessionsEvent(local, ""); got.PairRequests == nil || len(*got.PairRequests) != 1 || (*got.PairRequests)[0].Name != "PC-DOWNSTAIRS" {
		t.Errorf("this machine's events: %+v", got.PairRequests)
	}
	var owner, bare eventsPayload
	h = s.authGate(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			owner = s.sessionsEvent(r, "")
		} else {
			bare = s.sessionsEvent(r, "")
		}
	}))
	call(h, lanPhone, "GET", "/api/server/events", "", false, bearer(phone))
	id, _, _ := parseDeviceCredential(phone)
	call(h, lanLaptop, "GET", "/api/server/events", "", false, http.Header{TokenHeader: {s.mintGrant(id)}})
	if owner.PairRequests == nil || len(*owner.PairRequests) != 1 {
		t.Errorf("a paired device's events: %+v", owner.PairRequests)
	}
	if bare.PairRequests != nil {
		t.Errorf("a bare grant's events: %+v; want none", *bare.PairRequests)
	}
	// The owner is told when none wait, so its page clears them.
	if data, _ := json.Marshal(s.sessionsEvent(local, "")); !strings.Contains(string(data), `"pairRequests":[{`) {
		t.Errorf("this machine's event: %s", data)
	}
	call(s.routes(), "", "POST", "/api/server/pair-requests/decline", fmt.Sprintf(`{"id":%q}`, (*owner.PairRequests)[0].ID), true, nil)
	if data, _ := json.Marshal(s.sessionsEvent(local, "")); !strings.Contains(string(data), `"pairRequests":[]`) {
		t.Errorf("this machine's event with none waiting: %s; want an empty list", data)
	}
}

// TestServerApproveCommand: `juggler server requests` lists the requests
// waiting, without their numbers, and `juggler server approve <number>`
// approves the one whose device shows it.
func TestServerApproveCommand(t *testing.T) {
	s, _ := cliServer(t)
	withPairing(t, s, newTestClock())
	s.lan.Store(true)
	h := s.routes()
	_, asked := askToConnect(t, h, lanLaptop, "PC-DOWNSTAIRS", "/")

	code, out, _ := runCLI(t, RunServerCommand, "requests")
	// The number is two digits, which the address and the age may contain, so
	// it is looked for as a field of its own.
	if code != 0 || !strings.Contains(out, "PC-DOWNSTAIRS") || !strings.Contains(out, "192.168.1.21") || slices.Contains(strings.Fields(out), asked.Number) {
		t.Errorf("server requests: exit %d\n%s\n(want the request, without its number %s)", code, out, asked.Number)
	}
	if code, _, errOut := runCLI(t, RunServerCommand, "approve", otherNumber(asked.Number)); code != 1 || errOut == "" {
		t.Errorf("approve with a number no device shows: exit %d, %q", code, errOut)
	}
	code, out, errOut := runCLI(t, RunServerCommand, "approve", asked.Number)
	if code != 0 || !strings.Contains(out, "PC-DOWNSTAIRS") {
		t.Fatalf("server approve: exit %d, %q %q", code, out, errOut)
	}
	if _, st := pollRequest(t, h, lanLaptop, asked.ID, asked.Secret); st.State != "approved" {
		t.Errorf("after server approve: %+v", st)
	}
	if code, out, _ := runCLI(t, RunServerCommand, "requests"); code != 0 || !strings.Contains(out, "No device is asking") {
		t.Errorf("server requests with none: exit %d, %q", code, out)
	}
}
