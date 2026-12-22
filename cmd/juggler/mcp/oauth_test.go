//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gofrs/flock"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/oauth2"
)

// fakeOAuth is an MCP server behind OAuth, as the spec describes it: the MCP
// endpoint answers 401 pointing at its protected-resource metadata, which names
// an authorization server offering discovery, dynamic client registration, an
// authorize endpoint that redirects straight back with a code (the user's
// consent, taken as given), and a token endpoint issuing short-lived access
// tokens with a refresh token.
type fakeOAuth struct {
	rs, as *httptest.Server

	slot        chan struct{}   // one-slot lock over the fields below
	codes       map[string]bool // issued authorization codes, unused
	access      map[string]bool // valid access tokens
	refresh     map[string]bool // valid refresh tokens
	n           int
	registered  int
	refreshes   int
	acceptedTok []string // access tokens the MCP endpoint accepted, in order
	answers     []string // what the token endpoint answered, in order
}

func newFakeOAuth(t *testing.T) *fakeOAuth {
	t.Helper()
	f := &fakeOAuth{slot: make(chan struct{}, 1), codes: map[string]bool{}, access: map[string]bool{}, refresh: map[string]bool{}}

	mcpHandler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server {
		srv := mcp.NewServer(&mcp.Implementation{Name: "fake-oauth", Version: "1.0.0"}, nil)
		srv.AddTool(&mcp.Tool{Name: "echo", InputSchema: map[string]any{"type": "object"}}, echoHandler)
		return srv
	}, nil)
	f.rs = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/oauth-protected-resource" {
			writeJSONBody(w, map[string]any{"resource": f.rs.URL, "authorization_servers": []string{f.as.URL}})
			return
		}
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		f.lock()
		ok := f.access[tok]
		if ok {
			f.acceptedTok = append(f.acceptedTok, tok)
		}
		f.unlock()
		if !ok {
			w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer resource_metadata=%q`, f.rs.URL+"/.well-known/oauth-protected-resource"))
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mcpHandler.ServeHTTP(w, r)
	}))
	t.Cleanup(f.rs.Close)

	f.as = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/oauth-authorization-server":
			writeJSONBody(w, map[string]any{
				"issuer":                           f.as.URL,
				"authorization_endpoint":           f.as.URL + "/authorize",
				"token_endpoint":                   f.as.URL + "/token",
				"registration_endpoint":            f.as.URL + "/register",
				"response_types_supported":         []string{"code"},
				"grant_types_supported":            []string{"authorization_code", "refresh_token"},
				"code_challenge_methods_supported": []string{"S256"},
			})
		case "/register":
			f.lock()
			f.registered++
			f.unlock()
			w.WriteHeader(http.StatusCreated)
			writeJSONBody(w, map[string]any{"client_id": "juggler-test-client", "token_endpoint_auth_method": "none"})
		case "/authorize":
			q := r.URL.Query()
			f.lock()
			f.n++
			code := fmt.Sprintf("code-%d", f.n)
			f.codes[code] = true
			f.unlock()
			// The fake's whole job is to send the test's browser back to the
			// redirect it was given.
			http.Redirect(w, r, q.Get("redirect_uri")+"?code="+code+"&state="+url.QueryEscape(q.Get("state")), http.StatusFound) //nolint:gosec // test fake
		case "/token":
			_ = r.ParseForm()
			f.lock()
			defer f.unlock()
			grant := r.Form.Get("grant_type")
			switch grant {
			case "authorization_code":
				if !f.codes[r.Form.Get("code")] {
					f.answers = append(f.answers, grant+" "+r.Form.Get("code")+": invalid_grant")
					writeOAuthError(w, "invalid_grant")
					return
				}
				delete(f.codes, r.Form.Get("code"))
			case "refresh_token":
				if !f.refresh[r.Form.Get("refresh_token")] {
					f.answers = append(f.answers, grant+" "+r.Form.Get("refresh_token")+": invalid_grant")
					writeOAuthError(w, "invalid_grant")
					return
				}
				delete(f.refresh, r.Form.Get("refresh_token")) // rotated
				f.refreshes++
			default:
				writeOAuthError(w, "unsupported_grant_type")
				return
			}
			f.n++
			at, rt := fmt.Sprintf("access-%d", f.n), fmt.Sprintf("refresh-%d", f.n)
			f.access[at], f.refresh[rt] = true, true
			f.answers = append(f.answers, grant+": "+at)
			// Expiring within oauth2's early-expiry margin, so every later use
			// refreshes: the refresh path is exercised on the next connect.
			writeJSONBody(w, map[string]any{"access_token": at, "token_type": "Bearer", "refresh_token": rt, "expires_in": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.as.Close)
	return f
}

func writeJSONBody(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func writeOAuthError(w http.ResponseWriter, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusBadRequest)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
}

func (f *fakeOAuth) lock()   { f.slot <- struct{}{} }
func (f *fakeOAuth) unlock() { <-f.slot }

// counts reads the registration and refresh counters.
func (f *fakeOAuth) counts() (registered, refreshes int) {
	f.lock()
	defer f.unlock()
	return f.registered, f.refreshes
}

// report is what the fake did, for a failure to print.
func (f *fakeOAuth) report() string {
	f.lock()
	defer f.unlock()
	return fmt.Sprintf("registered %d, refreshes %d, token answers %q, accepted %q", f.registered, f.refreshes, f.answers, f.acceptedTok)
}

// revokeAll invalidates every token the server has issued.
func (f *fakeOAuth) revokeAll() {
	f.lock()
	defer f.unlock()
	f.access, f.refresh = map[string]bool{}, map[string]bool{}
}

// consent plays the user's browser: it opens the authorization address and
// returns where the authorization server sent it back to, unfollowed.
func consent(t *testing.T, authURL string) string {
	t.Helper()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(authURL)
	if err != nil {
		t.Fatalf("authorize: %v", err)
	}
	_ = resp.Body.Close()
	loc := resp.Header.Get("Location")
	if loc == "" {
		t.Fatalf("authorize answered %d with no redirect", resp.StatusCode)
	}
	return loc
}

func waitStatus(t *testing.T, f *fakeOAuth, m *Manager, name, want string) ServerStatus {
	t.Helper()
	if !waitFor(t, 15*time.Second, func() bool { return statusOf(m, name).Status == want }) {
		t.Fatalf("server %q never reached %q: %+v; the fake: %s", name, want, statusOf(m, name), f.report())
	}
	return statusOf(m, name)
}

// The whole life of a sign-in: a server that needs one waits for the user
// rather than opening a browser by itself; signing in through the loopback
// redirect connects it and saves the sign-in; a later start reuses it,
// refreshing the token and saving the refreshed one; once the authorization
// server revokes it the server waits for the user again; and signing out
// forgets it.
func TestOAuthSignInLifecycle(t *testing.T) {
	f := newFakeOAuth(t)
	writeGlobalConfig(t, map[string]ServerConfig{"remote": {Transport: "http", URL: f.rs.URL}})

	m := startManager(t, NewManager())
	m.Reconcile("")
	if s := waitStatus(t, f, m, "remote", statusUnauthorized); s.SignedIn || !s.CanSignIn || !strings.Contains(s.Error, "sign-in required") {
		t.Fatalf("before any sign-in: want not signed in, sign-in offered and said so; got %+v", s)
	}
	if reg, _ := f.counts(); reg != 0 {
		t.Fatalf("a plain connect registered a client (%d)", reg)
	}

	// Signing in: the address comes back for the UI to open; the browser lands
	// on the loopback callback.
	authURL, err := m.SignIn(t.Context(), "remote")
	if err != nil {
		t.Fatalf("SignIn: %v", err)
	}
	if !strings.HasPrefix(authURL, f.as.URL+"/authorize?") {
		t.Fatalf("sign-in address %q is not the authorization server's", authURL)
	}
	if s := statusOf(m, "remote"); !s.SigningIn {
		t.Fatalf("not reported as signing in: %+v", s)
	}
	callback := consent(t, authURL)
	if !strings.HasPrefix(callback, "http://127.0.0.1:") {
		t.Fatalf("redirected to %q, want the loopback listener", callback)
	}
	resp, err := http.Get(callback) //nolint:gosec // the loopback address the fake redirected to
	if err != nil {
		t.Fatalf("loopback callback: %v", err)
	}
	_ = resp.Body.Close()
	if s := waitStatus(t, f, m, "remote", statusRunning); !s.SignedIn || s.SigningIn {
		t.Fatalf("after sign-in: %+v", s)
	}
	saved := loadOAuth(f.rs.URL)
	if saved == nil || saved.Token == nil || saved.ClientID != "juggler-test-client" {
		t.Fatalf("sign-in not saved: %+v", saved)
	}
	stopAndWait(t, m, "remote")

	// Another process starting the server reuses the saved sign-in, refreshing
	// its expired token and saving the new one for the next.
	m2 := startManager(t, NewManager())
	m2.Reconcile("")
	waitStatus(t, f, m2, "remote", statusRunning)
	if _, refreshes := f.counts(); refreshes == 0 {
		t.Fatal("the saved token was not refreshed")
	}
	if again := loadOAuth(f.rs.URL); again == nil || again.Token.AccessToken == saved.Token.AccessToken {
		t.Fatal("the refreshed token was not saved")
	}
	stopAndWait(t, m2, "remote")

	// Revoked: the server waits for a sign-in, without starting one.
	f.revokeAll()
	registered, _ := f.counts()
	m3 := startManager(t, NewManager())
	m3.Reconcile("")
	waitStatus(t, f, m3, "remote", statusUnauthorized)
	if reg, _ := f.counts(); reg != registered {
		t.Fatal("a revoked sign-in registered a new client by itself")
	}

	// Signing out forgets it.
	if err := m3.SignOut("remote"); err != nil {
		t.Fatalf("SignOut: %v", err)
	}
	if loadOAuth(f.rs.URL) != nil {
		t.Fatal("sign-out left the saved sign-in")
	}
	if s := waitStatus(t, f, m3, "remote", statusUnauthorized); s.SignedIn {
		t.Fatalf("still signed in after sign-out: %+v", s)
	}
}

// Two processes sharing a sign-in never both refresh it: refresh tokens are
// often single-use, so the second to refresh, from the token the first has just
// spent, would lose the sign-in. The test plays the other process, holding the
// sign-ins' lock across a refresh it has not saved yet.
func TestOAuthRefreshWaitsForAnotherProcess(t *testing.T) {
	f := newFakeOAuth(t)
	t.Setenv("JUGGLER_CONFIG_DIR", t.TempDir())
	f.lock()
	f.refresh["refresh-0"] = true
	f.unlock()
	rec := oauthRecord{
		ClientID: "juggler-test-client",
		AuthURL:  f.as.URL + "/authorize",
		TokenURL: f.as.URL + "/token",
		Token:    &oauth2.Token{AccessToken: "access-0", RefreshToken: "refresh-0", Expiry: time.Now().Add(-time.Hour)},
	}
	if err := saveOAuth(f.rs.URL, &rec); err != nil {
		t.Fatalf("seeding the sign-in: %v", err)
	}
	ours := newPersistingTokenSource(f.rs.URL, rec)

	// The other process takes the lock and spends refresh-0.
	other := flock.New(oauthLockPath())
	if err := other.Lock(); err != nil {
		t.Fatalf("taking the lock as the other process: %v", err)
	}
	spent, err := rec.config().TokenSource(t.Context(), rec.Token).Token()
	if err != nil {
		t.Fatalf("the other process's refresh: %v", err)
	}

	type result struct {
		tok *oauth2.Token
		err error
	}
	waiting := make(chan struct{}, 1)
	testHookAwaitingOAuthLock = func() {
		select {
		case waiting <- struct{}{}:
		default:
		}
	}
	t.Cleanup(func() { testHookAwaitingOAuthLock = nil })
	got := make(chan result, 1)
	go func() {
		tok, err := ours.Token()
		got <- result{tok, err}
	}()
	select {
	case <-waiting:
	case r := <-got:
		t.Fatalf("refreshed while another process held the sign-ins' lock: token %+v, err %v", r.tok, r.err)
	}

	// The other process saves what it got and lets go.
	otherRec := rec
	otherRec.Token = spent
	if err := saveOAuthLocked(f.rs.URL, &otherRec); err != nil {
		t.Fatalf("saving as the other process: %v", err)
	}
	if err := other.Unlock(); err != nil {
		t.Fatalf("releasing the lock as the other process: %v", err)
	}

	r := <-got
	if r.err != nil {
		t.Fatalf("refreshing after the other process: %v", r.err)
	}
	f.lock()
	valid := f.access[r.tok.AccessToken]
	f.unlock()
	if !valid {
		t.Fatalf("handed out %q, which the server does not accept", r.tok.AccessToken)
	}
	if saved := loadOAuth(f.rs.URL); saved == nil || saved.Token.AccessToken != r.tok.AccessToken {
		t.Fatalf("the token handed out was not the one saved: %+v", saved)
	}
}

// When the browser is on another device the loopback redirect cannot reach
// Juggler, so the user pastes the address it landed on instead.
func TestOAuthSignInByPastedAddress(t *testing.T) {
	f := newFakeOAuth(t)
	writeGlobalConfig(t, map[string]ServerConfig{"remote": {Transport: "http", URL: f.rs.URL}})
	m := startManager(t, NewManager())
	m.Reconcile("")
	waitStatus(t, f, m, "remote", statusUnauthorized)

	authURL, err := m.SignIn(t.Context(), "remote")
	if err != nil {
		t.Fatalf("SignIn: %v", err)
	}
	landed := consent(t, authURL)
	if err := m.CompleteSignIn("remote", "  "+landed+"\n"); err != nil {
		t.Fatalf("CompleteSignIn: %v", err)
	}
	waitStatus(t, f, m, "remote", statusRunning)
	if err := m.CompleteSignIn("remote", landed); err == nil {
		t.Error("a second paste into a finished sign-in was accepted")
	}
	stopAndWait(t, m, "remote")
}

// Cancelling leaves the server waiting for a sign-in, saying so.
func TestOAuthSignInCancel(t *testing.T) {
	f := newFakeOAuth(t)
	writeGlobalConfig(t, map[string]ServerConfig{"remote": {Transport: "http", URL: f.rs.URL}})
	m := startManager(t, NewManager())
	m.Reconcile("")
	waitStatus(t, f, m, "remote", statusUnauthorized)
	if _, err := m.SignIn(t.Context(), "remote"); err != nil {
		t.Fatalf("SignIn: %v", err)
	}
	if err := m.CancelSignIn("remote"); err != nil {
		t.Fatalf("CancelSignIn: %v", err)
	}
	s := waitStatus(t, f, m, "remote", statusUnauthorized)
	if s.SigningIn || !strings.Contains(s.Error, "cancelled") {
		t.Fatalf("after cancel: %+v", s)
	}
}
