//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"net/http"
	"net/url"
	"strings"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/jlog"
)

// extraCheckers are asked about a remote caller after the server's own
// (callerCheckers). No build has any yet: the first credential the core does
// not issue itself (an account's, say) brings its checker, and an exported way
// to add it. Tests put a fake one here.
var extraCheckers []remoteauth.Checker

// callerCheckers is every checker this server asks about a remote caller, in
// order: the owner's own Tailscale login through serve, paired devices, then
// extraCheckers. Tailscale comes first because Juggler cannot shut one of the
// owner's Tailscale devices out (the login is all serve names): a device
// removed here that still carries its old cookie through serve is the owner
// all the same, rather than refused for the cookie.
func (s *Server) callerCheckers() []remoteauth.Checker {
	return append([]remoteauth.Checker{tailscaleChecker{s}, deviceChecker{s}, openLANChecker{s}}, extraCheckers...)
}

// isOpenPath is whether r is one of the few requests a remote caller with no
// credential may make: the version, the server proving its machine id, the
// pairing page and the assets it loads, redeeming a code, asking to connect
// and following or withdrawing that request (pair_requests.go, which checks
// the request's secret), and entering on a ticket (handlePairEnter), which
// checks the ticket itself.
func isOpenPath(r *http.Request) bool {
	switch {
	case r.Method == http.MethodGet && (r.URL.Path == "/api/version" || r.URL.Path == "/pair" || r.URL.Path == "/pair/enter"):
		return true
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v"+assetVersion+"/"):
		return true
	case r.Method == http.MethodPost && (r.URL.Path == "/api/pair" || r.URL.Path == "/api/pair/password" || r.URL.Path == "/api/pair/requests" || r.URL.Path == "/api/pair/prove"):
		return true
	case (r.Method == http.MethodGet || r.Method == http.MethodDelete) && strings.HasPrefix(r.URL.Path, "/api/pair/requests/"):
		return true
	}
	return false
}

// notPairedError is the error a remote caller without a credential this server
// accepts is answered with, which a page takes as its cue to reload.
const notPairedError = "not-paired"

// authGate lets a remote caller in only on a credential. A caller on this
// machine (callerKind "") passes untouched, and is never put to the checkers.
// Any other is put to them in order (remoteauth.Resolve): the caller the first
// to recognise its credential names rides on the request
// (remoteauth.WithCaller) to the handlers and the session proxy, which tells
// the child, and the request is held under that credential (serveHeld), so
// revoking it ends the request.
//
// A remote caller no checker recognises gets only:
//
//   - the open paths (isOpenPath): the version, the pairing page, redeeming,
//     entering on a ticket;
//   - the sessions page on a live ticket (pageTicket), held under the
//     ticket's credential, which the page's grant is given under;
//   - a session's web preview (isPreviewPath), which the child admits on the
//     preview's own secret alone — a previewed app is framed sandboxed, so its
//     requests carry no cookie;
//   - the control API on a live grant in TokenHeader (mintGrant), held under
//     the grant's credential but naming no caller, so it cannot pair a device.
//
// Anything else is refused: a page load is sent to the pairing page, going
// on to where it was going, and any other request is answered 401
// notPairedError. A credential a checker refuses refuses the request as none
// would, so no later checker can let it in — except on the open paths, where
// it counts as no credential, so a device that was removed can still read the
// version and pair again.
//
// What a recognised caller may do is still decided by how it arrived: localOnly
// and the child's remote-ingress tag read callerKind, never the caller.
func (s *Server) authGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.callerKind(r) == "" {
			next.ServeHTTP(w, r)
			return
		}
		checkers := s.checkers
		if checkers == nil {
			checkers = s.callerCheckers()
		}
		if t, ok := s.pageTicket(r); ok {
			s.serveHeld(w, withTicket(r, t), t.caller.Credential.ID, next)
			return
		}
		caller, ok, err := remoteauth.Resolve(r, checkers)
		switch {
		case err != nil && isOpenPath(r):
			next.ServeHTTP(w, r)
		case err != nil:
			jlog.Info("[machineserver] refused a credential from %s: %v", logAddr(r), err)
			s.refuseUnpaired(w, r)
		case ok:
			s.serveHeld(w, remoteauth.WithCaller(r, caller), caller.Credential.ID, next)
		case isOpenPath(r) || isPreviewPath(r.URL.Path):
			next.ServeHTTP(w, r)
		default:
			if cred, live := s.controlGrant(r); live {
				s.serveHeld(w, r, cred, next)
				return
			}
			s.refuseUnpaired(w, r)
		}
	})
}

// controlGrant is the credential of the live grant r carries to the control
// API, if it does.
func (s *Server) controlGrant(r *http.Request) (string, bool) {
	if !strings.HasPrefix(r.URL.Path, "/api/server/") {
		return "", false
	}
	return s.grantCredential(r.Header.Get(TokenHeader))
}

// refuseUnpaired answers a remote caller this server does not let in: a page
// load with the pairing page, going on to the page it asked for (framed, when
// it was: an older desktop app framing this server), anything else with 401.
func (s *Server) refuseUnpaired(w http.ResponseWriter, r *http.Request) {
	s.logRefusal(r)
	if !loadsAPage(r) {
		writeNotPaired(w)
		return
	}
	// A spent ticket is no use to the page it goes on to.
	u := *r.URL
	query := u.Query()
	query.Del("ticket")
	u.RawQuery = query.Encode()
	q := "next=" + url.QueryEscape(u.RequestURI())
	if r.URL.Query().Get("embed") == "1" {
		q = "embed=1&" + q
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, s.requestBase(r)+"/pair?"+q, http.StatusSeeOther)
}

// logRefusal notes a caller refused for want of pairing, once a minute per
// caller (callerAddr): where it came from, what it asked for (the path only:
// a query can hold a ticket), whether a page framed at ?embed=1 (an older
// desktop app), and what it says it is, so a report of a device stuck on the
// pairing page can be read from the log.
func (s *Server) logRefusal(r *http.Request) {
	from, _ := callerAddr(r)
	addr := logAddr(r)
	p := s.pairingState()
	now := s.clock()
	logged := func() bool {
		defer p.hold()()
		if !p.refusals.room(from, now) {
			return false
		}
		p.refusals.hit(from, now)
		return true
	}()
	if !logged {
		return
	}
	what, answer := "a request", "answered 401"
	switch {
	case loadsAPage(r) && r.URL.Query().Get("embed") == "1":
		what, answer = "a framed page", "sent to the pairing page"
	case loadsAPage(r):
		what, answer = "a page", "sent to the pairing page"
	}
	jlog.Info("[machineserver] not paired: %s (%s %s) from %s (%s), %s; user agent %q",
		what, r.Method, r.URL.Path, addr, viaName(s.callerKind(r)), answer, r.Header.Get("User-Agent"))
}

// writeNotPaired answers a remote caller this server does not let in.
func writeNotPaired(w http.ResponseWriter) {
	m := msg.New("This device is not paired with this Juggler server.")
	writeJSON(w, http.StatusUnauthorized, errorBody{Error: notPairedError, Message: &m})
}
