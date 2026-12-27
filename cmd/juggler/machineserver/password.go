//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"time"
	"unicode/utf8"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/atomicio"
	"juggler/internal/jlog"
	"juggler/internal/passwordwords"
)

// The pairing password: a third way for a device to pair, beside a code and
// asking to connect. The owner sets it on this machine; a device that knows it
// runs SPAKE2+ (remoteauth) with the server, so the password never crosses the
// network, and redeems the exchange on POST /api/pair for a credential of its
// own, as a code would. The password pairs a device and does nothing else: no
// request is ever let in on it.
//
// The exchange, all open to anyone the guards let through (isOpenPath):
//
//  1. POST /api/pair/password {} → {exchange, salt, iterations}: opens an
//     exchange, in memory, for passwordExchangeLife.
//  2. POST /api/pair/password {exchange, shareP} → {shareV, confirmV}: the
//     guess, counted against the limits before it is answered, since confirmV
//     lets the caller test its guess offline.
//  3. POST /api/pair {exchange, confirmP, name?, next?}: pairs the device if
//     confirmP is right (handlePair).

// passwordFileName is the file the password's verifier is kept in, under the
// config dir.
const passwordFileName = "pairing.json"

// passwordIterations is the PBKDF2 count a password is set with: about half a
// second of the page's own PBKDF2 on a mid-range phone. Kept per password, so
// raising it changes only passwords set after.
const passwordIterations = 60000

// passwordMinLength is the shortest password set, in characters. Guessing is
// bounded online, so there are no rules but length.
const passwordMinLength = 8

// passwordSuggestedWords is how many words a suggested password has: 44 bits.
const passwordSuggestedWords = 4

// The limits on guessing (step 2), on every way in together: per caller
// (pairingKey), over all callers, and the breaker, which pauses password
// pairing after passwordBreakerTries guesses that paired nothing since the
// last that did, or since the owner last resumed it.
const (
	passwordTriesPerCaller     = 5
	passwordTriesPerCallerSpan = 15 * time.Minute
	passwordTriesOverall       = 20
	passwordTriesOverallSpan   = time.Hour
	passwordBreakerTries       = 100
)

// passwordExchangeLife is how long an exchange may be carried on, and
// passwordExchangesOpen and passwordExchangesPerCaller how many yet to be
// guessed in may be open at once, in all and from one caller.
const (
	passwordExchangeLife       = 60 * time.Second
	passwordExchangesOpen      = 32
	passwordExchangesPerCaller = 4
)

// passwordFromLimit is how many callers the breaker's tally names at most.
const passwordFromLimit = 16

// POST /api/pair's and /api/pair/password's refusals of a password.
const (
	badPasswordError    = "bad-password"
	badExchangeError    = "bad-exchange"
	passwordPausedError = "password-paused"
	noPasswordError     = "no-password"
)

// passwordVerifier is what is kept of a password: SPAKE2+'s w0 and L, never
// the password, and what derives them from it.
type passwordVerifier struct {
	Alg        string    `json:"alg"`
	Salt       []byte    `json:"salt"`
	Iterations int       `json:"iterations"`
	W0         []byte    `json:"w0"`
	L          []byte    `json:"L"`
	SetAt      time.Time `json:"setAt"`
}

// passwordFile is ~/.juggler/pairing.json: the password, when one is set, and
// the breaker's count, which a restart must not reset.
type passwordFile struct {
	Password *passwordVerifier `json:"password,omitempty"`
	// Tries is how many guesses have paired nothing since the last that did,
	// or since the breaker was last resumed; TriesFrom, where they came from
	// (passwordFrom), for the most-tried callers.
	Tries     int            `json:"tries,omitempty"`
	TriesFrom map[string]int `json:"triesFrom,omitempty"`
}

// passwordExchange is an exchange under way: whom it is with (pairingKey),
// until when, the password it runs against (by when it was set), and once the
// caller has guessed, the server's side, waiting for confirmP.
type passwordExchange struct {
	key      string
	from     string
	expires  time.Time
	setAt    time.Time
	exchange *remoteauth.PasswordExchange
}

