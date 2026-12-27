//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/cmd/juggler/tunnel"
	"juggler/internal/ingress"
	"juggler/internal/jlog"
)

// Pairing: how a device off this machine comes to hold a credential of its own
// (devices.go). The owner mints a short-lived code (POST /api/server/pairing),
// and the device redeems it (POST /api/pair), which pairs it and hands it its
// credential: in a cookie a browser's pages never see, and in a header to a
// caller that asks.

// pairingCodeAlphabet is what a pairing code is made of: digits and capitals,
// without those read as one another (0 O, 1 I L).
const pairingCodeAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

// pairingCodeLength is a code's length: about 40 bits.
const pairingCodeLength = 8

// pairingCodeLife is how long a code may be redeemed.
const pairingCodeLife = 5 * time.Minute

// remoteMintsPerHour is how many codes a caller off this machine mints an
// hour, per credential. This machine is not limited.
const remoteMintsPerHour = 10

// redeemsPerAddress and redeemsOverall are how many tries at a code are taken
// a minute, from one address and from all.
const (
	redeemsPerAddress = 5
	redeemsOverall    = 30
)

// returnCredentialHeader, set to "1" on POST /api/pair, asks for the
// credential back in credentialHeader: a client that keeps it itself (the
// desktop app, a bootstrap, a script). A browser page never asks, and gets
// only the cookie.
const (
	returnCredentialHeader = "X-Juggler-Return-Credential"
	credentialHeader       = "X-Juggler-Credential"
)

// badCodeError and tooManyTriesError are POST /api/pair's refusals.
const (
	badCodeError      = "bad-code"
	tooManyTriesError = "too-many-tries"
)

// deviceCookiePrefix begins the name of the cookie a paired browser carries
// its credential in, which ends with the first eight characters of the
// machine's id: cookies ignore ports, so two servers on one host would
// otherwise share one.
const deviceCookiePrefix = "juggler_device_"

// deviceCookieLife is the cookie's Max-Age, the most a browser keeps one.
const deviceCookieLife = 400 * 24 * time.Hour

// deviceNameLimit is the longest name a device is given, in characters.
const deviceNameLimit = 64

// clock is the server's time (now), the wall clock by default.
func (s *Server) clock() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

// errNoIdentity is a server with no machine identity, which cannot pair.
var errNoIdentity = errors.New("this server has no machine identity")

// machineID is this machine's id: the SHA-256 fingerprint of its peer
// identity, base64url, as the P2P link's #fp= pin spells it. With mint, an
// identity is made when there is none; without, a machine that has none
// answers "". Remembered once known.
func (s *Server) machineID(mint bool) (string, error) {
	if id := s.knownMachineID.Load(); id != nil {
		return *id, nil
	}
	if s.identity == nil {
		return "", errNoIdentity
	}
	fp, err := s.identity(mint)
	if err != nil || fp == "" {
		return "", err
	}
	id, err := machineIDOf(fp)
	if err != nil {
		return "", err
	}
	s.knownMachineID.Store(&id)
	return id, nil
}

