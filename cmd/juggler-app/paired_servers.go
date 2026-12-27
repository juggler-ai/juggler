//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/atomicio"
	"juggler/internal/userpaths"
)

// A server on another computer that pairs devices (its GET /api/version says
// pairing) lets this app in on a device credential of the app's own. The page
// the app frames is cross-site, and over plain http, so a cookie cannot carry
// it there; the app keeps the credential itself, in paired-servers.json under
// the server's machine id, which only this user can read, and no page is ever
// handed it. Each page the app loads from that server goes on a ticket minted
// with it instead (frameTicket, attachRemote): single-use, for a minute.
//
// The window's own sessions page pairs the first time, or when the server
// refuses the credential kept (it was removed there): frame-ticket answers
// {pair: true}, and the page asks the server to let this computer in
// (pair-request, askToConnect), showing the number its owner approves it
// with, and waits (pair-request-wait); approved, the app redeems the code it
// is handed itself. A code typed into the page is redeemed the same way
// (pair-server). A server with a pairing password (GET /api/version says
// pairingPassword) has the page ask for that first, and the app runs the
// password exchange with it itself (pair-password, pairByPassword), which
// ends on the same redemption. A whole window that lands on the server's own pairing page
// hands pairing to the app (pair-window), so this computer pairs once, not
// once per window.
//
// The credential is kept by machine id, which any host can claim in GET
// /api/version, so it is sent only to a server that first proves it is that
// machine with the machine's own key (proveMachine).

// pairedServer is what the app keeps for one server it paired with: the
// credential, and the address and name it was paired at, to say which server
// an entry is for — and where the finder asks after it (lanFinder.servers).
type pairedServer struct {
	Credential string `json:"credential"`
	LastURL    string `json:"lastURL"`
	Name       string `json:"name,omitempty"`
}

// pairedServersFile is the JSON document, keyed by machine id.
type pairedServersFile struct {
	Servers map[string]pairedServer `json:"servers"`
}

// pairedServersLock is held, by a send, around every read-modify-write of the
// document, which every store at one path shares.
var pairedServersLock = make(chan struct{}, 1)

// pairedServers is the document at path.
type pairedServers struct {
	path string
}

// newPairedServers is the store at ~/.juggler/paired-servers.json.
func newPairedServers() *pairedServers {
	return &pairedServers{path: filepath.Join(userpaths.ConfigDir(), "paired-servers.json")}
}

// read loads the document: empty when there is none, and when it cannot be
// read, which costs only pairing again.
func (p *pairedServers) read() pairedServersFile {
	f := pairedServersFile{Servers: map[string]pairedServer{}}
	data, err := atomicio.RobustReadFile(p.path)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			logf("paired servers: read failed: %v", err)
		}
		return f
	}
	if err := json.Unmarshal(data, &f); err != nil {
		logf("paired servers: %s is corrupt (%v); pairing again where needed", p.path, err)
		return pairedServersFile{Servers: map[string]pairedServer{}}
	}
	if f.Servers == nil {
		f.Servers = map[string]pairedServer{}
	}
	return f
}

// credential is the credential kept for machine, or "".
func (p *pairedServers) credential(machine string) string {
	pairedServersLock <- struct{}{}
	defer func() { <-pairedServersLock }()
	return p.read().Servers[machine].Credential
}

// all is every entry kept, by machine id.
func (p *pairedServers) all() map[string]pairedServer {
	pairedServersLock <- struct{}{}
	defer func() { <-pairedServersLock }()
	return p.read().Servers
}

// save keeps entry for machine, in place of any before it. The document is
// replaced whole, readable by this user alone.
func (p *pairedServers) save(machine string, entry pairedServer) error {
	pairedServersLock <- struct{}{}
	defer func() { <-pairedServersLock }()
	f := p.read()
	f.Servers[machine] = entry
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p.path), 0o700); err != nil {
		return err
	}
	return atomicio.WriteFile(p.path, data, 0o600)
}

// The answers a server gives the app's pairing calls.
var (
	// errNotPaired is a server refusing the credential the app holds for it,
	// or the app holding none.
	errNotPaired = errors.New("not paired with that server")
)