// passwordState is the password (its file), the exchanges open and the
// limits on guessing. Exchanges and windows are in memory only.
type passwordState struct {
	path string

	// lock is held, by a send, around every read and change of what follows.
	lock   chan struct{}
	loaded bool
	// broken is a file that exists but could not be read: password pairing is
	// refused, and nothing is written over it, until it can be.
	broken    error
	file      passwordFile
	exchanges map[string]*passwordExchange
	perCaller rateWindow
	overall   rateWindow
	// logged is how often a caller's guesses are logged: once a minute.
	logged rateWindow
}

// passwords is the server's password state, made on first use.
func (s *Server) passwords() *passwordState {
	s.passwordOnce.Do(func() {
		s.password = &passwordState{
			path:      s.passwordPath,
			lock:      make(chan struct{}, 1),
			exchanges: map[string]*passwordExchange{},
			perCaller: rateWindow{limit: passwordTriesPerCaller, span: passwordTriesPerCallerSpan},
			overall:   rateWindow{limit: passwordTriesOverall, span: passwordTriesOverallSpan},
			logged:    rateWindow{limit: 1, span: time.Minute},
		}
	})
	return s.password
}

func (p *passwordState) hold() func() {
	p.lock <- struct{}{}
	return func() { <-p.lock }
}

// load reads the file, once. Called with the lock held. A server with no path
// keeps the password in memory only; a file that does not exist is no
// password.
func (p *passwordState) load() error {
	if p.loaded {
		return nil
	}
	if p.path == "" {
		p.loaded = true
		return nil
	}
	wasBroken := p.broken != nil
	p.broken = nil
	p.file = passwordFile{}
	data, err := atomicio.RobustReadFile(p.path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		p.broken = err
	default:
		if err := json.Unmarshal(data, &p.file); err != nil {
			p.broken = fmt.Errorf("%s: %w", p.path, err)
		} else if v := p.file.Password; v != nil && v.Alg != remoteauth.PasswordAlg {
			p.broken = fmt.Errorf("%s: a password of a kind this server does not know (%q)", p.path, v.Alg)
		} else if v != nil && (v.Iterations < 1 || v.Iterations > remoteauth.PasswordIterationsLimit) {
			// No device would derive with it: refused here, not by each device.
			p.broken = fmt.Errorf("%s: a password set with %d PBKDF2 iterations, outside 1 to %d", p.path, v.Iterations, remoteauth.PasswordIterationsLimit)
		}
	}
	if p.broken != nil {
		if !wasBroken {
			jlog.Error("[machineserver] reading the pairing password: %v; password pairing is refused until it can be read", p.broken)
		}
		return p.broken
	}
	p.loaded = true
	return nil
}

// write replaces the file with the state as it stands. Called with the lock
// held, the state loaded.
func (p *passwordState) write() error {
	if p.path == "" {
		return nil
	}
	data, err := json.MarshalIndent(p.file, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p.path), 0o700); err != nil {
		return err
	}
	return atomicio.WriteFile(p.path, data, 0o600)
}

// passwordFrom is where a caller's guesses are said to come from: the address
// it is shown from, else "tunnel" (a link, or a relay naming none).
func passwordFrom(r *http.Request) string {
	if _, shown := callerAddr(r); shown != "" {
		return shown
	}
	return "tunnel"
}

// mostTried is the caller the breaker's tally names most, "" for none.
func (f passwordFile) mostTried() string {
	best, n := "", 0
	for from, c := range f.TriesFrom {
		if c > n || (c == n && from < best) {
			best, n = from, c
		}
	}
	return best
}

// passwordStatus is GET /api/server/pairing/password's answer.
type passwordStatus struct {
	Set   bool       `json:"set"`
	SetAt *time.Time `json:"setAt,omitempty"`
	// Broken is pairing.json unreadable: no password pairs until it is fixed.
	Broken bool `json:"broken,omitempty"`
	// Paused is the breaker tripped, Tries its count and From the caller it
	// counted most of.
	Paused bool   `json:"paused,omitempty"`
	Tries  int    `json:"tries,omitempty"`
	From   string `json:"from,omitempty"`
	// TriesLastHour is the guesses that paired nothing in the last hour.
	TriesLastHour int `json:"triesLastHour,omitempty"`
	// PairedDevices is how many paired devices joined with the password.
	PairedDevices int `json:"pairedDevices"`
}