// machineIDOf is a fingerprint as SDP spells it (hex pairs and colons) as a
// machine id.
func machineIDOf(fingerprint string) (string, error) {
	b, err := hex.DecodeString(strings.ReplaceAll(fingerprint, ":", ""))
	if err != nil || len(b) != sha256.Size {
		return "", fmt.Errorf("not a SHA-256 fingerprint: %q", fingerprint)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// handleProveMachine proves this machine's id to a client about to send it a
// credential kept for that id (remoteauth.VerifyMachineProof): the identity's
// certificate, and its key's signature over the nonce and the Host the
// client reached it as. POST /api/pair/prove {"nonce": …}, open to anyone the
// guards let through. It makes no identity: a machine with none has paired
// nothing, so it has nothing to prove (503).
func (s *Server) handleProveMachine(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		Nonce string `json:"nonce"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<12)).Decode(&req); err != nil || len(req.Nonce) < remoteauth.MinProofNonce {
		writeMessageError(w, http.StatusBadRequest, msg.New("A proof needs a fresh nonce."))
		return
	}
	if s.prover == nil {
		writeError(w, http.StatusServiceUnavailable, errNoIdentity)
		return
	}
	cert, sig, err := s.prover(remoteauth.ProofMessage(r.Host, req.Nonce))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err)
		return
	}
	writeJSON(w, http.StatusOK, remoteauth.MachineProof{Certificate: cert, Signature: sig})
}

// deviceCookieName is the name of the cookie holding a device's credential
// for the machine id.
func deviceCookieName(id string) string {
	if len(id) > 8 {
		id = id[:8]
	}
	return deviceCookiePrefix + id
}

// pendingCode is a pairing code not yet redeemed: until when, where its device
// goes next, who minted it (the credential, "" for this machine, and its
// name), whom the device it pairs is added by, and how that device is paired
// (pairedBy: pairedByCode, or pairedByRequest for a code an approved request
// carries).
type pendingCode struct {
	expires     time.Time
	next        string
	addedBy     string
	addedByName string
	pairedBy    string
}

// rateWindow admits limit hits per key in any span.
type rateWindow struct {
	limit int
	span  time.Duration
	hits  map[string][]time.Time
}

// rateWindowSweepAt is how many keys a window holds before a hit sweeps the
// stale ones out.
const rateWindowSweepAt = 1024

// recent is key's hits within the span before now, the older dropped.
func (w *rateWindow) recent(key string, now time.Time) []time.Time {
	hits := w.hits[key]
	i := 0
	for i < len(hits) && now.Sub(hits[i]) >= w.span {
		i++
	}
	hits = hits[i:]
	if len(hits) == 0 {
		delete(w.hits, key)
	} else {
		w.hits[key] = hits
	}
	return hits
}

// room is whether key may hit again now.
func (w *rateWindow) room(key string, now time.Time) bool {
	return len(w.recent(key, now)) < w.limit
}

// unhit takes key's latest hit back.
func (w *rateWindow) unhit(key string) {
	if hits := w.hits[key]; len(hits) > 0 {
		w.hits[key] = hits[:len(hits)-1]
	}
}

// hit counts a hit for key now.
func (w *rateWindow) hit(key string, now time.Time) {
	if w.hits == nil {
		w.hits = map[string][]time.Time{}
	}
	if len(w.hits) >= rateWindowSweepAt {
		for k := range w.hits {
			w.recent(k, now)
		}
	}
	w.hits[key] = append(w.hits[key], now)
}

// pairingState is the codes outstanding, the pairing requests waiting
// (pair_requests.go), and the limits on minting, redeeming and asking, in
// memory only: a restart forgets every code and request.
type pairingState struct {
	// lock is held, by a send, around every read and change of what follows.
	lock          chan struct{}
	codes         map[string]pendingCode
	redeemsByAddr rateWindow
	redeemsAll    rateWindow
	mints         rateWindow
	requests      map[string]*pairRequest
	asks          rateWindow
	// refusals is how often a caller refused for want of pairing is logged
	// (refuseUnpaired): once a minute per address.
	refusals rateWindow
	// watch is closed at the next change to requests (requestsWatch); nil
	// while no one watches.
	watch chan struct{}
}

// pairingState is the server's, made on first use.
func (s *Server) pairingState() *pairingState {
	s.pairingOnce.Do(func() {
		s.pairing = &pairingState{
			lock:          make(chan struct{}, 1),
			codes:         map[string]pendingCode{},
			redeemsByAddr: rateWindow{limit: redeemsPerAddress, span: time.Minute},
			redeemsAll:    rateWindow{limit: redeemsOverall, span: time.Minute},
			mints:         rateWindow{limit: remoteMintsPerHour, span: time.Hour},
			requests:      map[string]*pairRequest{},
			asks:          rateWindow{limit: pairRequestsPerAddress, span: time.Minute},
			refusals:      rateWindow{limit: 1, span: time.Minute},
		}
	})
	return s.pairing
}

func (p *pairingState) hold() func() {
	p.lock <- struct{}{}
	return func() { <-p.lock }
}

// dropExpired forgets every code past its life. Called with the lock held.
func (p *pairingState) dropExpired(now time.Time) {
	for code, pc := range p.codes {
		if !now.Before(pc.expires) {
			delete(p.codes, code)
		}
	}
}

// mintFor makes a code for pc, under the minting limit for a credential off
// this machine (limited), and reports whether the limit let it.
func (p *pairingState) mintFor(pc pendingCode, limited bool, now time.Time) (string, bool) {
	defer p.hold()()
	return p.mintLocked(pc, limited, now)
}

// mintLocked is mintFor with the lock already held.
func (p *pairingState) mintLocked(pc pendingCode, limited bool, now time.Time) (string, bool) {
	if limited {
		if !p.mints.room(pc.addedBy, now) {
			return "", false
		}
		p.mints.hit(pc.addedBy, now)
	}
	p.dropExpired(now)
	code := newPairingCode()
	for _, taken := p.codes[code]; taken; _, taken = p.codes[code] {
		code = newPairingCode()
	}
	p.codes[code] = pc
	return code, true
}

// tryRedeem counts a try from addr, and reports whether it is within the
// limits; one that is not is not counted.
func (p *pairingState) tryRedeem(addr string, now time.Time) bool {
	defer p.hold()()
	if !p.redeemsByAddr.room(addr, now) || !p.redeemsAll.room("", now) {
		return false
	}
	p.redeemsByAddr.hit(addr, now)
	p.redeemsAll.hit("", now)
	return true
}

// take spends code: its pending record, once, while it is live.
func (p *pairingState) take(code string, now time.Time) (pendingCode, bool) {
	defer p.hold()()
	p.dropExpired(now)
	pc, ok := p.codes[code]
	delete(p.codes, code)
	return pc, ok
}

// newPairingCode is a fresh random code.
func newPairingCode() string {
	// The largest multiple of the alphabet's length a byte holds: a byte at or
	// past it is drawn again, so every character is as likely.
	limit := byte(256 / len(pairingCodeAlphabet) * len(pairingCodeAlphabet))
	out := make([]byte, 0, pairingCodeLength)
	buf := make([]byte, 16)
	for len(out) < pairingCodeLength {
		if _, err := rand.Read(buf); err != nil {
			panic("machineserver: crypto/rand failed: " + err.Error())
		}
		for _, b := range buf {
			if b < limit && len(out) < pairingCodeLength {
				out = append(out, pairingCodeAlphabet[int(b)%len(pairingCodeAlphabet)])
			}
		}
	}
	return string(out)
}

// normalizeCode is a code as typed made comparable: capitals, with the dash it
// is shown with and any spaces taken out.
func normalizeCode(typed string) string {
	return strings.Map(func(r rune) rune {
		if r == '-' || unicode.IsSpace(r) {
			return -1
		}
		return unicode.ToUpper(r)
	}, typed)
}

// displayCode is a code as shown: two fours.
func displayCode(code string) string {
	if len(code) != pairingCodeLength {
		return code
	}
	return code[:4] + "-" + code[4:]
}

// localPath is next if it is a path on this server, else "/": where a paired
// device may be sent is never another site. A backslash or a control
// character refuses it too: a browser reads \ as / and drops a tab or newline,
// either of which can turn /…/host into //host.
func localPath(next string) string {
	if !strings.HasPrefix(next, "/") || strings.HasPrefix(next, "//") || strings.ContainsFunc(next, func(r rune) bool {
		return r == '\\' || r < 0x20 || r == 0x7f
	}) {
		return "/"
	}
	return next
}

// pairPagePath is the pairing page's path for code, going on to next. The
// code goes in the fragment, which reaches no log, Referer or link-preview
// bot; inQuery puts it in the query instead, for a link whose fragment is the
// path itself (a tunnel mode's PageURL).
func pairPagePath(code, next string, inQuery bool) string {
	sep := "#"
	if inQuery {
		sep = "?"
	}
	return "/pair" + sep + "code=" + code + "&next=" + url.QueryEscape(next)
}

// pairingLink is one address another device reaches this server's pairing
// page at: how (an ingress kind, or a tunnel's mode), the network interface
// for a LAN address, and its QR.
type pairingLink struct {
	URL       string `json:"url"`
	QR        string `json:"qr,omitempty"`
	Via       string `json:"via"`
	Interface string `json:"interface,omitempty"`
	// Name is whether URL is at the server's .local name, which leads.
	Name bool `json:"name,omitempty"`
}

// pairingLinks is every address another device reaches the pairing page for
// code at: while LAN access is on, the server's .local name once checked and
// each LAN address, then the running tunnel's link.
func (s *Server) pairingLinks(code, next string) []pairingLink {
	links := []pairingLink{}
	for _, u := range s.lanState("").URLs {
		l := newPageLink(strings.TrimSuffix(u.URL, "/") + pairPagePath(code, next, false))
		links = append(links, pairingLink{URL: l.URL, QR: l.QR, Via: ingress.KindLAN, Interface: u.Interface, Name: u.Name})
	}
	if t := s.tunnel.Load(); t != nil {
		if info := t.info.Load(); info != nil {
			if spec, ok := tunnel.Find(t.mode); ok {
				l := newPageLink(spec.LinkTo(info.URL, pairPagePath(code, next, spec.PageURL != nil)))
				links = append(links, pairingLink{URL: l.URL, QR: l.QR, Via: string(t.mode)})
			}
		}
	}
	return links
}

// mintedCodeResponse is POST /api/server/pairing's answer.
type mintedCodeResponse struct {
	Code      string    `json:"code"`
	Display   string    `json:"display"`
	ExpiresAt time.Time `json:"expiresAt"`
	Next      string    `json:"next"`
	// Path is the pairing page for the code here, under the request's base
	// path, Links every address another device reaches it at.
	Path  string        `json:"path"`
	Links []pairingLink `json:"links"`
}

// handleMintPairing mints a pairing code, going on to next once redeemed.
// POST /api/server/pairing {"next": "/p/<key>/"}. Only the owner mints: this
// machine, or a caller off it a checker names as the owner (a paired device),
// which mints remoteMintsPerHour an hour. The device the code pairs is added
// by the minter's credential.
func (s *Server) handleMintPairing(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Next string `json:"next"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	if s.devices == nil {
		writeError(w, http.StatusServiceUnavailable, errNoIdentity)
		return
	}
	pc := pendingCode{next: localPath(req.Next), pairedBy: pairedByCode}
	remote := s.callerKind(r) != ""
	if remote {
		caller, ok := remoteauth.CallerOf(r)
		if !ok || !mayPair(caller) {
			writeMessageError(w, http.StatusForbidden, msg.New("Only this computer, or a device paired with it, can pair another device."))
			return
		}
		pc.addedBy, pc.addedByName = caller.Credential.ID, caller.Name()
	}
	if _, err := s.machineID(true); err != nil {
		jlog.Error("[machineserver] making this machine's identity to pair a device: %v", err)
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	now := s.clock()
	pc.expires = now.Add(pairingCodeLife)
	code, ok := s.pairingState().mintFor(pc, remote, now)
	if !ok {
		writeMessageError(w, http.StatusTooManyRequests, msg.New("Too many pairing codes this hour. Try again later."))
		return
	}
	writeJSON(w, http.StatusOK, mintedCodeResponse{
		Code:      code,
		Display:   displayCode(code),
		ExpiresAt: pc.expires,
		Next:      pc.next,
		Path:      s.requestBase(r) + pairPagePath(code, pc.next, false),
		Links:     s.pairingLinks(code, pc.next),
	})
}

// handleMintOnCredential mints a pairing code for a remote caller on its own
// credential, as handleMintPairing does: Pair a device, on a page that holds no
// grant to the control API (a session's Settings). POST /pair/new
// {"next": …}. The gate has let in only a recognised caller; one on this
// machine mints through the control API, with its token.
func (s *Server) handleMintOnCredential(w http.ResponseWriter, r *http.Request) {
	if s.callerKind(r) == "" {
		writeMessageError(w, http.StatusForbidden, msg.New("Only a device paired with this computer can do that here."))
		return
	}
	s.handleMintPairing(w, r)
}

// pairedDevice is a device as the pairing answer names it.
type pairedDevice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// pairResponse is POST /api/pair's answer. It never holds the credential.
type pairResponse struct {
	Device    pairedDevice `json:"device"`
	Next      string       `json:"next"`
	MachineID string       `json:"machineId"`
}

// handlePair redeems a pairing code, pairing the caller as a new device.
// POST /api/pair {"code": "K7QM-2XPA", "name": optional}, open to anyone the
// guards let through; or, with the pairing password, {"exchange": …,
// "confirmP": …, "name": optional, "next": optional} (password.go), which no
// limit here counts. Every try counts against redeemsPerAddress a minute from
// its caller (pairingKey) and redeemsOverall from all, a right one included. A code is
// spent by its first redemption. The device is named as asked, or for what
// its User-Agent says it is. The credential goes into a cookie (HttpOnly,
// SameSite=Lax, for the base path, Secure over https) and, asked with
// returnCredentialHeader, into credentialHeader.
func (s *Server) handlePair(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.devices == nil {
		writeError(w, http.StatusServiceUnavailable, errNoIdentity)
		return
	}
	var req struct {
		Code string `json:"code"`
		Name string `json:"name"`
		// Exchange and ConfirmP redeem a password exchange (password.go) in
		// place of a code, going on to Next.
		Exchange string `json:"exchange"`
		ConfirmP []byte `json:"confirmP"`
		Next     string `json:"next"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	var pc pendingCode
	if req.Exchange != "" {
		// The guess was counted when it was made (guessPassword).
		ok, err := s.redeemPassword(r, req.Exchange, req.ConfirmP)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, err)
			return
		}
		if !ok {
			m := msg.New("That password is not right. Check it and try again.")
			writeJSON(w, http.StatusBadRequest, errorBody{Error: badPasswordError, Message: &m})
			return
		}
		pc = pendingCode{next: localPath(req.Next), pairedBy: pairedByPassword}
	} else {
		now := s.clock()
		p := s.pairingState()
		if from, _ := callerAddr(r); !p.tryRedeem(pairingKey(from), now) {
			m := msg.New("Too many tries. Wait a minute, then try again.")
			writeJSON(w, http.StatusTooManyRequests, errorBody{Error: tooManyTriesError, Message: &m})
			return
		}
		var ok bool
		if pc, ok = p.take(normalizeCode(req.Code), now); !ok {
			m := msg.New("That code has expired or has been used. Ask for a new one.")
			writeJSON(w, http.StatusBadRequest, errorBody{Error: badCodeError, Message: &m})
			return
		}
	}
	id, err := s.machineID(true)
	if err == nil && id == "" {
		err = errNoIdentity
	}
	if err != nil {
		jlog.Error("[machineserver] making this machine's identity to pair a device: %v", err)
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	ua := r.Header.Get("User-Agent")
	name := cleanDeviceName(req.Name)
	if name == "" {
		name = deviceNameFromUA(ua)
	}
	rec, cred, err := s.devices.add(newDevice{
		Name: name, UserAgent: ua, AddedBy: pc.addedBy, AddedByName: pc.addedByName, PairedBy: pc.pairedBy, Host: r.Host,
		KeepsCredential: r.Header.Get(returnCredentialHeader) == "1",
	})
	if err != nil {
		jlog.Error("[machineserver] pairing a device: %v", err)
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	jlog.Info("[machineserver] paired %q (%s) from %s", rec.Name, rec.ID, logAddr(r))
	s.setDeviceCookie(w, r, id, cred)
	if r.Header.Get(returnCredentialHeader) == "1" {
		w.Header().Set(credentialHeader, cred)
	}
	writeJSON(w, http.StatusCreated, pairResponse{Device: pairedDevice{ID: rec.ID, Name: rec.Name}, Next: pc.next, MachineID: id})
}

// setDeviceCookie gives the browser behind r the credential for the machine
// id, in a cookie its pages cannot read, for another deviceCookieLife; with
// no credential, it clears the cookie.
func (s *Server) setDeviceCookie(w http.ResponseWriter, r *http.Request, id, cred string) {
	path := s.requestBase(r)
	if path == "" {
		path = "/"
	}
	maxAge := int(deviceCookieLife / time.Second)
	if cred == "" {
		maxAge = -1
	}
	// Secure only where the page is https: a LAN address is plain http, where
	// a browser would drop a Secure cookie and the device could never pair.
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure is set wherever the page is https (overHTTPS)
		Name:     deviceCookieName(id),
		Value:    cred,
		Path:     path,
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   s.overHTTPS(r),
	})
}

// overHTTPS is whether the page behind r was served over https: directly, by
// the user's proxy saying so (X-Forwarded-Proto, believed only from an allowed
// host's proxy), or through a tunnel whose link is https.
func (s *Server) overHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	switch s.callerKind(r) {
	case "", ingress.KindLAN:
		return false
	case ingress.KindProxy:
		return strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
	}
	if tag, ok := ingressOf(r); ok {
		if info := tag.tunnel.info.Load(); info != nil {
			return strings.HasPrefix(info.URL, "https://")
		}
	}
	return false
}

// addrHost is the host of a RemoteAddr, or the whole of one without a port.
func addrHost(addr string) string {
	if host, _, err := net.SplitHostPort(addr); err == nil {
		return host
	}
	return addr
}

// cleanDeviceName is a name as given, its control characters dropped, its
// spaces trimmed, and cut to deviceNameLimit characters.
func cleanDeviceName(name string) string {
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, name))
	if runes := []rune(name); len(runes) > deviceNameLimit {
		name = strings.TrimSpace(string(runes[:deviceNameLimit]))
	}
	return name
}

// deviceNameFromUA names a device for what its User-Agent says it is:
// "iPhone · Safari".
func deviceNameFromUA(ua string) string {
	has := func(s string) bool { return strings.Contains(ua, s) }
	var device, browser string
	switch {
	case has("iPhone"):
		device = "iPhone"
	case has("iPad"):
		device = "iPad"
	case has("Android"):
		device = "Android"
	case has("CrOS"):
		device = "ChromeOS"
	case has("Macintosh"), has("Mac OS X"):
		device = "Mac"
	case has("Windows"):
		device = "Windows"
	case has("Linux"):
		device = "Linux"
	}
	switch {
	case has("Edg/"), has("EdgiOS/"), has("EdgA/"):
		browser = "Edge"
	case has("OPR/"):
		browser = "Opera"
	case has("Firefox/"), has("FxiOS/"):
		browser = "Firefox"
	case has("CriOS/"), has("Chrome/"):
		browser = "Chrome"
	case has("Safari/"):
		browser = "Safari"
	}
	switch {
	case device != "" && browser != "":
		return device + " · " + browser
	case device != "":
		return device
	case browser != "":
		return browser
	}
	return "Device"
}

// deviceChecker recognises a paired device (devices.go) by its credential: a
// Bearer one in Authorization, else the cookie a paired browser carries. Its
// caller is the machine's owner, through that device, whose use is noted.
type deviceChecker struct{ s *Server }

func (c deviceChecker) Check(r *http.Request) (remoteauth.Caller, bool, error) {
	s := c.s
	if s.devices == nil {
		return remoteauth.Caller{}, false, nil
	}
	cred := s.deviceCredential(r)
	if cred == "" {
		return remoteauth.Caller{}, false, nil
	}
	rec, ok, err := s.devices.check(cred)
	if !ok || err != nil {
		return remoteauth.Caller{}, ok, err
	}
	_, shown := callerAddr(r)
	s.devices.seen(rec.ID, deviceUse{
		Via: s.callerKind(r), Addr: shown, Host: r.Host,
		Bearer: strings.HasPrefix(r.Header.Get("Authorization"), "Bearer "+deviceCredentialPrefix),
	})
	owner, err := s.devices.ownerID()
	if err != nil {
		return remoteauth.Caller{}, false, err
	}
	return remoteauth.Caller{
		Principal:  remoteauth.Principal{ID: owner, Kind: remoteauth.Owner},
		Credential: remoteauth.Credential{ID: rec.ID, Kind: remoteauth.Device, Name: rec.Name},
	}, true, nil
}

// deviceCredential is the device credential r carries, or "".
func (s *Server) deviceCredential(r *http.Request) string {
	if bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok && strings.HasPrefix(bearer, deviceCredentialPrefix) {
		return bearer
	}
	id, _ := s.machineID(false)
	if id == "" {
		return ""
	}
	if c, err := r.Cookie(deviceCookieName(id)); err == nil {
		return c.Value
	}
	return ""
}

// deviceView is a paired device as GET /api/server/devices lists it.
type deviceView struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	CreatedAt   time.Time  `json:"createdAt"`
	LastSeenAt  *time.Time `json:"lastSeenAt,omitempty"`
	LastSeenVia string     `json:"lastSeenVia,omitempty"`
	LastAddr    string     `json:"lastAddr,omitempty"`
	ExpiresAt   time.Time  `json:"expiresAt"`
	AddedBy     string     `json:"addedBy,omitempty"`
	AddedByName string     `json:"addedByName,omitempty"`
	// PairedBy is how it was paired, "" for before that was kept; Hosts the
	// hosts it has been used at; Stranded whether every one of them is an
	// address this machine no longer has (deviceStore.stranded), which
	// ExpiresAt then reflects.
	PairedBy string   `json:"pairedBy,omitempty"`
	Hosts    []string `json:"hosts,omitempty"`
	Stranded bool     `json:"stranded,omitempty"`
}

// view is rec as the list shows it.
func (d *deviceStore) view(rec deviceRecord) deviceView {
	v := deviceView{
		ID: rec.ID, Name: rec.Name, CreatedAt: rec.CreatedAt,
		LastSeenVia: rec.LastSeenVia, LastAddr: rec.LastAddr, ExpiresAt: d.expiresAt(rec),
		AddedBy: rec.AddedBy, AddedByName: rec.AddedByName,
		PairedBy: rec.PairedBy, Hosts: rec.Hosts, Stranded: d.stranded(rec),
	}
	if !rec.LastSeenAt.IsZero() {
		v.LastSeenAt = &rec.LastSeenAt
	}
	return v
}

// devicesResponse is GET /api/server/devices.
type devicesResponse struct {
	Devices []deviceView `json:"devices"`
}

// handleListDevices lists the paired devices. GET /api/server/devices; this
// machine only (localOnly).
func (s *Server) handleListDevices(w http.ResponseWriter, _ *http.Request) {
	resp := devicesResponse{Devices: []deviceView{}}
	if s.devices != nil {
		for _, rec := range s.devices.list() {
			resp.Devices = append(resp.Devices, s.devices.view(rec))
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

// addedDeviceResponse is POST /api/server/devices: the device, and the
// credential that proves it, the one time it is shown.
type addedDeviceResponse struct {
	Device     deviceView `json:"device"`
	Credential string     `json:"credential"`
}

// deviceName reads {"name": …} from r's body, as cleanDeviceName leaves it,
// answering w itself when there is none.
func deviceName(w http.ResponseWriter, r *http.Request) (string, bool) {
	var req struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return "", false
	}
	name := cleanDeviceName(req.Name)
	if name == "" {
		writeMessageError(w, http.StatusBadRequest, msg.New("A device needs a name."))
		return "", false
	}
	return name, true
}

// handleAddDevice pairs a device with no code, for a client that keeps the
// credential itself (a script). POST /api/server/devices {"name": …}; this
// machine only (localOnly).
func (s *Server) handleAddDevice(w http.ResponseWriter, r *http.Request) {
	name, ok := deviceName(w, r)
	if !ok {
		return
	}
	if s.devices == nil {
		writeError(w, http.StatusServiceUnavailable, errNoIdentity)
		return
	}
	rec, cred, err := s.devices.add(newDevice{Name: name, UserAgent: r.Header.Get("User-Agent"), PairedBy: pairedByAdded})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, addedDeviceResponse{Device: s.devices.view(rec), Credential: cred})
}

// noSuchDevice answers a request naming a device not paired.
func noSuchDevice(w http.ResponseWriter, id string) {
	writeMessageError(w, http.StatusNotFound, msg.New("No paired device has the id {id}.", "id", strconv.Quote(id)))
}

// handleRenameDevice names a device anew. PUT /api/server/devices/{id}
// {"name": …}; this machine only (localOnly).
func (s *Server) handleRenameDevice(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	name, ok := deviceName(w, r)
	if !ok {
		return
	}
	if s.devices == nil {
		noSuchDevice(w, id)
		return
	}
	switch err := s.devices.rename(id, name); {
	case errors.Is(err, errNoSuchDevice):
		noSuchDevice(w, id)
	case err != nil:
		writeError(w, http.StatusInternalServerError, err)
	default:
		writeJSON(w, http.StatusOK, pairedDevice{ID: id, Name: name})
	}
}

// handleRemoveDevice unpairs a device, ending what it holds open (unpair); the
// devices it added stay. DELETE /api/server/devices/{id}; this machine only
// (localOnly).
func (s *Server) handleRemoveDevice(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	if s.unpair(func(rec deviceRecord) bool { return rec.ID == id }) == 0 {
		noSuchDevice(w, id)
		return
	}
	jlog.Info("[machineserver] removed paired device %s", id)
	w.WriteHeader(http.StatusNoContent)
}

// handleRemoveAllDevices unpairs every device, or with ?stranded=1 every
// stranded one (Remove stranded devices). DELETE /api/server/devices; this
// machine only (localOnly).
func (s *Server) handleRemoveAllDevices(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("stranded") == "1" {
		n := 0
		if s.devices != nil {
			n = s.unpair(s.devices.stranded)
		}
		jlog.Info("[machineserver] removed every stranded device (%d)", n)
		writeJSON(w, http.StatusOK, map[string]int{"removed": n})
		return
	}
	n := s.unpair(func(deviceRecord) bool { return true })
	jlog.Info("[machineserver] removed every paired device (%d)", n)
	writeJSON(w, http.StatusOK, map[string]int{"removed": n})
}

// handleForget unpairs the device that asks, and clears its cookie: Forget
// this device, on a remote viewer's page. POST /pair/forget, on the device's
// own credential; a caller with none, or another kind, is refused as not
// paired.
func (s *Server) handleForget(w http.ResponseWriter, r *http.Request) {
	caller, ok := remoteauth.CallerOf(r)
	if !ok || caller.Credential.Kind != remoteauth.Device {
		writeNotPaired(w)
		return
	}
	id := caller.Credential.ID
	w.Header().Set("Cache-Control", "no-store")
	if machine, _ := s.machineID(false); machine != "" {
		s.setDeviceCookie(w, r, machine, "")
	}
	s.unpair(func(rec deviceRecord) bool { return rec.ID == id })
	jlog.Info("[machineserver] paired device %s forgot itself", id)
	w.WriteHeader(http.StatusNoContent)
}