// pairingHTTP is the client the app's pairing calls go by. It follows no
// redirect: the server answers each itself.
var pairingHTTP = &http.Client{
	Timeout: remoteReachBudget,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// errUnproven is a server that claims a machine id this app keeps a
// credential for, but cannot prove it is that machine (proveMachine).
var errUnproven = errors.New("the server did not prove it is the machine it claims to be")

// proveMachine has the server at root prove it is machine, on a fresh nonce
// (remoteauth.VerifyMachineProof): anyone can claim an id in GET
// /api/version, and the credential kept for it is sent to no one who cannot
// back the claim with the machine's own key. The proof is bound to the
// address dialled, so another host cannot pass one on.
func proveMachine(ctx context.Context, root, machine string) error {
	u, err := url.Parse(root)
	if err != nil {
		return err
	}
	nonce := remoteauth.NewProofNonce()
	body, err := json.Marshal(map[string]string{"nonce": nonce})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, root+"/api/pair/prove", bytes.NewReader(body)) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := pairingHTTP.Do(req) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: %s answered %s", errUnproven, root, resp.Status)
	}
	var proof remoteauth.MachineProof
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<14)).Decode(&proof); err != nil {
		return fmt.Errorf("%w: %v", errUnproven, err)
	}
	if err := remoteauth.VerifyMachineProof(machine, u.Host, nonce, proof); err != nil {
		return fmt.Errorf("%w: %v", errUnproven, err)
	}
	return nil
}

