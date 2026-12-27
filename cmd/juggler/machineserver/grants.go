//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
)

// What a remote caller holds on this server under its credential: the grants
// its sessions pages carry in place of the machine's control token, the
// tickets it has minted and not spent (tickets.go), and the requests it has
// open — sockets, event streams, a tunnel's links. Revoking the credential
// (revoke) takes back all three: every grant and ticket stops working and
// every open request is cancelled. In memory only; a restart ends them all anyway.

// grantLimit is how many grants are kept, the oldest forgotten first: one per
// page load of a remote caller, so the bound is on page loads, not devices.
const grantLimit = 1024

// holdings is the grants and open requests, by credential.
type holdings struct {
	// lock is held, by a send, around every read and change of what follows.
	lock chan struct{}
	// grants maps each grant's hash to the credential it was given under, and
	// grantOrder is the hashes, oldest first.
	grants     map[string]string
	grantOrder []string
	// tickets maps each ticket's hash to what it was minted for, and
	// ticketOrder is the hashes, oldest first.
	tickets     map[string]ticket
	ticketOrder []string
	// open maps each credential to the cancels of its requests in flight.
	open     map[string]map[uint64]context.CancelFunc
	nextOpen uint64
}

// holdings is the server's, made on first use.
func (s *Server) holdings() *holdings {
	s.holdingsOnce.Do(func() {
		s.held = &holdings{
			lock:    make(chan struct{}, 1),
			grants:  map[string]string{},
			tickets: map[string]ticket{},
			open:    map[string]map[uint64]context.CancelFunc{},
		}
	})
	return s.held
}

func (h *holdings) hold() func() {
	h.lock <- struct{}{}
	return func() { <-h.lock }
}

// grantKey is what a grant is kept under: its hash, so a lookup's timing says
// nothing of the grants held.
func grantKey(grant string) string {
	sum := sha256.Sum256([]byte(grant))
	return hex.EncodeToString(sum[:])
}

// mintGrant makes a grant for credential: a control-API credential for one
// page, which a remote caller's sessions page carries instead of the machine's
// token (tokenGuard).
func (s *Server) mintGrant(credential string) string {
	grant := mintToken()
	h := s.holdings()
	defer h.hold()()
	if len(h.grantOrder) >= grantLimit {
		delete(h.grants, h.grantOrder[0])
		h.grantOrder = h.grantOrder[1:]
	}
	key := grantKey(grant)
	h.grants[key] = credential
	h.grantOrder = append(h.grantOrder, key)
	return grant
}

// grantCredential is the credential grant was given under, while it is live.
func (s *Server) grantCredential(grant string) (string, bool) {
	if grant == "" {
		return "", false
	}
	h := s.holdings()
	defer h.hold()()
	cred, ok := h.grants[grantKey(grant)]
	return cred, ok
}

// serveHeld serves r under credential: its context is cancelled if the
// credential is revoked while it is in flight.
func (s *Server) serveHeld(w http.ResponseWriter, r *http.Request, credential string, next http.Handler) {
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	h := s.holdings()
	release := h.hold()
	h.nextOpen++
	id := h.nextOpen
	if h.open[credential] == nil {
		h.open[credential] = map[uint64]context.CancelFunc{}
	}
	h.open[credential][id] = cancel
	release()
	// A caller the open door let in just as it shut is held only after the
	// door revoked what it let in; asked now it is held, the door ends it.
	if !s.doorStillHolds(credential) {
		cancel()
	}
	defer func() {
		defer h.hold()()
		delete(h.open[credential], id)
		if len(h.open[credential]) == 0 {
			delete(h.open, credential)
		}
	}()
	next.ServeHTTP(w, r.WithContext(ctx))
}

// revoke takes back everything held under credential: its grants and
// tickets stop working, and its requests in flight are cancelled — a proxied socket closes,
// an events stream ends.
func (s *Server) revoke(credential string) {
	h := s.holdings()
	release := h.hold()
	kept := h.grantOrder[:0]
	for _, key := range h.grantOrder {
		if h.grants[key] == credential {
			delete(h.grants, key)
		} else {
			kept = append(kept, key)
		}
	}
	h.grantOrder = kept
	keptTickets := h.ticketOrder[:0]
	for _, key := range h.ticketOrder {
		if h.tickets[key].caller.Credential.ID == credential {
			delete(h.tickets, key)
		} else {
			keptTickets = append(keptTickets, key)
		}
	}
	h.ticketOrder = keptTickets
	cancels := h.open[credential]
	delete(h.open, credential)
	release()
	for _, cancel := range cancels {
		cancel()
	}
}

// unpair removes the paired devices del picks, and revokes each (revoke). It
// returns how many went.
func (s *Server) unpair(del func(deviceRecord) bool) int {
	if s.devices == nil {
		return 0
	}
	gone := s.devices.removeWhere(del)
	for _, id := range gone {
		s.revoke(id)
	}
	return len(gone)
}
