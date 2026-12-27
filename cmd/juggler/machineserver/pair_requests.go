//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"cmp"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/jlog"
)

// Pairing requests: the other way a device comes to pair, for when no code
// can be carried to it. An unpaired device asks to connect (POST
// /api/pair/requests) and shows the two-digit number it is given; the owner
// — this machine, a paired device, the owner's Tailscale login, never a bare
// grant — approves it by typing that number, which only someone looking at
// the device can know. A wrong number declines the request. Approving mints an
// ordinary pairing code (pendingCode), added by the approver, which reaches
// only a poll carrying the request's secret; the device redeems it at POST
// /api/pair as it would any code, so what a pairing hands over, and to whom,
// is the same either way.
//
// The owner's list, the events stream and the console never show the number:
// approving must be from what the device shows.

// pairRequestIdle is how long a pending request waits after its requester
// last polled it: a requester keeps a poll open (pairRequestPollWait) while
// it waits, so one that has gone frees its place almost at once, and holding
// a place takes a poll kept open.
const pairRequestIdle = 45 * time.Second

// pairRequestsPerAddress is how many requests one caller (pairingKey) may make
// a minute.
const pairRequestsPerAddress = 5

// pairRequestsWaiting is how many requests may wait at once.
const pairRequestsWaiting = 16

// pairRequestPollWait is the longest a poll with ?wait=1 is held open for a
// pending request before it is answered pending, so a proxy or tunnel between
// does not take it for dead.
const pairRequestPollWait = 25 * time.Second

// requestSecretHeader carries a request's secret on its polls and its cancel.
const requestSecretHeader = "X-Juggler-Request-Secret"

// The states a request is in, as its poll reports them.
const (
	requestPending  = "pending"
	requestApproved = "approved"
	requestDeclined = "declined"
)

// noSuchRequestError is a poll's answer for a request that is not (or no
// longer) there, or is not the caller's.
const noSuchRequestError = "no-such-request"

// wrongNumberError is an approval whose number is not the one the device
// shows.
const wrongNumberError = "wrong-number"

// pairRequest is a device asking to connect: who it says it is, where it asked
// from, and how it is answered. secretKey is the hash of the secret only the
// requester holds; code is the pairing code minted for it once approved.
// from is what tells the requester apart (pairingKey), addr where it is
// shown to be. polled is when its requester last asked after it; expires is
// when an approved one's code ends (endsAt).
type pairRequest struct {
	id, secretKey, number string
	name, from, addr      string
	via, ua               string
	next                  string
	created, polled       time.Time
	expires               time.Time
	state, code           string
}

// endsAt is when the request is dropped: pairRequestIdle after its last poll
// while it is pending, else when its code ends.
func (q *pairRequest) endsAt() time.Time {
	if q.state == requestPending {
		return q.polled.Add(pairRequestIdle)
	}
	return q.expires
}

// pairingKey is the key a caller's pairing limits are kept under: callerAddr's
// key, but for an IPv6 address its /64, as one host makes itself as many
// addresses in its /64 as it likes. An IPv4 address, mapped or not, is a key
// of its own, as is a data channel's link.
func pairingKey(key string) string {
	prefix, addr := "", key
	if rest, ok := strings.CutPrefix(key, "relay:"); ok {
		prefix, addr = "relay:", rest
	}
	ip, err := netip.ParseAddr(addr)
	if err != nil {
		return key
	}
	ip = ip.WithZone("").Unmap()
	if ip.Is4() {
		return prefix + ip.String()
	}
	return prefix + netip.PrefixFrom(ip, 64).Masked().String()
}