// mintTicket asks the server at root, machine id machine, for a ticket on the
// credential kept for it (serverCredential) — or on none, which a server lets
// in for itself (the owner's Tailscale login, through serve). The credential
// goes only to a server that proves it is machine (proveMachine; errUnproven
// otherwise, with nothing sent). errNotPaired is the server refusing.
func mintTicket(ctx context.Context, root, machine string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, root+"/api/pair/ticket", nil)
	if err != nil {
		return "", err
	}
	if cred := serverCredential(machine); cred != "" {
		if err := proveMachine(ctx, root, machine); err != nil {
			return "", err
		}
		req.Header.Set("Authorization", "Bearer "+cred)
	}
	resp, err := pairingHTTP.Do(req) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusUnauthorized, http.StatusForbidden:
		return "", errNotPaired
	default:
		return "", fmt.Errorf("a ticket from %s: %s", root, resp.Status)
	}
	var got struct {
		Ticket string `json:"ticket"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<12)).Decode(&got); err != nil || got.Ticket == "" {
		return "", fmt.Errorf("a ticket from %s: none in the answer (%v)", root, err)
	}
	return got.Ticket, nil
}

// pairRefusal is a server refusing a code, a password exchange or a request
// to connect: its status, and its JSON body, which says why in the page's
// language ({error, message}).
type pairRefusal struct {
	status int
	body   json.RawMessage
}

func (e *pairRefusal) Error() string {
	return fmt.Sprintf("the server refused to pair (%d)", e.status)
}

// thisComputer is the name this computer pairs as: its host name.
func thisComputer() string {
	host, _ := os.Hostname()
	return strings.TrimSuffix(host, ".local")
}

// serverAsk is a request to connect this app made of a server (askToConnect):
// what it is known by there, and the secret that follows it.
type serverAsk struct {
	root, id, secret string
}

// askAnswer is what a server answers a request to connect with: the number
// the owner types to approve it, which the page shows, and until when.
type askAnswer struct {
	Number    string    `json:"number"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// askToConnect asks the server at root to let this computer in, named for
// its host: the request, and the number its owner approves it with.
func askToConnect(ctx context.Context, root string) (*serverAsk, askAnswer, error) {
	body, err := json.Marshal(map[string]string{"name": thisComputer(), "next": "/"})
	if err != nil {
		return nil, askAnswer{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, root+"/api/pair/requests", bytes.NewReader(body))
	if err != nil {
		return nil, askAnswer{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := pairingHTTP.Do(req) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return nil, askAnswer{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<14))
	if resp.StatusCode != http.StatusCreated {
		if !json.Valid(data) {
			data = nil
		}
		return nil, askAnswer{}, &pairRefusal{status: resp.StatusCode, body: data}
	}
	var got struct {
		askAnswer
		ID     string `json:"id"`
		Secret string `json:"secret"`
	}
	if err := json.Unmarshal(data, &got); err != nil || got.ID == "" || got.Secret == "" {
		return nil, askAnswer{}, fmt.Errorf("a request to %s: no request in the answer (%v)", root, err)
	}
	return &serverAsk{root: root, id: got.ID, secret: got.Secret}, got.askAnswer, nil
}

// askWaitHTTP is the client a wait for an answer goes by: the server holds a
// pending request's poll open (machineserver pairRequestPollWait), so its
// bound is that and some.
var askWaitHTTP = &http.Client{
	Timeout: 40 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// The states a request to connect is in, as the page is told them.
const (
	askPending  = "pending"
	askApproved = "approved"
	askDeclined = "declined"
	askExpired  = "expired"
)

// awaitAnswer waits for the server to answer ask, or to say it is still
// pending: the state, and once approved, the code to pair on. A request the
// server no longer has (answered long ago, withdrawn, past its life) is
// expired.
func awaitAnswer(ctx context.Context, ask *serverAsk) (state, code string, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ask.root+"/api/pair/requests/"+url.PathEscape(ask.id)+"?wait=1", nil)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("X-Juggler-Request-Secret", ask.secret)
	resp, err := askWaitHTTP.Do(req) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return "", "", err
	}
	defer func() { _ = resp.Body.Close() }()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return askExpired, "", nil
	default:
		return "", "", fmt.Errorf("a request to %s: %s", ask.root, resp.Status)
	}
	var got struct {
		State string `json:"state"`
		Code  string `json:"code"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<12)).Decode(&got); err != nil {
		return "", "", err
	}
	switch got.State {
	case askApproved, askDeclined, askPending:
		return got.State, got.Code, nil
	}
	return askExpired, "", nil
}

// withdrawAsk withdraws ask, as far as the server can be reached to hear it.
func withdrawAsk(ctx context.Context, ask *serverAsk) {
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, ask.root+"/api/pair/requests/"+url.PathEscape(ask.id), nil)
	if err != nil {
		return
	}
	req.Header.Set("X-Juggler-Request-Secret", ask.secret)
	if resp, err := pairingHTTP.Do(req); err == nil { //nolint:gosec // app-owned server URL, see fetchWindowState
		_ = resp.Body.Close()
	}
}

// redeemCode pairs this computer with the server at root on code, naming it
// for its host, and returns the credential and the machine id the server
// answered with. A refusal is a *pairRefusal.
func redeemCode(ctx context.Context, root, code string) (cred, machine string, err error) {
	return redeem(ctx, root, map[string]any{"code": code, "name": thisComputer()})
}

// errWrongPassword is a server's confirmation showing the password tried is
// not its pairing password (remoteauth.ErrWrongPassword).
var errWrongPassword = errors.New("not that server's pairing password")

// pairByPassword pairs this computer with the server at root on its pairing
// password, naming it for its host, and returns the credential and the machine
// id the server answered with. framed is the id the window last knew the
// server by ("" for none). The id the exchange is bound to
// (remoteauth.PasswordContext), and the credential kept under, is the one GET
// /api/version names now — a server with no identity yet names none, and has
// made one by the time it opens an exchange, so it is asked again then — and
// it must differ from no framed id and be proved (proveMachine) before the
// guess: anyone can claim an id, and a credential kept under one a server
// cannot prove would stand in for that machine's own.
//
// The exchange (machineserver password.go): POST /api/pair/password {} opens
// it, with the salt and iterations; {exchange, shareP} is the guess, answered
// with the server's share and confirmation. A confirmation that does not
// match is errWrongPassword, and the exchange is never redeemed; one that
// does is redeemed on POST /api/pair {exchange, confirmP}, as a code is. A
// refusal is a *pairRefusal.
func pairByPassword(ctx context.Context, root, framed, password string) (cred, paired string, err error) {
	var machine string
	if info, ok := probeServer(ctx, root); ok {
		machine = info.MachineID
	}
	if framed != "" && machine != "" && machine != framed {
		return "", "", fmt.Errorf("pairing with %s by password: it answers as machine %s, not %s", root, machine, framed)
	}
	var opened struct {
		Exchange   string `json:"exchange"`
		Salt       []byte `json:"salt"`
		Iterations int    `json:"iterations"`
	}
	if err := postPairing(ctx, root, "/api/pair/password", map[string]any{}, &opened); err != nil {
		return "", "", err
	}
	if opened.Exchange == "" || opened.Iterations < 1 {
		return "", "", fmt.Errorf("pairing with %s by password: no exchange in the answer", root)
	}
	if machine == "" {
		if info, ok := probeServer(ctx, root); ok {
			machine = info.MachineID
		}
		if machine == "" {
			return "", "", fmt.Errorf("pairing with %s by password: it names no machine to pair with", root)
		}
	}
	if err := proveMachine(ctx, root, machine); err != nil {
		return "", "", err
	}
	w0, w1, err := remoteauth.PasswordScalars(password, opened.Salt, opened.Iterations)
	if err != nil {
		return "", "", err
	}
	prover, shareP, err := remoteauth.NewPasswordProver(remoteauth.PasswordContext(machine), w0, w1)
	if err != nil {
		return "", "", err
	}
	var answered struct {
		ShareV   []byte `json:"shareV"`
		ConfirmV []byte `json:"confirmV"`
	}
	if err := postPairing(ctx, root, "/api/pair/password", map[string]any{"exchange": opened.Exchange, "shareP": shareP}, &answered); err != nil {
		return "", "", err
	}
	confirmP, err := prover.Finish(answered.ShareV, answered.ConfirmV)
	if errors.Is(err, remoteauth.ErrWrongPassword) {
		return "", "", errWrongPassword
	}
	if err != nil {
		return "", "", fmt.Errorf("pairing with %s by password: %w", root, err)
	}
	cred, paired, err = redeem(ctx, root, map[string]any{"exchange": opened.Exchange, "confirmP": confirmP, "name": thisComputer()})
	if err == nil && paired != machine {
		return "", "", fmt.Errorf("pairing with %s by password: it paired as machine %s, not %s", root, paired, machine)
	}
	return cred, paired, err
}

// postPairing posts body to path on the server at root, decoding its 200
// answer into into. Any other answer is a *pairRefusal.
func postPairing(ctx context.Context, root, path string, body, into any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, root+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := pairingHTTP.Do(req) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	got, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<14))
	if resp.StatusCode != http.StatusOK {
		if !json.Valid(got) {
			got = nil
		}
		return &pairRefusal{status: resp.StatusCode, body: got}
	}
	if err := json.Unmarshal(got, into); err != nil {
		return fmt.Errorf("%s%s: %w", root, path, err)
	}
	return nil
}

// redeem pairs this computer with the server at root on POST /api/pair with
// body, asking for the credential back, and returns it and the machine id the
// server answered with. A refusal is a *pairRefusal.
func redeem(ctx context.Context, root string, fields map[string]any) (cred, machine string, err error) {
	body, err := json.Marshal(fields)
	if err != nil {
		return "", "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, root+"/api/pair", bytes.NewReader(body))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Juggler-Return-Credential", "1")
	resp, err := pairingHTTP.Do(req) //nolint:gosec // app-owned server URL, see fetchWindowState
	if err != nil {
		return "", "", err
	}
	defer func() { _ = resp.Body.Close() }()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode != http.StatusCreated {
		if !json.Valid(data) {
			data = nil
		}
		return "", "", &pairRefusal{status: resp.StatusCode, body: data}
	}
	var got struct {
		MachineID string `json:"machineId"`
	}
	cred = resp.Header.Get("X-Juggler-Credential")
	if err := json.Unmarshal(data, &got); err != nil || cred == "" || got.MachineID == "" {
		return "", "", fmt.Errorf("pairing with %s: no credential in the answer (%v)", root, err)
	}
	return cred, got.MachineID, nil
}
