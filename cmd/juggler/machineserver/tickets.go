//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"net/http"
	"net/url"
	"time"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/jlog"
)

// Tickets: how a desktop app on another computer, which keeps a device's
// credential itself, opens this server's pages in its windows. The sessions
// page it frames is cross-site, and over plain http, so no cookie reaches it;
// a session it opens in a whole window has had no chance to be given one. So
// the app mints a ticket on its credential (POST /api/pair/ticket) for each
// page it loads, and the page load spends it: the framed sessions page at
// /?ticket= is served with a grant (servePage), and /pair/enter?ticket= gives
// a whole window the device's cookie and sends it on. A ticket works once,
// for ticketLife, and stops working with its credential (revoke).

// ticketLife is how long a ticket may be used.
const ticketLife = time.Minute

// ticketLimit is how many tickets are kept, the oldest forgotten first.
const ticketLimit = 1024

// ticket is what a ticket was minted for: the caller that minted it, the
// device credential it carried (for /pair/enter's cookie; "" for a caller
// that carried none, as one through Tailscale serve), until when, and the
// caller (callerAddr's key) a bound one may be spent by alone, "" for any.
type ticket struct {
	caller  remoteauth.Caller
	cookie  string
	expires time.Time
	boundTo string
}

// ticketResponse is POST /api/pair/ticket's answer.
type ticketResponse struct {
	Ticket    string    `json:"ticket"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// handleMintTicket mints a ticket for the caller, on its credential. POST
// /api/pair/ticket[?bind=1]. The gate has let in only a recognised caller; one
// on this machine needs none. With bind=1 the ticket is spent only by a call
// from the caller's own address: a device moving itself onto the server's
// .local name (web/machine/name-move.js) hands its ticket to whatever answers
// for that name, which is not proved to be this server, and a bound ticket is
// no use to anyone else who does.
func (s *Server) handleMintTicket(w http.ResponseWriter, r *http.Request) {
	caller, ok := remoteauth.CallerOf(r)
	if !ok {
		writeMessageError(w, http.StatusForbidden, msg.New("Only a device paired with this computer can do that here."))
		return
	}
	t := ticket{caller: caller, expires: s.clock().Add(ticketLife)}
	if r.URL.Query().Get("bind") == "1" {
		t.boundTo, _ = callerAddr(r)
	}
	if caller.Credential.Kind == remoteauth.Device {
		t.cookie = s.deviceCredential(r)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, ticketResponse{Ticket: s.mintTicket(t), ExpiresAt: t.expires})
}

// mintTicket keeps t under a fresh ticket, and returns the ticket.
func (s *Server) mintTicket(t ticket) string {
	value := mintToken()
	h := s.holdings()
	defer h.hold()()
	if len(h.ticketOrder) >= ticketLimit {
		delete(h.tickets, h.ticketOrder[0])
		h.ticketOrder = h.ticketOrder[1:]
	}
	key := grantKey(value)
	h.tickets[key] = t
	h.ticketOrder = append(h.ticketOrder, key)
	return value
}

// takeTicket spends value for r: what it was minted for, once, while it is
// live, and from where a bound one was minted. A bound ticket offered from
// anywhere else is spent all the same, so it cannot be tried twice.
func (s *Server) takeTicket(value string, r *http.Request) (ticket, bool) {
	if value == "" {
		return ticket{}, false
	}
	h := s.holdings()
	defer h.hold()()
	key := grantKey(value)
	t, ok := h.tickets[key]
	if !ok {
		return ticket{}, false
	}
	delete(h.tickets, key)
	for i, k := range h.ticketOrder {
		if k == key {
			h.ticketOrder = append(h.ticketOrder[:i], h.ticketOrder[i+1:]...)
			break
		}
	}
	if !s.clock().Before(t.expires) {
		return ticket{}, false
	}
	if from, _ := callerAddr(r); t.boundTo != "" && t.boundTo != from {
		jlog.Info("[machineserver] refused a ticket bound to %s, offered from %s", t.boundTo, logAddr(r))
		return ticket{}, false
	}
	return t, true
}

// ticketedKey is the request context key a page load spent a ticket under
// carries that ticket's credential by (pageTicket).
type ticketedKey struct{}

// pageTicket spends the ticket a load of the sessions page carries in
// ?ticket=, and reports what it was minted for. Only GET / spends one: a
// ticket opens the sessions page, which the app frames, and nothing else.
func (s *Server) pageTicket(r *http.Request) (ticket, bool) {
	if r.Method != http.MethodGet || r.URL.Path != "/" || !r.URL.Query().Has("ticket") {
		return ticket{}, false
	}
	return s.takeTicket(r.URL.Query().Get("ticket"), r)
}

// withTicket is r carrying the credential of the ticket it spent.
func withTicket(r *http.Request, t ticket) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), ticketedKey{}, t.caller.Credential.ID))
}

// ticketCredential is the credential of the ticket r spent, if it spent one.
func ticketCredential(r *http.Request) (string, bool) {
	cred, ok := r.Context().Value(ticketedKey{}).(string)
	return cred, ok
}

// handlePairEnter spends a ticket for a whole window the app opens on this
// server: GET /pair/enter?ticket=…&next=…, open to anyone the guards let
// through (isOpenPath). A live ticket gives the window the device's cookie,
// when it carried a device's credential, and sends it on to next (localPath);
// any other sends it to the pairing page, going on to next.
func (s *Server) handlePairEnter(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	next := localPath(r.URL.Query().Get("next"))
	base := s.requestBase(r)
	t, ok := s.takeTicket(r.URL.Query().Get("ticket"), r)
	if !ok {
		http.Redirect(w, r, base+"/pair?next="+url.QueryEscape(next), http.StatusSeeOther)
		return
	}
	if t.cookie != "" {
		if id, _ := s.machineID(false); id != "" {
			s.setDeviceCookie(w, r, id, t.cookie)
			if s.devices != nil && t.caller.Credential.Kind == remoteauth.Device {
				_, shown := callerAddr(r)
				s.devices.seen(t.caller.Credential.ID, deviceUse{Via: s.callerKind(r), Addr: shown, Host: r.Host})
			}
		}
	}
	jlog.Info("[machineserver] %s entered on a ticket, going on to %s", t.caller.Name(), next)
	http.Redirect(w, r, base+next, http.StatusSeeOther) //nolint:gosec // next is a path on this server (localPath)
}
