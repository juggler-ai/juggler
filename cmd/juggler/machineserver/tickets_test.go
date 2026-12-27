//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// ticketHost is the address a desktop app on another computer reaches this
// server at, over the LAN.
const ticketHost = "192.168.1.5:3939"

// mintTicket asks h for a ticket from addr with header, and returns the status
// and the ticket.
func mintTicket(t *testing.T, h http.Handler, addr string, header http.Header) (int, string) {
	t.Helper()
	rec := gateCall(h, addr, ticketHost, "POST", "/api/pair/ticket", "", header)
	var got struct {
		Ticket    string    `json:"ticket"`
		ExpiresAt time.Time `json:"expiresAt"`
	}
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Ticket == "" || got.ExpiresAt.IsZero() {
			t.Fatalf("a ticket: %s (%v); want one, and until when", rec.Body, err)
		}
	}
	return rec.Code, got.Ticket
}

// framedLoad loads the sessions page framed, on ticket, from addr.
func framedLoad(h http.Handler, addr, ticket string) *httptest.ResponseRecorder {
	return gateCall(h, addr, ticketHost, "GET", "/?embed=1&external=1&ticket="+url.QueryEscape(ticket), "", pageLoad)
}

// TestTicketsAreSingleUseAndShortLived: a desktop app holding a device's
// credential mints a ticket for one page load with POST /api/pair/ticket. A
// caller with no credential gets none, nor does one on this machine, which
// needs none. A ticket opens one page load, once, within a minute of being
// minted, and stops working when its device is removed.
func TestTicketsAreSingleUseAndShortLived(t *testing.T) {
	s, h := gateServer(t)
	clock := newTestClock()
	s.now = clock.now
	cred := pairDevice(t, h, lanLaptop)

	if code, _ := mintTicket(t, h, lanPhone, nil); code != http.StatusUnauthorized {
		t.Errorf("a ticket with no credential: %d; want 401", code)
	}
	if code, _ := mintTicket(t, h, "127.0.0.1:50000", machineToken); code != http.StatusForbidden {
		t.Errorf("a ticket on this machine: %d; want 403", code)
	}

	code, ticket := mintTicket(t, h, lanLaptop, bearer(cred))
	if code != http.StatusOK {
		t.Fatalf("a ticket on the device's credential: %d", code)
	}
	if _, again := mintTicket(t, h, lanLaptop, bearer(cred)); again == ticket {
		t.Error("two tickets are the same")
	}
	if rec := framedLoad(h, lanLaptop, ticket); rec.Code != http.StatusOK {
		t.Fatalf("the page on a fresh ticket: %d %s", rec.Code, rec.Body)
	}
	if rec := framedLoad(h, lanLaptop, ticket); rec.Code != http.StatusSeeOther {
		t.Errorf("the page on a spent ticket: %d; want the pairing page", rec.Code)
	}

	_, stale := mintTicket(t, h, lanLaptop, bearer(cred))
	clock.advance(ticketLife + time.Second)
	if rec := framedLoad(h, lanLaptop, stale); rec.Code != http.StatusSeeOther {
		t.Errorf("the page on a ticket past its minute: %d; want the pairing page", rec.Code)
	}

	_, onSession := mintTicket(t, h, lanLaptop, bearer(cred))
	if rec := gateCall(h, lanLaptop, ticketHost, "GET", projectLink("/p")+"?ticket="+onSession, "", pageLoad); rec.Code != http.StatusSeeOther {
		t.Errorf("a session's page on a ticket: %d; want the pairing page — a ticket opens the sessions page alone", rec.Code)
	}

	_, removed := mintTicket(t, h, lanLaptop, bearer(cred))
	id, _, _ := parseDeviceCredential(cred)
	if rec := gateCall(h, "127.0.0.1:50000", "127.0.0.1:3939", "DELETE", "/api/server/devices/"+id, "", machineToken); rec.Code != http.StatusNoContent {
		t.Fatalf("removing the device: %d %s", rec.Code, rec.Body)
	}
	if rec := framedLoad(h, lanLaptop, removed); rec.Code != http.StatusSeeOther {
		t.Errorf("the page on a removed device's ticket: %d; want the pairing page", rec.Code)
	}
}

// TestATicketOpensTheFramedPageWithAGrant: the framed sessions page a ticket
// opens carries a grant — never the machine's token — which its calls to the
// control API go on, with no cookie beside it, and which the device's removal
// takes back. It may be framed by the app's own page, and names no viewer: a
// grant alone cannot pair or forget a device.
func TestATicketOpensTheFramedPageWithAGrant(t *testing.T) {
	_, h := gateServer(t)
	cred := pairDevice(t, h, lanLaptop)
	_, ticket := mintTicket(t, h, lanLaptop, bearer(cred))

	rec := framedLoad(h, lanLaptop, ticket)
	grant := tokenOf(t, rec)
	if grant == "" || grant == testToken {
		t.Fatalf("the framed page carries %q; want a grant of its own", grant)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, embedFrameAncestors) {
		t.Errorf("the framed page's CSP %q; want it framable by the app's page", csp)
	}
	if you, ok := decodePageConfig(t, rec.Body.String())["you"]; ok {
		t.Errorf("the framed page names %v; want no viewer", you)
	}
	if rec := gateCall(h, lanLaptop, ticketHost, "GET", "/api/server/sessions", "", http.Header{TokenHeader: {grant}}); rec.Code != http.StatusOK {
		t.Errorf("the control API on the framed page's grant: %d %s", rec.Code, rec.Body)
	}

	id, _, _ := parseDeviceCredential(cred)
	if rec := gateCall(h, "127.0.0.1:50000", "127.0.0.1:3939", "DELETE", "/api/server/devices/"+id, "", machineToken); rec.Code != http.StatusNoContent {
		t.Fatalf("removing the device: %d %s", rec.Code, rec.Body)
	}
	if rec := gateCall(h, lanLaptop, ticketHost, "GET", "/api/server/sessions", "", http.Header{TokenHeader: {grant}}); rec.Code != http.StatusUnauthorized {
		t.Errorf("the control API on a removed device's grant: %d; want 401", rec.Code)
	}
}