// pairRequestView is a request as the owner sees it: never its number.
type pairRequestView struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Addr      string    `json:"addr"`
	Via       string    `json:"via"`
	UserAgent string    `json:"userAgent,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func (q *pairRequest) view() pairRequestView {
	return pairRequestView{ID: q.id, Name: q.name, Addr: q.addr, Via: q.via, UserAgent: q.ua, CreatedAt: q.created, ExpiresAt: q.endsAt()}
}

// where is where the request came from, for the log: its address, else what
// tells it apart.
func (q *pairRequest) where() string { return cmp.Or(q.addr, q.from) }

// dropExpiredRequests forgets every request past its end (endsAt). Called
// with the lock held.
func (p *pairingState) dropExpiredRequests(now time.Time) {
	for id, q := range p.requests {
		if !now.Before(q.endsAt()) {
			delete(p.requests, id)
			p.requestsChanged()
		}
	}
}

// requestsChanged wakes whoever watches the requests (requestsWatch). Called
// with the lock held.
func (p *pairingState) requestsChanged() {
	if p.watch != nil {
		close(p.watch)
		p.watch = nil
	}
}

// requestsWatch is a channel closed at the next change to the requests.
func (p *pairingState) requestsWatch() <-chan struct{} {
	defer p.hold()()
	if p.watch == nil {
		p.watch = make(chan struct{})
	}
	return p.watch
}

// waiting is the requests pending, oldest first, as the owner sees them; nil
// for none. Expired ones are dropped first.
func (p *pairingState) waiting(now time.Time) []pairRequestView {
	defer p.hold()()
	p.dropExpiredRequests(now)
	var out []pairRequestView
	for _, q := range p.requests {
		if q.state == requestPending {
			out = append(out, q.view())
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out
}

// requestFor is the request id whose secret is secret, if there is one.
// Called with the lock held.
func (p *pairingState) requestFor(id, secret string) (*pairRequest, bool) {
	q, ok := p.requests[id]
	if !ok || secret == "" || subtle.ConstantTimeCompare([]byte(grantKey(secret)), []byte(q.secretKey)) != 1 {
		return nil, false
	}
	return q, true
}

// randomNumber is a two-digit number, 10 to 99, none of taken.
func randomNumber(taken map[string]bool) string {
	for {
		n, err := rand.Int(rand.Reader, big.NewInt(90))
		if err != nil {
			panic("machineserver: crypto/rand failed: " + err.Error())
		}
		if s := strconv.Itoa(10 + int(n.Int64())); !taken[s] {
			return s
		}
	}
}

// askedResponse is POST /api/pair/requests's answer: what only the requester
// is told.
type askedResponse struct {
	ID        string    `json:"id"`
	Secret    string    `json:"secret"`
	Number    string    `json:"number"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// handleAskToConnect makes a pairing request for the caller. POST