// status is the password as it stands.
func (s *Server) passwordStatus() passwordStatus {
	p := s.passwords()
	var st passwordStatus
	func() {
		defer p.hold()()
		if err := p.load(); err != nil {
			st.Broken = true
			return
		}
		if v := p.file.Password; v != nil {
			st.Set = true
			at := v.SetAt
			st.SetAt = &at
		}
		st.Tries = p.file.Tries
		st.Paused = p.file.Tries >= passwordBreakerTries
		st.From = p.file.mostTried()
		st.TriesLastHour = len(p.overall.recent("", s.clock()))
	}()
	if s.devices != nil {
		for _, rec := range s.devices.list() {
			if rec.PairedBy == pairedByPassword {
				st.PairedDevices++
			}
		}
	}
	return st
}

// passwordSet is whether a password is set, and readable: what /api/version
// and the pairing page say.
func (s *Server) passwordSet() bool {
	if s.devices == nil {
		return false
	}
	p := s.passwords()
	defer p.hold()()
	return p.load() == nil && p.file.Password != nil
}

// setPassword makes password the pairing password (or, "", clears it), which
// ends every exchange under way and resumes the breaker; with removeOld, the
// devices paired with the password before are removed too. It answers how
// many were.
func (s *Server) setPassword(password string, removeOld bool) (int, error) {
	var v *passwordVerifier
	if password != "" {
		salt := make([]byte, 16)
		if _, err := rand.Read(salt); err != nil {
			return 0, err
		}
		w0, l, err := remoteauth.PasswordVerifier(password, salt, passwordIterations)
		if err != nil {
			return 0, err
		}
		v = &passwordVerifier{Alg: remoteauth.PasswordAlg, Salt: salt, Iterations: passwordIterations, W0: w0, L: l, SetAt: s.clock().UTC()}
	}
	p := s.passwords()
	err := func() error {
		defer p.hold()()
		if err := p.load(); err != nil {
			return err
		}
		before := p.file
		p.file = passwordFile{Password: v}
		if err := p.write(); err != nil {
			p.file = before
			return err
		}
		clear(p.exchanges)
		return nil
	}()
	if err != nil {
		return 0, err
	}
	if !removeOld {
		return 0, nil
	}
	return s.unpair(func(rec deviceRecord) bool { return rec.PairedBy == pairedByPassword }), nil
}

// handleGetPassword serves the password's status. GET
// /api/server/pairing/password; this machine only (localOnly).
func (s *Server) handleGetPassword(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.passwordStatus())
}

