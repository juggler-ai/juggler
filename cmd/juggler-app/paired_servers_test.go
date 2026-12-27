//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/apipaths"
	"juggler/internal/userpaths"
	"juggler/internal/userpaths/userpathstest"
)

// A server that pairs devices (its GET /api/version says pairing, and the
// machine id a client keeps its credential under) lets the app in on a
// device's credential it keeps here, in paired-servers.json: the window's own
// sessions page asks for a code the first time, and every page the app loads
// from that server after it goes on a ticket minted with the credential.

// testIdentity is a machine identity: a key, and its self-signed certificate,
// whose SHA-256 is the machine id (as a machine server's peer identity is).
type testIdentity struct {
	key  *ecdsa.PrivateKey
	cert []byte
	id   string
}

// newTestIdentity mints one.
func newTestIdentity() testIdentity {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	tpl := x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(1, 0, 0)}
	cert, err := x509.CreateCertificate(rand.Reader, &tpl, &tpl, &key.PublicKey, key)
	if err != nil {
		panic(err)
	}
	sum := sha256.Sum256(cert)
	return testIdentity{key: key, cert: cert, id: base64.RawURLEncoding.EncodeToString(sum[:])}
}

// prove answers POST /api/pair/prove as a machine server with this identity.
func (i testIdentity) prove(w http.ResponseWriter, r *http.Request) {
	var body struct{ Nonce string }
	_ = json.NewDecoder(r.Body).Decode(&body)
	digest := sha256.Sum256(remoteauth.ProofMessage(r.Host, body.Nonce))
	sig, err := ecdsa.SignASN1(rand.Reader, i.key, digest[:])
	if err != nil {
		panic(err)
	}
	writeJSON(w, http.StatusOK, remoteauth.MachineProof{Certificate: i.cert, Signature: sig})
}

// pairingIdentity is the pairing server by URL's identity, and pairingMachine
// the machine id it answers with.
var (
	pairingIdentity = newTestIdentity()
	pairingMachine  = pairingIdentity.id
)

// goodCode is the code the pairing server by URL takes, and goodCredential
// the credential it hands for it.
const (
	goodCode       = "K7QM-2XPA"
	goodCredential = "jdv1_0123456789abcdef_secret"
)

// askedNumber is the number the pairing server by URL gives a request.
const askedNumber = "47"

// pairingServer is a server by URL that pairs, as a stand-in for a machine
// server: it proves its machine id with pairingIdentity (or, as an impostor,
// with another key), pairs on goodCode, handing goodCredential to a caller
// that asks for it back, and mints a ticket on that credential while it
// accepts it. A request to connect is answered as answer says: pending,
// approved (with goodCode), declined, or gone (404).
type pairingServer struct {
	url string
	// accepts is whether it still accepts goodCredential.
	accepts atomic.Bool
	// unnamed is a server with no machine identity until it first pairs a
	// device, whose GET /api/version names no machine id until then.
	unnamed atomic.Bool
	// identity proves the machine id; an impostor's is not the machine's.
	identity testIdentity
	// minted counts the tickets minted, which are numbered.
	minted atomic.Int64
	// answer is how a request to connect is going; requested is the name of
	// each request made, and cancelled each request withdrawn.
	answer    atomic.Value
	requested chan string
	cancelled chan string
	// asked is the Authorization of every ticket asked for, and paired the
	// return-credential header and name of every code redeemed.
	asked  chan string
	paired chan [2]string
	// boards is the pinboards its sessions hold, by id. A DELETE of one takes
	// it away only on goodCredential, as a machine server's auth gate refuses
	// a remote caller with none; forgot is the Authorization of every DELETE.
	boards sync.Map
	forgot chan string
	// password is the pairing password it pairs on too, set before it serves
	// (withPassword): its GET /api/version says pairingPassword then. opened
	// is an exchange having been opened, which makes an unnamed server its
	// identity, as a machine server's step 1 does; guessed counts step 2.
	password *passwordVerifierForTest
	opened   atomic.Bool
	guessed  atomic.Int64
}

// passwordVerifierForTest is what a pairing server by URL keeps of its
// password, and its one exchange under way.
type passwordVerifierForTest struct {
	salt         []byte
	w0, record   []byte
	exchangeLock chan struct{}
	exchange     *remoteauth.PasswordExchange
}

// testPassword is the pairing password withPassword gives a pairing server.
const testPassword = "correct horse battery staple"