// TestABoundTicketWorksOnlyWhereItWasMinted: a ticket minted with ?bind=1 (a
// device moving itself onto the server's .local name) is spent only by a call
// from the address that minted it, so whoever answers for the name in its
// place and is handed the ticket cannot use it here: not at /pair/enter, not
// on the sessions page.
func TestABoundTicketWorksOnlyWhereItWasMinted(t *testing.T) {
	_, h := gateServer(t)
	cred := pairDevice(t, h, lanLaptop)
	bound := func() string {
		t.Helper()
		rec := gateCall(h, lanLaptop, ticketHost, "POST", "/api/pair/ticket?bind=1", "", bearer(cred))
		var got ticketResponse
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Ticket == "" {
			t.Fatalf("a bound ticket: %d %s", rec.Code, rec.Body)
		}
		return got.Ticket
	}
	enter := func(addr, ticket string) *httptest.ResponseRecorder {
		return gateCall(h, addr, ticketHost, "GET", "/pair/enter?ticket="+url.QueryEscape(ticket)+"&next=%2F", "", pageLoad)
	}
	if rec := enter(lanPhone, bound()); rec.Header().Get("Location") != "/pair?next=%2F" || len(rec.Result().Cookies()) != 0 {
		t.Errorf("a bound ticket entered from elsewhere: %d to %q, cookies %v; want the pairing page, no cookie",
			rec.Code, rec.Header().Get("Location"), rec.Result().Cookies())
	}
	if rec := framedLoad(h, lanPhone, bound()); rec.Code != http.StatusSeeOther {
		t.Errorf("the sessions page on a bound ticket from elsewhere: %d; want the pairing page", rec.Code)
	}
	if rec := enter(lanLaptop, bound()); rec.Header().Get("Location") != "/" || len(rec.Result().Cookies()) == 0 {
		t.Errorf("a bound ticket entered where it was minted: %d to %q; want / with the cookie", rec.Code, rec.Header().Get("Location"))
	}
}

// TestATicketSetsAFirstPartyCookieAndRedirects: a whole window the app opens
// on a session goes by /pair/enter?ticket=…&next=…, which gives the window the
// device's cookie — so the session's page, and every page after it, is let
// in — and sends it on to next, never off this server. A spent ticket sends
// it to the pairing page instead, going on to next.
func TestATicketSetsAFirstPartyCookieAndRedirects(t *testing.T) {
	_, h := gateServer(t)
	cred := pairDevice(t, h, lanLaptop)
	link := projectLink("/p")
	_, ticket := mintTicket(t, h, lanLaptop, bearer(cred))

	enter := "/pair/enter?ticket=" + url.QueryEscape(ticket) + "&next=" + url.QueryEscape(link)
	rec := gateCall(h, lanLaptop, ticketHost, "GET", enter, "", pageLoad)
	if loc := rec.Header().Get("Location"); rec.Code != http.StatusSeeOther || loc != link {
		t.Fatalf("entering on a ticket: %d to %q; want %s", rec.Code, loc, link)
	}
	var cookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == deviceCookieName(testMachineID) {
			cookie = c
		}
	}
	if cookie == nil || cookie.Value != cred || !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("entering set %+v; want the device's credential, HttpOnly and SameSite=Lax", cookie)
	}
	if rec := gateCall(h, lanLaptop, ticketHost, "GET", link, "", pageLoad, deviceCookie(cookie.Value)); rec.Code != http.StatusOK {
		t.Errorf("the session's page on that cookie: %d %s", rec.Code, rec.Body)
	}

	rec = gateCall(h, lanLaptop, ticketHost, "GET", enter, "", pageLoad)
	if loc := rec.Header().Get("Location"); rec.Code != http.StatusSeeOther || loc != "/pair?next="+url.QueryEscape(link) {
		t.Errorf("entering on a spent ticket: %d to %q; want the pairing page, going on to %s", rec.Code, loc, link)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == deviceCookieName(testMachineID) {
			t.Errorf("entering on a spent ticket set %+v", c)
		}
	}

	_, away := mintTicket(t, h, lanLaptop, bearer(cred))
	rec = gateCall(h, lanLaptop, ticketHost, "GET", "/pair/enter?ticket="+url.QueryEscape(away)+"&next="+url.QueryEscape("//elsewhere.example/"), "", pageLoad)
	if loc := rec.Header().Get("Location"); rec.Code != http.StatusSeeOther || loc != "/" {
		t.Errorf("entering, going on to another site: %d to %q; want this server's root", rec.Code, loc)
	}

	// A browser drops a tab or newline from a URL, so /<tab>/host is //host.
	_, tabbed := mintTicket(t, h, lanLaptop, bearer(cred))
	rec = gateCall(h, lanLaptop, ticketHost, "GET", "/pair/enter?ticket="+url.QueryEscape(tabbed)+"&next="+url.QueryEscape("/\t/elsewhere.example/"), "", pageLoad)
	if loc := rec.Header().Get("Location"); rec.Code != http.StatusSeeOther || loc != "/" {
		t.Errorf("entering, going on to another site behind a tab: %d to %q; want this server's root", rec.Code, loc)
	}
}