// handleSetPassword sets the pairing password. PUT
// /api/server/pairing/password {"password": …, "removeOld": bool}; this
// machine only (localOnly). removeOld removes the devices paired with the
// password before.
func (s *Server) handleSetPassword(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Password  string `json:"password"`
		RemoveOld bool   `json:"removeOld"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<12)).Decode(&req); err != nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	if utf8.RuneCountInString(req.Password) < passwordMinLength {
		writeMessageError(w, http.StatusBadRequest, msg.New("A pairing password needs at least {count} characters.", "count", passwordMinLength))
		return
	}
	s.answerPasswordChange(w, req.Password, req.RemoveOld)
}

// handleClearPassword clears the pairing password. DELETE
// /api/server/pairing/password[?removeOld=1]; this machine only (localOnly).
func (s *Server) handleClearPassword(w http.ResponseWriter, r *http.Request) {
	s.answerPasswordChange(w, "", r.URL.Query().Get("removeOld") == "1")
}

// answerPasswordChange sets or clears the password and answers with the
// status and how many devices went.
func (s *Server) answerPasswordChange(w http.ResponseWriter, password string, removeOld bool) {
	if s.devices == nil {
		writeError(w, http.StatusServiceUnavailable, errNoIdentity)
		return
	}
	// A password is set with the machine's identity made, so /api/version
	// names the machine id a device's exchange is bound to from then on.
	if password != "" {
		if _, err := s.machineID(true); err != nil {
			jlog.Error("[machineserver] making this machine's identity for a pairing password: %v", err)
			writeError(w, http.StatusInternalServerError, err)
			return
		}
	}
	removed, err := s.setPassword(password, removeOld)
	if err != nil {
		jlog.Error("[machineserver] setting the pairing password: %v", err)
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if password == "" {
		jlog.Info("[machineserver] pairing password cleared (%d devices removed)", removed)
	} else {
		jlog.Info("[machineserver] pairing password set (%d devices removed)", removed)
	}
	writeJSON(w, http.StatusOK, struct {
		passwordStatus
		Removed int `json:"removed"`
	}{s.passwordStatus(), removed})
}

// handleResumePassword resumes password pairing after the breaker paused it.
// POST /api/server/pairing/password/resume; this machine only (localOnly).
func (s *Server) handleResumePassword(w http.ResponseWriter, _ *http.Request) {
	p := s.passwords()
	err := func() error {
		defer p.hold()()
		if err := p.load(); err != nil {
			return err
		}
		before := p.file
		p.file.Tries, p.file.TriesFrom = 0, nil
		if err := p.write(); err != nil {
			p.file = before
			return err
		}
		return nil
	}()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	jlog.Info("[machineserver] password pairing resumed")
	writeJSON(w, http.StatusOK, s.passwordStatus())
}

// handleSuggestPassword suggests a password: passwordSuggestedWords random
// words. GET /api/server/pairing/password/suggestion; this machine only
// (localOnly), as setting one is.
func (s *Server) handleSuggestPassword(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]string{"password": passwordwords.New(passwordSuggestedWords)})
}

// passwordOpened is step 1's answer.
type passwordOpened struct {
	Exchange   string `json:"exchange"`
	Salt       []byte `json:"salt"`
	Iterations int    `json:"iterations"`
}

// passwordAnswered is step 2's answer.
type passwordAnswered struct {
	ShareV   []byte `json:"shareV"`
	ConfirmV []byte `json:"confirmV"`
}

// handlePasswordExchange is steps 1 and 2 of pairing with the password. POST
// /api/pair/password {} or {"exchange": …, "shareP": …}, open to anyone the
// guards let through.
func (s *Server) handlePasswordExchange(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		Exchange string `json:"exchange"`
		ShareP   []byte `json:"shareP"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<12)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	if s.devices == nil {
		writeError(w, http.StatusServiceUnavailable, errNoIdentity)
		return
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
	key, _ := callerAddr(r)
	key = pairingKey(key)
	now := s.clock()
	if req.Exchange == "" {
		s.openPasswordExchange(w, key, passwordFrom(r), now)
		return
	}
	s.guessPassword(w, r, key, req.Exchange, req.ShareP, remoteauth.PasswordContext(id), now)
}

// writePasswordRefusal answers a refusal of pairing with the password.
func writePasswordRefusal(w http.ResponseWriter, status int, code string, m msg.Message) {
	writeJSON(w, status, errorBody{Error: code, Message: &m})
}

// refuseState answers a password that cannot be tried now: none set,
// the file unreadable, or the breaker tripped. Called with the lock held, the
// state loaded or broken; reports whether it answered.
func (p *passwordState) refuseState(w http.ResponseWriter, loadErr error) bool {
	switch {
	case loadErr != nil:
		writePasswordRefusal(w, http.StatusServiceUnavailable, noPasswordError, msg.New("Password pairing is not available on this computer. Pair with a code instead."))
	case p.file.Password == nil:
		writePasswordRefusal(w, http.StatusConflict, noPasswordError, msg.New("This computer has no pairing password. Pair with a code instead."))
	case p.file.Tries >= passwordBreakerTries:
		writePasswordRefusal(w, http.StatusForbidden, passwordPausedError, msg.New("Password pairing is paused after too many wrong tries. Pair with a code, or ask the owner to turn it back on."))
	default:
		return false
	}
	return true
}

// dropExpired forgets every exchange past its life. Called with the lock held.
func (p *passwordState) dropExpired(now time.Time) {
	for id, ex := range p.exchanges {
		if !now.Before(ex.expires) {
			delete(p.exchanges, id)
		}
	}
}

// openPasswordExchange is step 1.
func (s *Server) openPasswordExchange(w http.ResponseWriter, key, from string, now time.Time) {
	p := s.passwords()
	defer p.hold()()
	if p.refuseState(w, p.load()) {
		return
	}
	p.dropExpired(now)
	// Only exchanges yet to be guessed in are counted: those guessed are as
	// many as the limits on guessing let be.
	open, mine := 0, 0
	for _, ex := range p.exchanges {
		if ex.exchange == nil {
			open++
			if ex.key == key {
				mine++
			}
		}
	}
	if open >= passwordExchangesOpen || mine >= passwordExchangesPerCaller {
		m := msg.New("Too many tries. Wait a minute, then try again.")
		writeJSON(w, http.StatusTooManyRequests, errorBody{Error: tooManyTriesError, Message: &m})
		return
	}
	id := randomHex(16)
	v := p.file.Password
	p.exchanges[id] = &passwordExchange{key: key, from: from, expires: now.Add(passwordExchangeLife), setAt: v.SetAt}
	writeJSON(w, http.StatusOK, passwordOpened{Exchange: id, Salt: v.Salt, Iterations: v.Iterations})
}