// withPassword gives a pairing server the pairing password testPassword.
func withPassword(p *pairingServer) {
	salt := []byte("0123456789abcdef")
	w0, record, err := remoteauth.PasswordVerifier(testPassword, salt, testPasswordIterations)
	if err != nil {
		panic(err)
	}
	p.password = &passwordVerifierForTest{salt: salt, w0: w0, record: record, exchangeLock: make(chan struct{}, 1)}
}

// testPasswordIterations keeps PBKDF2 quick in tests.
const testPasswordIterations = 1000

// passwordStep answers POST /api/pair/password: step 1 opens the one
// exchange, step 2 answers its guess, as a machine server does.
func (p *pairingServer) passwordStep(w http.ResponseWriter, r *http.Request) {
	if p.password == nil {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "no-password", "message": map[string]any{"key": "This computer has no pairing password. Pair with a code instead."}})
		return
	}
	var body struct {
		Exchange string `json:"exchange"`
		ShareP   []byte `json:"shareP"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body.Exchange == "" {
		p.opened.Store(true)
		writeJSON(w, http.StatusOK, map[string]any{"exchange": "x1", "salt": p.password.salt, "iterations": testPasswordIterations})
		return
	}
	p.guessed.Add(1)
	ex, shareV, confirmV, err := remoteauth.RespondPassword(remoteauth.PasswordContext(pairingMachine), p.password.w0, p.password.record, body.ShareP)
	if err != nil || body.Exchange != "x1" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "bad-exchange"})
		return
	}
	p.password.exchangeLock <- struct{}{}
	p.password.exchange = ex
	<-p.password.exchangeLock
	writeJSON(w, http.StatusOK, map[string]any{"shareV": shareV, "confirmV": confirmV})
}

// passwordConfirmed is whether confirmP finishes the exchange step 2 answered.
func (p *pairingServer) passwordConfirmed(confirmP []byte) bool {
	if p.password == nil {
		return false
	}
	p.password.exchangeLock <- struct{}{}
	defer func() { <-p.password.exchangeLock }()
	ok := p.password.exchange != nil && p.password.exchange.Confirm(confirmP)
	p.password.exchange = nil
	return ok
}

func newPairingServer(t *testing.T, setUp ...func(*pairingServer)) *pairingServer {
	t.Helper()
	p := &pairingServer{
		identity: pairingIdentity, asked: make(chan string, 16), paired: make(chan [2]string, 16),
		requested: make(chan string, 16), cancelled: make(chan string, 16), forgot: make(chan string, 16),
	}
	p.answer.Store("pending")
	for _, f := range setUp {
		f(p)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, apipaths.SessionPinboardBoards) {
			p.forgot <- r.Header.Get("Authorization")
			if !p.accepts.Load() || r.Header.Get("Authorization") != "Bearer "+goodCredential {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "not-paired"})
				return
			}
			p.boards.Delete(r.URL.Query().Get("board"))
			writeJSON(w, http.StatusOK, map[string]any{})
			return
		}
		switch r.URL.Path {
		case "/api/version":
			id := pairingMachine
			if p.unnamed.Load() && !p.accepts.Load() && !p.opened.Load() {
				id = ""
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"version": "v1.0.0", "protocolVersion": 1, "embedVersion": 1, "name": byURLName,
				"pairing": true, "pairingPassword": p.password != nil, "machineId": id,
			})
		case "/api/pair/password":
			p.passwordStep(w, r)
		case "/api/pair/prove":
			p.identity.prove(w, r)
		case "/api/pair/requests":
			var body struct{ Name string }
			_ = json.NewDecoder(r.Body).Decode(&body)
			p.requested <- body.Name
			writeJSON(w, http.StatusCreated, map[string]any{"id": "r1", "secret": "s1", "number": askedNumber, "expiresAt": time.Now().Add(5 * time.Minute)})
		case "/api/pair/requests/r1":
			if r.Header.Get("X-Juggler-Request-Secret") != "s1" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if r.Method == http.MethodDelete {
				p.cancelled <- "r1"
				w.WriteHeader(http.StatusNoContent)
				return
			}
			switch state := p.answer.Load().(string); state {
			case "gone":
				writeJSON(w, http.StatusNotFound, map[string]any{"error": "no-such-request"})
			case "approved":
				writeJSON(w, http.StatusOK, map[string]any{"state": state, "code": goodCode, "next": "/"})
			default:
				writeJSON(w, http.StatusOK, map[string]any{"state": state})
			}
		case "/api/pair":
			var body struct {
				Code, Name, Exchange string
				ConfirmP             []byte
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			p.paired <- [2]string{r.Header.Get("X-Juggler-Return-Credential"), body.Name}
			if body.Exchange != "" && !p.passwordConfirmed(body.ConfirmP) {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "bad-password"})
				return
			}
			if body.Exchange == "" && body.Code != goodCode {
				writeJSON(w, http.StatusBadRequest, map[string]any{
					"error":   "bad-code",
					"message": map[string]any{"key": "That code has expired or has been used. Ask for a new one."},
				})
				return
			}
			p.accepts.Store(true)
			w.Header().Set("X-Juggler-Credential", goodCredential)
			writeJSON(w, http.StatusCreated, map[string]any{"device": map[string]any{"id": "0123456789abcdef", "name": body.Name}, "next": "/", "machineId": pairingMachine})
		case "/api/pair/ticket":
			p.asked <- r.Header.Get("Authorization")
			if !p.accepts.Load() || r.Header.Get("Authorization") != "Bearer "+goodCredential {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "not-paired"})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ticket": fmt.Sprintf("ticket-%d", p.minted.Add(1)), "expiresAt": "2026-12-20T12:00:00Z"})
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	t.Cleanup(srv.Close)
	p.url = srv.URL
	return p
}

// frameTicket is what the outer page of window id is answered asking for a
// ticket to frame its server's page on.
func frameTicket(t *testing.T, a *appState, id string) (int, map[string]any) {
	t.Helper()
	rec := controlAs(a, id, id, "frame-ticket")
	var got map[string]any
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("frame-ticket answered %s: %v", rec.Body, err)
		}
	}
	return rec.Code, got
}

// TestSwitchServerAsksToPairAnUnpairedServer: switched to a server that pairs,
// with no credential for it here, the window frames it all the same, and its
// sessions page, asking for a ticket to frame it on, is told to ask for a
// code. The code it is given is redeemed by the app, which asks for the
// credential back and names this computer; a wrong one is refused with what
// the server said. From then on a ticket is minted on the credential — until
// the server refuses it, when the page is told to ask for a code again. A
// server that does not pair is framed with no ticket.
func TestSwitchServerAsksToPairAnUnpairedServer(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	shown := viewsShown(t)
	local, on := localServer(t, a)
	server := newPairingServer(t)
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{serverURL: local, server: on}})

	if rec := controlRequest(a, http.MethodPost, "/win/w1/switch-server?url="+url.QueryEscape(server.url)); rec.Code != http.StatusNoContent {
		t.Fatalf("switch-server = %d %s", rec.Code, rec.Body)
	}
	if s := <-shown; s.view.framed != server.url || s.view.framedMachine != pairingMachine {
		t.Fatalf("switch-server showed %+v; want %s framed, as machine %s", s.view, server.url, pairingMachine)
	}
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["pair"] != true || got["ticket"] != nil {
		t.Fatalf("frame-ticket with no credential = %d %v; want {pair: true}", code, got)
	}

	rec := controlAs(a, "w1", "w1", "pair-server?code=WRONG")
	var refusal struct {
		Error   string         `json:"error"`
		Message map[string]any `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &refusal); rec.Code != http.StatusBadRequest || err != nil || refusal.Message["key"] != "That code has expired or has been used. Ask for a new one." {
		t.Errorf("pair-server with a wrong code = %d %s; want 400 with the server's message", rec.Code, rec.Body)
	}
	<-server.paired
	if rec := controlAs(a, "w1", "w1", "pair-server?code="+url.QueryEscape(goodCode)); rec.Code != http.StatusNoContent {
		t.Fatalf("pair-server with the code = %d %s", rec.Code, rec.Body)
	}
	host, _ := os.Hostname()
	host = strings.TrimSuffix(host, ".local")
	if got := <-server.paired; got[0] != "1" || got[1] != host {
		t.Errorf("the code was redeemed asking %q for the credential, named %q; want it asked for, named %q", got[0], got[1], host)
	}

	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["ticket"] != "ticket-1" || got["pair"] != nil {
		t.Fatalf("frame-ticket once paired = %d %v; want the ticket minted", code, got)
	}
	drain(server.asked)
	server.accepts.Store(false)
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["pair"] != true {
		t.Errorf("frame-ticket on a credential refused = %d %v; want {pair: true}", code, got)
	}

	registerFramed(a, "w2", serverByURL(t, true, nil), local, on)
	if code, got := frameTicket(t, a, "w2"); code != http.StatusOK || len(got) != 0 {
		t.Errorf("frame-ticket on a server that does not pair = %d %v; want {}", code, got)
	}
	registerWindow(a, &winEntry{id: "w3", role: roleMain, view: windowView{serverURL: local, server: on}})
	if rec := controlAs(a, "w3", "w3", "pair-server?code=x"); rec.Code != http.StatusConflict {
		t.Errorf("pair-server from a window framing nothing = %d; want 409", rec.Code)
	}
}