// /api/pair/requests {"name": optional, "next": optional}, open to anyone the
// guards let through. One request waits per caller (pairingKey), a newer one
// replacing it; pairRequestsPerAddress are made a minute by one, and
// pairRequestsWaiting wait in all, past which a request is refused rather
// than one waiting dropped, so a flood cannot push out the one the owner is
// about to approve.
func (s *Server) handleAskToConnect(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.devices == nil {
		writeError(w, http.StatusServiceUnavailable, errNoIdentity)
		return
	}
	var req struct {
		Name string `json:"name"`
		Next string `json:"next"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	ua := r.Header.Get("User-Agent")
	name := cleanDeviceName(req.Name)
	if name == "" {
		name = deviceNameFromUA(ua)
	}
	key, addr := callerAddr(r)
	from := pairingKey(key)
	now := s.clock()
	secret := mintToken()
	q := &pairRequest{
		id: mintToken()[:16], secretKey: grantKey(secret),
		name: name, from: from, addr: addr, via: s.callerKind(r), ua: ua, next: localPath(req.Next),
		created: now, polled: now, state: requestPending,
	}
	p := s.pairingState()
	status := func() int {
		defer p.hold()()
		p.dropExpiredRequests(now)
		if !p.asks.room(from, now) {
			return http.StatusTooManyRequests
		}
		p.asks.hit(from, now)
		taken := map[string]bool{}
		pending := 0
		for id, other := range p.requests {
			if other.from == from && other.state == requestPending {
				delete(p.requests, id)
				continue
			}
			if other.state == requestPending {
				taken[other.number] = true
				pending++
			}
		}
		if pending >= pairRequestsWaiting {
			p.requestsChanged()
			return http.StatusServiceUnavailable
		}
		q.number = randomNumber(taken)
		p.requests[q.id] = q
		p.requestsChanged()
		return http.StatusCreated
	}()
	switch status {
	case http.StatusTooManyRequests:
		m := msg.New("Too many tries. Wait a minute, then try again.")
		writeJSON(w, status, errorBody{Error: tooManyTriesError, Message: &m})
		return
	case http.StatusServiceUnavailable:
		writeMessageError(w, status, msg.New("Too many devices are asking to connect right now. Try again in a few minutes."))
		return
	}
	jlog.Info("📲 %q asks to connect from %s (%s). To let it in, type the number its screen shows at the top of Connectivity (here, or on a paired device), or run: juggler server approve <number>", name, logAddr(r), viaName(q.via))
	writeJSON(w, http.StatusCreated, askedResponse{ID: q.id, Secret: secret, Number: q.number, ExpiresAt: q.endsAt()})
}

// viaName is how a caller of kind arrived, for the console.
func viaName(kind string) string {
	if kind == "" {
		return "this computer"
	}
	return kind
}

// requestStateResponse is GET /api/pair/requests/{id}'s answer: the code and
// where it goes on to only once approved.
type requestStateResponse struct {
	State     string    `json:"state"`
	ExpiresAt time.Time `json:"expiresAt"`
	Code      string    `json:"code,omitempty"`
	Next      string    `json:"next,omitempty"`
}

// noSuchRequest answers a poll or cancel for a request that is not there, or
// not the caller's: the same either way, so a guess learns nothing.
func noSuchRequest(w http.ResponseWriter) {
	m := msg.New("This request has ended. Ask to connect again.")
	writeJSON(w, http.StatusNotFound, errorBody{Error: noSuchRequestError, Message: &m})
}

// handlePollRequest says how the caller's request is going. GET
// /api/pair/requests/{id}, with its secret in requestSecretHeader, open to
// anyone the guards let through. With ?wait=1, a pending request's answer
// waits for a change, up to pairRequestPollWait. A poll keeps a pending
// request waiting, as it begins and as it is answered (pairRequestIdle).
func (s *Server) handlePollRequest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id, secret := mux.Vars(r)["id"], r.Header.Get(requestSecretHeader)
	p := s.pairingState()
	read := func() (requestStateResponse, bool) {
		defer p.hold()()
		now := s.clock()
		p.dropExpiredRequests(now)
		q, ok := p.requestFor(id, secret)
		if !ok {
			return requestStateResponse{}, false
		}
		if q.state == requestPending {
			q.polled = now
		}
		out := requestStateResponse{State: q.state, ExpiresAt: q.endsAt()}
		if q.state == requestApproved {
			out.Code, out.Next = q.code, q.next
		}
		return out, true
	}
	out, ok := read()
	if ok && out.State == requestPending && r.URL.Query().Get("wait") == "1" {
		changed := p.requestsWatch()
		timer := time.NewTimer(pairRequestPollWait)
		select {
		case <-r.Context().Done():
		case <-s.lifetime().Done():
		case <-changed:
		case <-timer.C:
		}
		timer.Stop()
		out, ok = read()
	}
	if !ok {
		noSuchRequest(w)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleCancelRequest withdraws the caller's request. DELETE
// /api/pair/requests/{id}, with its secret in requestSecretHeader.
func (s *Server) handleCancelRequest(w http.ResponseWriter, r *http.Request) {
	id, secret := mux.Vars(r)["id"], r.Header.Get(requestSecretHeader)
	p := s.pairingState()
	ok := func() bool {
		defer p.hold()()
		if _, ok := p.requestFor(id, secret); !ok {
			return false
		}
		delete(p.requests, id)
		p.requestsChanged()
		return true
	}()
	if !ok {
		noSuchRequest(w)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// requestOwner is who may answer requests on r: this machine (remote false),
// or the owner off it, through a credential a checker named (remote true).
// A bare grant names no caller, so it is no one; a refusal is answered on w.
func (s *Server) requestOwner(w http.ResponseWriter, r *http.Request) (remoteauth.Caller, bool, bool) {
	if s.callerKind(r) == "" {
		return remoteauth.Caller{}, false, true
	}
	caller, ok := remoteauth.CallerOf(r)
	if !ok || !mayPair(caller) {
		writeMessageError(w, http.StatusForbidden, msg.New("Only this computer, or a device paired with it, can let another device in."))
		return remoteauth.Caller{}, true, false
	}
	return caller, true, true
}

// requestsResponse is the list of requests waiting.
type requestsResponse struct {
	Requests []pairRequestView `json:"requests"`
}

// handleListRequests lists the requests waiting, without their numbers. GET
// /api/server/pair-requests, and GET /pair/requests on a paired device's own
// credential (handleOnCredential); the owner only.
func (s *Server) handleListRequests(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.requestOwner(w, r); !ok {
		return
	}
	list := s.pairingState().waiting(s.clock())
	if list == nil {
		list = []pairRequestView{}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, requestsResponse{Requests: list})
}

// handleApproveRequest lets in the device that asked, on the number it shows.
// POST /api/server/pair-requests/approve {"id": …, "number": "47"}, and POST
// /pair/requests/approve on a paired device's own credential; the owner only.
// With an id, a number that is not that request's declines it (400
// wrongNumberError). With none (the CLI), the request showing the number is
// approved, and a number none shows is 404 and changes nothing. Approving
// mints the request a code (pendingCode, added by the approver), under the
// minting limit for an approver off this machine.
func (s *Server) handleApproveRequest(w http.ResponseWriter, r *http.Request) {
	caller, remote, ok := s.requestOwner(w, r)
	if !ok {
		return
	}
	var req struct {
		ID     string `json:"id"`
		Number string `json:"number"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	now := s.clock()
	p := s.pairingState()
	pc := pendingCode{expires: now.Add(pairingCodeLife), pairedBy: pairedByRequest}
	if remote {
		pc.addedBy, pc.addedByName = caller.Credential.ID, caller.Name()
	}
	var (
		status int
		m      msg.Message
		errKey string
		named  string
	)
	func() {
		defer p.hold()()
		p.dropExpiredRequests(now)
		var q *pairRequest
		if req.ID != "" {
			q = p.requests[req.ID]
			if q == nil || q.state != requestPending {
				status, m = http.StatusNotFound, msg.New("That request has ended or has been answered.")
				return
			}
			if subtle.ConstantTimeCompare([]byte(q.number), []byte(req.Number)) != 1 {
				q.state, q.expires = requestDeclined, q.endsAt()
				p.requestsChanged()
				jlog.Info("[machineserver] declined %q (%s): the number typed was not the one it shows", q.name, q.where())
				status, errKey = http.StatusBadRequest, wrongNumberError
				m = msg.New("That is not the number {name} shows, so its request was declined. It can ask again.", "name", q.name)
				return
			}
		} else {
			for _, other := range p.requests {
				if other.state == requestPending && other.number == req.Number {
					q = other
					break
				}
			}
			if q == nil {
				status, m = http.StatusNotFound, msg.New("No device asking to connect shows {number}.", "number", req.Number)
				return
			}
		}
		pc.next = q.next
		code, minted := p.mintLocked(pc, remote, now)
		if !minted {
			status, m = http.StatusTooManyRequests, msg.New("Too many pairing codes this hour. Try again later.")
			return
		}
		q.state, q.code, q.expires = requestApproved, code, pc.expires
		p.requestsChanged()
		status, named, req.ID = http.StatusOK, q.name, q.id
		jlog.Info("[machineserver] approved %q (%s), by %s", q.name, q.where(), approverName(caller, remote))
	}()
	switch {
	case status == http.StatusOK:
		writeJSON(w, status, pairedDevice{ID: req.ID, Name: named})
	case errKey != "":
		writeJSON(w, status, errorBody{Error: errKey, Message: &m})
	default:
		writeMessageError(w, status, m)
	}
}

// approverName is who approved, for the log.
func approverName(caller remoteauth.Caller, remote bool) string {
	if !remote {
		return "this computer"
	}
	return caller.Name()
}

// handleDeclineRequest turns a request away, or with {"all": true} every
// request waiting, answering how many ({"declined": n}). POST
// /api/server/pair-requests/decline {"id": …}, and POST
// /pair/requests/decline on a paired device's own credential; the owner only.
func (s *Server) handleDeclineRequest(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.requestOwner(w, r); !ok {
		return
	}
	var req struct {
		ID  string `json:"id"`
		All bool   `json:"all"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	p := s.pairingState()
	if req.All {
		n := func() int {
			defer p.hold()()
			p.dropExpiredRequests(s.clock())
			n := 0
			for _, q := range p.requests {
				if q.state == requestPending {
					q.state, q.expires = requestDeclined, q.endsAt()
					n++
				}
			}
			if n > 0 {
				p.requestsChanged()
			}
			return n
		}()
		jlog.Info("[machineserver] declined every request to connect (%d)", n)
		writeJSON(w, http.StatusOK, map[string]int{"declined": n})
		return
	}
	ok := func() bool {
		defer p.hold()()
		p.dropExpiredRequests(s.clock())
		q := p.requests[req.ID]
		if q == nil || q.state != requestPending {
			return false
		}
		q.state, q.expires = requestDeclined, q.endsAt()
		p.requestsChanged()
		return true
	}()
	if !ok {
		writeMessageError(w, http.StatusNotFound, msg.New("That request has ended or has been answered."))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// onCredential is handler for a caller off this machine on its own
// credential, from a page that holds no grant to the control API (a session's
// Settings); this machine answers through the control API, with its token.
func (s *Server) onCredential(handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.callerKind(r) == "" {
			writeMessageError(w, http.StatusForbidden, msg.New("Only a device paired with this computer can do that here."))
			return
		}
		handler(w, r)
	}
}

// requestsForEvents is the requests a sessions event carries for r: those
// waiting when r is the owner's (an empty list for none, so the page can
// tell none from not its to see), else nil.
func (s *Server) requestsForEvents(r *http.Request) []pairRequestView {
	if s.callerKind(r) != "" {
		if caller, ok := remoteauth.CallerOf(r); !ok || !mayPair(caller) {
			return nil
		}
	}
	if list := s.pairingState().waiting(s.clock()); list != nil {
		return list
	}
	return []pairRequestView{}
}