// guessPassword is step 2: the guess, counted before it is answered.
func (s *Server) guessPassword(w http.ResponseWriter, r *http.Request, key, id string, shareP, context []byte, now time.Time) {
	p := s.passwords()
	defer p.hold()()
	if p.refuseState(w, p.load()) {
		return
	}
	p.dropExpired(now)
	ex, ok := p.exchanges[id]
	if !ok || ex.exchange != nil || ex.key != key || !ex.setAt.Equal(p.file.Password.SetAt) {
		writePasswordRefusal(w, http.StatusBadRequest, badExchangeError, msg.New("That try has expired. Try again."))
		return
	}
	if !p.perCaller.room(key, now) || !p.overall.room("", now) {
		m := msg.New("Too many wrong passwords. Wait a while, then try again, or pair with a code.")
		writeJSON(w, http.StatusTooManyRequests, errorBody{Error: tooManyTriesError, Message: &m})
		return
	}
	v := p.file.Password
	exchange, shareV, confirmV, err := remoteauth.RespondPassword(context, v.W0, v.L, shareP)
	if err != nil {
		writePasswordRefusal(w, http.StatusBadRequest, badExchangeError, msg.New("That try has expired. Try again."))
		return
	}
	// The guess is counted, and lasts, before it is answered.
	before := p.file
	p.file.Tries++
	p.file.TriesFrom = countFrom(p.file.TriesFrom, ex.from)
	if err := p.write(); err != nil {
		p.file = before
		jlog.Error("[machineserver] counting a password try: %v", err)
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	p.perCaller.hit(key, now)
	p.overall.hit("", now)
	ex.exchange = exchange
	if p.logged.room(key, now) {
		p.logged.hit(key, now)
		jlog.Info("[machineserver] pairing password tried from %s (%d without pairing since the last that did)", logAddr(r), p.file.Tries)
	}
	if p.file.Tries == passwordBreakerTries {
		jlog.Error("[machineserver] password pairing paused after %d tries that paired nothing, most from %s; resume it on this computer", p.file.Tries, p.file.mostTried())
	}
	writeJSON(w, http.StatusOK, passwordAnswered{ShareV: shareV, ConfirmV: confirmV})
}

// countFrom is counts with one more try from from, naming at most
// passwordFromLimit callers: a new one past that takes the place of the least.
func countFrom(counts map[string]int, from string) map[string]int {
	out := make(map[string]int, len(counts)+1)
	for k, n := range counts {
		out[k] = n
	}
	if _, ok := out[from]; !ok && len(out) >= passwordFromLimit {
		least, n := "", -1
		for k, c := range out {
			if n < 0 || c < n || (c == n && k > least) {
				least, n = k, c
			}
		}
		delete(out, least)
	}
	out[from]++
	return out
}

// redeemPassword is step 3, for handlePair: spends the exchange, and reports
// whether confirmP proves the caller ran it with the password. A right one
// resumes the breaker's count and takes the guess back from the limits.
func (s *Server) redeemPassword(r *http.Request, id string, confirmP []byte) (bool, error) {
	key, _ := callerAddr(r)
	key = pairingKey(key)
	now := s.clock()
	p := s.passwords()
	defer p.hold()()
	if err := p.load(); err != nil {
		return false, err
	}
	p.dropExpired(now)
	ex, ok := p.exchanges[id]
	delete(p.exchanges, id)
	if !ok || ex.exchange == nil || ex.key != key || p.file.Password == nil || !ex.setAt.Equal(p.file.Password.SetAt) {
		return false, nil
	}
	if !ex.exchange.Confirm(confirmP) {
		return false, nil
	}
	p.perCaller.unhit(key)
	p.overall.unhit("")
	if p.file.Tries > 0 {
		before := p.file
		p.file.Tries, p.file.TriesFrom = 0, nil
		if err := p.write(); err != nil {
			p.file = before
			jlog.Error("[machineserver] resetting the password tries: %v", err)
		}
	}
	return true, nil
}