// TestAServerWithNoIdentityYetAsksToPair: a server that pairs but has paired
// nothing yet names no machine id, having no identity to make it of. The
// window's page is told to ask for a code all the same, and once paired the
// app keeps the credential under the id the pairing answered with and mints
// its tickets on it.
func TestAServerWithNoIdentityYetAsksToPair(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	shown := viewsShown(t)
	local, on := localServer(t, a)
	server := newPairingServer(t)
	server.unnamed.Store(true)
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{serverURL: local, server: on}})

	if rec := controlRequest(a, http.MethodPost, "/win/w1/switch-server?url="+url.QueryEscape(server.url)); rec.Code != http.StatusNoContent {
		t.Fatalf("switch-server = %d %s", rec.Code, rec.Body)
	}
	if s := <-shown; s.view.framed != server.url {
		t.Fatalf("switch-server showed %+v; want %s framed", s.view, server.url)
	}
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["pair"] != true {
		t.Fatalf("frame-ticket from a server with no machine id yet = %d %v; want {pair: true}", code, got)
	}
	if rec := controlAs(a, "w1", "w1", "pair-server?code="+url.QueryEscape(goodCode)); rec.Code != http.StatusNoContent {
		t.Fatalf("pair-server with the code = %d %s", rec.Code, rec.Body)
	}
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["ticket"] == nil {
		t.Errorf("frame-ticket once paired = %d %v; want a ticket", code, got)
	}
	if got := newPairedServers().credential(pairingMachine); got != goodCredential {
		t.Errorf("kept %q under %s; want the credential", got, pairingMachine)
	}
}

// controlBody posts action, with body, to window id's control path holding
// the window's own secret.
func controlBody(a *appState, id, action, body string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	a.handleControl(rec, httptest.NewRequest(http.MethodPost, "/"+controlSecretOf(a, id)+"/win/"+id+"/"+action, strings.NewReader(body)))
	return rec
}

// TestPairingByPassword: a server with a pairing password says so in GET
// /api/version, and a window framing it with no credential for it here has
// its page told to ask for the password first. The app runs the exchange
// itself: a wrong password is known from the server's confirmation, so it is
// never redeemed (POST /api/pair is not reached) and nothing is kept; the
// right one is redeemed asking for the credential back, naming this
// computer, and the credential is kept under the machine id — learnt once the
// exchange opened, from a server that had no identity before it — and tickets
// are minted on it. A server with no password is not said to have one.
func TestPairingByPassword(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	shown := viewsShown(t)
	local, on := localServer(t, a)
	server := newPairingServer(t, withPassword, func(p *pairingServer) { p.unnamed.Store(true) })
	registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{serverURL: local, server: on}})

	if rec := controlRequest(a, http.MethodPost, "/win/w1/switch-server?url="+url.QueryEscape(server.url)); rec.Code != http.StatusNoContent {
		t.Fatalf("switch-server = %d %s", rec.Code, rec.Body)
	}
	if s := <-shown; s.view.framed != server.url {
		t.Fatalf("switch-server showed %+v; want %s framed", s.view, server.url)
	}
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["pair"] != true || got["password"] != true {
		t.Fatalf("frame-ticket from a server with a password = %d %v; want {pair: true, password: true}", code, got)
	}

	rec := controlBody(a, "w1", "pair-password", "not the password")
	var refusal struct {
		Error   string         `json:"error"`
		Message map[string]any `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &refusal); rec.Code != http.StatusBadRequest || err != nil || refusal.Message["key"] != "That password is wrong. Check it, then try again." {
		t.Errorf("pair-password with a wrong password = %d %s; want 400 saying it is wrong", rec.Code, rec.Body)
	}
	if n := server.guessed.Load(); n != 1 {
		t.Errorf("the wrong password was guessed %d times; want once", n)
	}
	select {
	case got := <-server.paired:
		t.Errorf("a wrong password was redeemed (%v); want it known wrong before POST /api/pair", got)
	default:
	}
	if all := newPairedServers().all(); len(all) != 0 {
		t.Errorf("a wrong password kept %v; want nothing", all)
	}

	if rec := controlBody(a, "w1", "pair-password", ""); rec.Code != http.StatusBadRequest {
		t.Errorf("pair-password with no password = %d; want 400", rec.Code)
	}
	if rec := controlBody(a, "w1", "pair-password", testPassword); rec.Code != http.StatusNoContent {
		t.Fatalf("pair-password with the password = %d %s", rec.Code, rec.Body)
	}
	host, _ := os.Hostname()
	host = strings.TrimSuffix(host, ".local")
	if got := <-server.paired; got[0] != "1" || got[1] != host {
		t.Errorf("the password was redeemed asking %q for the credential, named %q; want it asked for, named %q", got[0], got[1], host)
	}
	if got := newPairedServers().credential(pairingMachine); got != goodCredential {
		t.Errorf("kept %q under %s; want the credential", got, pairingMachine)
	}
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["ticket"] == nil {
		t.Errorf("frame-ticket once paired = %d %v; want a ticket", code, got)
	}

	plain := newPairingServer(t)
	e := registerFramed(a, "w2", plain.url, local, on)
	a.reg(func(*regState) {
		e.view.framedPairs, e.view.framedMachine = true, pairingMachine
	})
	if code, got := frameTicket(t, a, "w2"); code != http.StatusOK || got["pair"] != true || got["password"] != nil {
		t.Errorf("frame-ticket from a server with no password = %d %v; want {pair: true} alone", code, got)
	}
}

// TestPairingByPasswordNeedsTheMachineProved: a server claiming a machine id it
// cannot prove (another key) is not paired with by password, whatever the
// password: the app asks it to prove the id before it guesses, so it makes
// no guess, redeems nothing and keeps nothing under that id.
func TestPairingByPasswordNeedsTheMachineProved(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	local, on := localServer(t, a)
	impostor := newPairingServer(t, withPassword, func(p *pairingServer) { p.identity = newTestIdentity() })
	e := registerFramed(a, "w1", impostor.url, local, on)
	a.reg(func(*regState) {
		e.view.framedPairs, e.view.framedMachine = true, pairingMachine
	})
	if rec := controlBody(a, "w1", "pair-password", testPassword); rec.Code == http.StatusNoContent {
		t.Error("paired by password with a server that cannot prove its machine id")
	}
	if n := impostor.guessed.Load(); n != 0 {
		t.Errorf("guessed %d times at a server that cannot prove its machine id; want none", n)
	}
	if all := newPairedServers().all(); len(all) != 0 {
		t.Errorf("kept %v; want nothing", all)
	}
}

// drain empties c of what it holds now.
func drain(c chan string) {
	for {
		select {
		case <-c:
		default:
			return
		}
	}
}

// TestPairedServerCredentialsArePrivate: the credential a server hands the
// app is kept in paired-servers.json, which only this user can read, under the
// server's machine id with the address and name it was paired at. No page is
// ever handed it: the sessions page is answered with tickets alone.
func TestPairedServerCredentialsArePrivate(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	local, on := localServer(t, a)
	server := newPairingServer(t)
	e := registerFramed(a, "w1", server.url, local, on)
	a.reg(func(*regState) {
		e.view.framedPairs, e.view.framedMachine, e.view.framedName = true, pairingMachine, byURLName
	})

	pair := controlAs(a, "w1", "w1", "pair-server?code="+url.QueryEscape(goodCode))
	if pair.Code != http.StatusNoContent {
		t.Fatalf("pair-server = %d %s", pair.Code, pair.Body)
	}
	_, ticket := frameTicket(t, a, "w1")
	for what, body := range map[string]string{"pair-server": pair.Body.String(), "frame-ticket": fmt.Sprint(ticket)} {
		if strings.Contains(body, goodCredential) {
			t.Errorf("%s handed the page the credential: %s", what, body)
		}
	}

	path := filepath.Join(userpaths.ConfigDir(), "paired-servers.json")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("paired-servers.json is %v; want 0600", info.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Servers map[string]struct {
			Credential string `json:"credential"`
			LastURL    string `json:"lastURL"`
			Name       string `json:"name"`
		} `json:"servers"`
	}
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatalf("paired-servers.json: %v\n%s", err, data)
	}
	if got := file.Servers[pairingMachine]; got.Credential != goodCredential || got.LastURL != server.url || got.Name != byURLName {
		t.Errorf("paired-servers.json keeps %+v for %s; want the credential, %s and %s", got, pairingMachine, server.url, byURLName)
	}
}

// TestAFramedWindowOpensWithAFreshTicket: every frame of a paired server's
// page is loaded on a ticket of its own, minted with the credential kept
// here; a session the framed page opens is loaded in the whole window by
// /pair/enter on another, going on to the session's page — which the window
// is filed under, never the ticket. A session whose ticket cannot be had is
// loaded at its own address, with no ticket.
func TestAFramedWindowOpensWithAFreshTicket(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	local, on := localServer(t, a)
	server := newPairingServer(t)
	if err := newPairedServers().save(pairingMachine, pairedServer{Credential: goodCredential, LastURL: server.url}); err != nil {
		t.Fatal(err)
	}
	server.accepts.Store(true)
	e := registerFramed(a, "w1", server.url, local, on)
	a.reg(func(*regState) { e.view.framedPairs, e.view.framedMachine = true, pairingMachine })

	_, first := frameTicket(t, a, "w1")
	_, second := frameTicket(t, a, "w1")
	if first["ticket"] == nil || first["ticket"] == second["ticket"] {
		t.Fatalf("two frames were given %v and %v; want a fresh ticket each", first, second)
	}
	for range 2 {
		if auth := <-server.asked; auth != "Bearer "+goodCredential {
			t.Errorf("a ticket was asked for with %q; want the credential kept here", auth)
		}
	}

	pages := make(chan string, 4)
	orig := viewShown
	viewShown = func(_ *winEntry, _ windowView, page string) { pages <- page }
	t.Cleanup(func() { viewShown = orig })
	const link = "/p/proj-0123abcd/"
	if rec := controlAsFrame(a, "w1", "attach?session=s1&project=%2Fhome%2Fme%2Fproj&link="+url.QueryEscape(link)); rec.Code != http.StatusNoContent {
		t.Fatalf("attach = %d %s", rec.Code, rec.Body)
	}
	page, err := url.Parse(<-pages)
	if err != nil {
		t.Fatal(err)
	}
	next := page.Query().Get("next")
	if page.Scheme+"://"+page.Host != server.url || page.Path != "/pair/enter" || page.Query().Get("ticket") != "ticket-3" || !strings.HasPrefix(next, link+"?") {
		t.Fatalf("the session opened at %s; want %s/pair/enter on a fresh ticket, going on to %s", page, server.url, link)
	}
	if v := a.viewOf(e); v.serverURL != server.url+strings.TrimSuffix(link, "/") {
		t.Errorf("the window is filed at %s; want the session's page", v.serverURL)
	}
	if !strings.Contains(next, "nativeCtl=") {
		t.Errorf("the session's page goes on to %s, without its control address", next)
	}

	server.accepts.Store(false)
	f := registerFramed(a, "w2", server.url, local, on)
	a.reg(func(*regState) { f.view.framedPairs, f.view.framedMachine = true, pairingMachine })
	if rec := controlAsFrame(a, "w2", "attach?session=s1&project=%2Fhome%2Fme%2Fproj&link="+url.QueryEscape(link)); rec.Code != http.StatusNoContent {
		t.Fatalf("attach with no ticket to be had = %d %s", rec.Code, rec.Body)
	}
	if page := <-pages; !strings.HasPrefix(page, server.url+link+"?") {
		t.Errorf("with no ticket to be had, the session opened at %s; want its own page", page)
	}
}

// TestTheCredentialHookDefaultsToPairedServers: the credential the app holds
// for a machine is, unless a build fills the hook otherwise, the one kept in
// paired-servers.json; a machine it holds none for has none.
func TestTheCredentialHookDefaultsToPairedServers(t *testing.T) {
	userpathstest.Isolate(t)
	if got := serverCredential(pairingMachine); got != "" {
		t.Errorf("before pairing, the hook holds %q", got)
	}
	if err := newPairedServers().save(pairingMachine, pairedServer{Credential: goodCredential, LastURL: "http://devbox:3939"}); err != nil {
		t.Fatal(err)
	}
	if got := serverCredential(pairingMachine); got != goodCredential {
		t.Errorf("the hook holds %q for %s; want the credential paired-servers.json keeps", got, pairingMachine)
	}
	if got := serverCredential("another-machine"); got != "" {
		t.Errorf("the hook holds %q for a machine never paired", got)
	}
}

// TestTheAppSendsItsCredentialOnlyToAServerThatProvesItsID: the app keeps a
// credential per machine id, and any host can claim an id in GET
// /api/version. So before it asks a server for a ticket on that credential,
// the server must prove the id with the machine's own key: one that proves
// it gets the credential; an impostor claiming the id gets nothing, and the
// window's page is told why, not asked for a code.
func TestTheAppSendsItsCredentialOnlyToAServerThatProvesItsID(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	local, on := localServer(t, a)
	if err := newPairedServers().save(pairingMachine, pairedServer{Credential: goodCredential}); err != nil {
		t.Fatal(err)
	}

	real := newPairingServer(t)
	real.accepts.Store(true)
	e := registerFramed(a, "w1", real.url, local, on)
	a.reg(func(*regState) { e.view.framedPairs, e.view.framedMachine = true, pairingMachine })
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["ticket"] == nil {
		t.Fatalf("frame-ticket from the machine itself = %d %v; want a ticket", code, got)
	}
	if auth := <-real.asked; auth != "Bearer "+goodCredential {
		t.Errorf("the machine was asked with %q; want the credential", auth)
	}

	impostor := newPairingServer(t)
	impostor.identity = newTestIdentity()
	impostor.accepts.Store(true)
	f := registerFramed(a, "w2", impostor.url, local, on)
	a.reg(func(*regState) { f.view.framedPairs, f.view.framedMachine = true, pairingMachine })
	code, got := frameTicket(t, a, "w2")
	if code != http.StatusBadGateway || got != nil {
		t.Errorf("frame-ticket from an impostor = %d %v; want 502, and no ticket or code asked for", code, got)
	}
	select {
	case auth := <-impostor.asked:
		t.Errorf("the impostor was asked for a ticket, with %q", auth)
	default:
	}
}

// TestAFramedWindowAsksToConnectWhenUnpaired: a window on a server it holds no
// credential for asks to connect (pair-request), named for this computer, and
// its page shows the number the server gave. Waiting (pair-request-wait)
// says pending until the owner answers; approved, the app redeems the code
// itself, keeps the credential, and the next frame is on a ticket. A
// declined request, and one the server no longer has, say so; a request can
// be withdrawn.
func TestAFramedWindowAsksToConnectWhenUnpaired(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	local, on := localServer(t, a)
	server := newPairingServer(t)
	e := registerFramed(a, "w1", server.url, local, on)
	a.reg(func(*regState) { e.view.framedPairs, e.view.framedMachine = true, pairingMachine })

	answer := func(action string) (int, map[string]any) {
		rec := controlAs(a, "w1", "w1", action)
		var got map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &got)
		return rec.Code, got
	}
	if code, got := answer("pair-request"); code != http.StatusOK || got["number"] != askedNumber {
		t.Fatalf("pair-request = %d %v; want the number %s", code, got, askedNumber)
	}
	host, _ := os.Hostname()
	if name := <-server.requested; name != strings.TrimSuffix(host, ".local") {
		t.Errorf("the request was named %q; want this computer's name", name)
	}
	if code, got := answer("pair-request-wait"); code != http.StatusOK || got["state"] != "pending" {
		t.Fatalf("waiting before an answer = %d %v; want pending", code, got)
	}
	server.answer.Store("approved")
	if code, got := answer("pair-request-wait"); code != http.StatusOK || got["state"] != "approved" {
		t.Fatalf("waiting once approved = %d %v; want approved", code, got)
	}
	if got := <-server.paired; got[0] != "1" {
		t.Errorf("the approved code was redeemed without asking for the credential")
	}
	if got := newPairedServers().credential(pairingMachine); got != goodCredential {
		t.Errorf("kept %q; want the credential", got)
	}
	if code, got := frameTicket(t, a, "w1"); code != http.StatusOK || got["ticket"] == nil {
		t.Errorf("frame-ticket once approved = %d %v; want a ticket", code, got)
	}

	for state, want := range map[string]string{"declined": "declined", "gone": "expired"} {
		server.answer.Store(state)
		answer("pair-request")
		if code, got := answer("pair-request-wait"); code != http.StatusOK || got["state"] != want {
			t.Errorf("waiting on a request %s = %d %v; want %s", state, code, got, want)
		}
	}
	server.answer.Store("pending")
	answer("pair-request")
	if code, _ := answer("pair-request-cancel"); code != http.StatusNoContent {
		t.Errorf("pair-request-cancel = %d", code)
	}
	if got := <-server.cancelled; got != "r1" {
		t.Errorf("withdrew %q", got)
	}
	if code, _ := answer("pair-request-wait"); code != http.StatusConflict {
		t.Errorf("waiting with no request = %d; want 409", code)
	}
}

// TestAnUnreachableFramedServerIsNotAPairingPage: a server that does not
// answer is not a server that wants a code: frame-ticket says it could not be
// reached (502, with why), never {pair: true}, and never {} — which would
// frame its page with no ticket at all.
func TestAnUnreachableFramedServerIsNotAPairingPage(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	local, on := localServer(t, a)
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	e := registerFramed(a, "w1", gone.URL, local, on)
	a.reg(func(*regState) { e.view.framedPairs, e.view.framedMachine = true, pairingMachine })
	rec := controlAs(a, "w1", "w1", "frame-ticket")
	var got map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	if rec.Code != http.StatusBadGateway || got["pair"] != nil || got["message"] == nil {
		t.Errorf("frame-ticket on a server gone = %d %v; want 502 saying why", rec.Code, got)
	}
}

// TestAWholeWindowOnThePairingPageGoesToTheAppsOwnPairing: a whole window
// whose page lands on a server's pairing page hands pairing to the app
// (pair-window), which pairs this computer once, not one window's cookie.
// Holding a credential the server takes, the app enters the page it was
// going to on a fresh ticket. Holding none, a main window shows the server
// framed, where its page asks to connect; once paired, it goes on to the page
// it was going to, on a ticket. A board cannot be framed: it is told so.
func TestAWholeWindowOnThePairingPageGoesToTheAppsOwnPairing(t *testing.T) {
	userpathstest.Isolate(t)
	a := newTestAppState(t)
	localServer(t, a)
	server := newPairingServer(t)
	pages := make(chan string, 8)
	shown := make(chan windowView, 8)
	orig := viewShown
	viewShown = func(_ *winEntry, v windowView, page string) { shown <- v; pages <- page }
	t.Cleanup(func() { viewShown = orig })

	const link = "/p/proj-0123abcd/"
	spec := windowSpec{url: server.url, connected: true, remoteProject: "/home/me/proj"}
	e := registerWindow(a, &winEntry{id: "w1", role: roleMain, view: windowView{spec: spec, serverURL: server.url + strings.TrimSuffix(link, "/")}})
	if rec := controlAs(a, "w1", "w1", "pair-window?next="+url.QueryEscape(link+"?nativeCtl=x")); rec.Code != http.StatusNoContent {
		t.Fatalf("pair-window with no credential = %d %s", rec.Code, rec.Body)
	}
	v := <-shown
	<-pages
	if v.framed != server.url || v.returnTo != link {
		t.Fatalf("the window showed %+v; want %s framed, going back to %s", v, server.url, link)
	}
	if rec := controlAs(a, "w1", "w1", "pair-server?code="+url.QueryEscape(goodCode)); rec.Code != http.StatusNoContent {
		t.Fatalf("pair-server = %d %s", rec.Code, rec.Body)
	}
	<-shown
	if page, _ := url.Parse(<-pages); page.Path != "/pair/enter" || page.Query().Get("ticket") == "" || !strings.HasPrefix(page.Query().Get("next"), link) {
		t.Errorf("once paired the window went to %s; want /pair/enter on a ticket, on to %s", page, link)
	}
	if got := a.viewOf(e); got.framed != "" || got.serverURL != server.url+strings.TrimSuffix(link, "/") {
		t.Errorf("the window is filed as %+v; want the page it went back to", got)
	}

	// Holding a credential the server takes: straight back in, on a ticket.
	if rec := controlAs(a, "w1", "w1", "pair-window?next="+url.QueryEscape(link)); rec.Code != http.StatusNoContent {
		t.Fatalf("pair-window holding a credential = %d %s", rec.Code, rec.Body)
	}
	if v := <-shown; v.framed != "" {
		t.Errorf("holding a credential, the window was framed: %+v", v)
	}
	if page, _ := url.Parse(<-pages); page.Path != "/pair/enter" {
		t.Errorf("holding a credential, the window went to %s; want /pair/enter", page)
	}

	board := registerWindow(a, &winEntry{id: "b1", role: rolePinboardFor("b"), board: "b", view: windowView{spec: spec, serverURL: server.url + "/p/x"}})
	if err := newPairedServers().save(pairingMachine, pairedServer{}); err != nil {
		t.Fatal(err)
	}
	if rec := controlAs(a, board.id, board.id, "pair-window?next=%2Fp%2Fx%2F"); rec.Code != http.StatusConflict {
		t.Errorf("pair-window from a board with no credential = %d; want 409", rec.Code)
	}
}
