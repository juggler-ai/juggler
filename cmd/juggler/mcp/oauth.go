//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"juggler/internal/atomicio"
	"juggler/internal/httpx"
	"juggler/internal/jlog"
	"juggler/internal/userpaths"

	"github.com/gofrs/flock"
	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"golang.org/x/oauth2"
)

// Signing in to a remote (http) MCP server follows the MCP authorization spec,
// which go-sdk's auth.AuthorizationCodeHandler implements: discovery from the
// server's 401, client registration, PKCE, code exchange. Juggler supplies the
// three things around it:
//
//   - When: only when the user asks (Manager.SignIn). A connect never opens a
//     browser or registers a client by itself; without a usable saved sign-in
//     it ends in statusUnauthorized and waits.
//   - The redirect: a loopback listener on 127.0.0.1 that lives as long as one
//     sign-in. A browser on another device cannot reach it, so the address the
//     browser landed on can be pasted back instead (Manager.CompleteSignIn).
//   - Keeping it: the client and token are saved per server URL in
//     <ConfigDir>/mcp-oauth.json, owner-only, and every refreshed token is saved
//     again, so the next start — in this process or another — reuses it. A
//     refresh and its save hold one lock across processes (withOAuthLock), so
//     two processes sharing a sign-in never both spend its refresh token.

// oauthFileName is the saved sign-ins' filename under the config dir.
const oauthFileName = "mcp-oauth.json"

// signInTimeout bounds how long a sign-in waits for the user to finish in the
// browser before it gives up and frees its loopback port.
const signInTimeout = 10 * time.Minute

// oauthRefreshTimeout bounds one token refresh, which holds the saved
// sign-ins' lock against every other Juggler process while it runs.
const oauthRefreshTimeout = 30 * time.Second

// oauthLockTimeout bounds the wait for the saved sign-ins' lock: well past
// what a holder can take (a refresh under oauthRefreshTimeout, then a save).
const oauthLockTimeout = 2 * time.Minute

var (
	errSignInRequired  = errors.New("sign-in required: sign in to this server in Settings → MCP")
	errSignInCancelled = errors.New("sign-in cancelled")
	errSignInFinished  = errors.New("this sign-in has already finished")
	errSignInTimedOut  = fmt.Errorf("sign-in not finished within %v", signInTimeout)
)

// OAuthConfig is an optional pre-registered client for servers that do not
// offer dynamic client registration.
type OAuthConfig struct {
	ClientID     string   `json:"clientId,omitempty"`
	ClientSecret string   `json:"clientSecret,omitempty"`
	Scopes       []string `json:"scopes,omitempty"`
}

// oauthRecord is one saved sign-in: the client Juggler signed in as, where to
// refresh, and the current token.
type oauthRecord struct {
	ClientID     string        `json:"clientId"`
	ClientSecret string        `json:"clientSecret,omitempty"`
	AuthURL      string        `json:"authUrl"`
	TokenURL     string        `json:"tokenUrl"`
	AuthStyle    int           `json:"authStyle,omitempty"`
	Scopes       []string      `json:"scopes,omitempty"`
	Token        *oauth2.Token `json:"token"`
}

func recordFromConfig(cfg *oauth2.Config, tok *oauth2.Token) oauthRecord {
	return oauthRecord{
		ClientID:     cfg.ClientID,
		ClientSecret: cfg.ClientSecret,
		AuthURL:      cfg.Endpoint.AuthURL,
		TokenURL:     cfg.Endpoint.TokenURL,
		AuthStyle:    int(cfg.Endpoint.AuthStyle),
		Scopes:       cfg.Scopes,
		Token:        tok,
	}
}

func (r *oauthRecord) config() *oauth2.Config {
	return &oauth2.Config{
		ClientID:     r.ClientID,
		ClientSecret: r.ClientSecret,
		Endpoint:     oauth2.Endpoint{AuthURL: r.AuthURL, TokenURL: r.TokenURL, AuthStyle: oauth2.AuthStyle(r.AuthStyle)},
		Scopes:       r.Scopes,
	}
}

type oauthStore struct {
	Servers map[string]*oauthRecord `json:"servers"`
}

// oauthSlot is withOAuthLock's in-process half.
var oauthSlot = make(chan struct{}, 1)

func oauthPath() string {
	return filepath.Join(userpaths.ConfigDir(), oauthFileName)
}

// readOAuthStore reads the saved sign-ins, none when there are none. Reads take
// no lock, so a read can meet a save's rename, which Windows answers with a
// transient refusal: read as "none", that would send a connect out with no
// token and leave the server waiting for a sign-in it already has.
func readOAuthStore() oauthStore {
	store := oauthStore{Servers: map[string]*oauthRecord{}}
	data, err := atomicio.RobustReadFile(oauthPath())
	if err != nil {
		return store
	}
	if json.Unmarshal(data, &store) != nil || store.Servers == nil {
		return oauthStore{Servers: map[string]*oauthRecord{}}
	}
	return store
}

// loadOAuth returns the saved sign-in for a server URL, or nil.
func loadOAuth(serverURL string) *oauthRecord {
	if serverURL == "" {
		return nil
	}
	return readOAuthStore().Servers[serverURL]
}

// oauthLockPath is the cross-process lock over the saved sign-ins.
func oauthLockPath() string {
	return filepath.Join(userpaths.ConfigDir(), "mcp-oauth.lock")
}

// testHookAwaitingOAuthLock, when set, runs just before the sign-ins' lock is
// taken.
var testHookAwaitingOAuthLock func()

// withOAuthLock runs fn holding the sign-ins' lock: oauthSlot against this
// process's goroutines, and a file lock against other Juggler processes. Reads
// need no lock (a save lands by rename); a read-modify-write, and a refresh
// with the save that follows it, do.
func withOAuthLock(fn func() error) error {
	oauthSlot <- struct{}{}
	defer func() { <-oauthSlot }()
	if err := os.MkdirAll(userpaths.ConfigDir(), 0o700); err != nil {
		return err
	}
	if testHookAwaitingOAuthLock != nil {
		testHookAwaitingOAuthLock()
	}
	l := flock.New(oauthLockPath())
	// The holder's work is bounded (a save, or a refresh under
	// oauthRefreshTimeout), so this only expires on a holder that has stopped.
	ctx, cancel := context.WithTimeout(context.Background(), oauthLockTimeout)
	defer cancel()
	locked, err := l.TryLockContext(ctx, 20*time.Millisecond)
	if err != nil {
		return fmt.Errorf("locking the saved sign-ins: %w", err)
	}
	if !locked {
		return errors.New("timed out waiting for the saved sign-ins' lock")
	}
	defer func() {
		if err := l.Unlock(); err != nil {
			jlog.Error("[mcp] releasing the saved sign-ins' lock: %v", err)
		}
	}()
	return fn()
}

// saveOAuth records (rec non-nil) or forgets (rec nil) the sign-in for a URL.
func saveOAuth(serverURL string, rec *oauthRecord) error {
	return withOAuthLock(func() error { return saveOAuthLocked(serverURL, rec) })
}

// saveOAuthLocked is saveOAuth for a caller holding the sign-ins' lock.
func saveOAuthLocked(serverURL string, rec *oauthRecord) error {
	store := readOAuthStore()
	if rec == nil {
		if _, ok := store.Servers[serverURL]; !ok {
			return nil
		}
		delete(store.Servers, serverURL)
	} else {
		store.Servers[serverURL] = rec
	}
	data, err := json.MarshalIndent(store, "", "  ")
	if err != nil {
		return err
	}
	return writePrivateFile(oauthPath(), append(data, '\n'))
}

// persistingTokenSource hands out a saved sign-in's token, refreshing it when
// it expires and saving each refreshed one.
type persistingTokenSource struct {
	key string
	ctx context.Context
	// slot serialises Token: one refresh at a time, holder owns rec and unsaved.
	slot chan struct{}
	rec  oauthRecord
	// unsaved is set while rec holds a refreshed token whose save failed, so
	// the saved one is older than rec's and must not replace it.
	unsaved bool
}

func newPersistingTokenSource(key string, rec oauthRecord) *persistingTokenSource {
	return &persistingTokenSource{
		key:  key,
		ctx:  context.WithValue(context.Background(), oauth2.HTTPClient, httpx.Client(oauthRefreshTimeout)),
		slot: make(chan struct{}, 1),
		rec:  rec,
	}
}

func (p *persistingTokenSource) Token() (*oauth2.Token, error) {
	p.slot <- struct{}{}
	defer func() { <-p.slot }()
	if p.rec.Token.Valid() {
		return p.rec.Token, nil
	}
	var tok *oauth2.Token
	err := withOAuthLock(func() error {
		// Every refresh, in any process, saves before it lets go of the lock,
		// so under it the saved sign-in is the newest. Refresh tokens are often
		// single-use: refreshing from an older copy would spend one another
		// process already spent, and lose the sign-in.
		saved := loadOAuth(p.key)
		if saved == nil || saved.Token == nil {
			// Signed out, here or in another process. Refreshing would save the
			// sign-in back; the stale token's 401 asks for a new one instead.
			tok = p.rec.Token
			return nil
		}
		if !p.unsaved {
			p.rec = *saved
		}
		if p.rec.Token.Valid() || p.rec.Token.RefreshToken == "" {
			// Fresh from another process, or nothing to refresh with: in the
			// latter case the stale token's 401 is what asks for a new sign-in
			// (as go-sdk's own handler does).
			tok = p.rec.Token
			return nil
		}
		fresh, err := p.rec.config().TokenSource(p.ctx, p.rec.Token).Token()
		if err != nil {
			return err
		}
		p.rec.Token = fresh
		tok = fresh
		p.unsaved = false
		if err := saveOAuthLocked(p.key, &p.rec); err != nil {
			p.unsaved = true
			jlog.Error("[mcp] saving refreshed sign-in for %s: %v", p.key, err)
		}
		return nil
	})
	return tok, err
}

// storedAuth is the OAuthHandler for an ordinary connect: it sends the saved
// sign-in's token and, when the server refuses it, reports that a sign-in is
// needed instead of starting one.
type storedAuth struct{ ts oauth2.TokenSource }

func (a *storedAuth) TokenSource(context.Context) (oauth2.TokenSource, error) { return a.ts, nil }

func (a *storedAuth) Authorize(_ context.Context, _ *http.Request, resp *http.Response) error {
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return errSignInRequired
}

// hasStaticAuth reports whether cfg sends its own Authorization header, which
// takes the place of a sign-in.
func hasStaticAuth(cfg ServerConfig) bool {
	for k := range cfg.Headers {
		if strings.EqualFold(k, "Authorization") {
			return true
		}
	}
	return false
}

// oauthHandlerFor returns the OAuthHandler for one connect of an expanded
// config: the interactive one while the user is signing in, the saved sign-in
// otherwise, and none when there is nothing to send.
func oauthHandlerFor(cfg ServerConfig, si *signInFlow) (auth.OAuthHandler, error) {
	if cfg.transportKind() != "http" || hasStaticAuth(cfg) {
		return nil, nil
	}
	if si == nil {
		if rec := loadOAuth(cfg.URL); rec != nil && rec.Token != nil {
			return &storedAuth{ts: newPersistingTokenSource(cfg.URL, *rec)}, nil
		}
		return nil, nil
	}
	key := cfg.URL
	hc := &auth.AuthorizationCodeHandlerConfig{
		RedirectURL:              si.redirect,
		AuthorizationCodeFetcher: si.fetch,
		RequestRefreshToken:      true,
		Client:                   httpx.Client(0),
		NewTokenSource: func(_ context.Context, oc *oauth2.Config, tok *oauth2.Token) (oauth2.TokenSource, error) {
			rec := recordFromConfig(oc, tok)
			if err := saveOAuth(key, &rec); err != nil {
				return nil, fmt.Errorf("saving the sign-in: %w", err)
			}
			return newPersistingTokenSource(key, rec), nil
		},
	}
	if o := cfg.OAuth; o != nil && o.ClientID != "" {
		creds := &oauthex.ClientCredentials{ClientID: o.ClientID}
		if o.ClientSecret != "" {
			creds.ClientSecretAuth = &oauthex.ClientSecretAuth{ClientSecret: o.ClientSecret}
		}
		hc.PreregisteredClient = creds
	} else {
		hc.DynamicClientRegistrationConfig = &auth.DynamicClientRegistrationConfig{
			Metadata: &oauthex.ClientRegistrationMetadata{
				RedirectURIs:            []string{si.redirect},
				TokenEndpointAuthMethod: "none",
				GrantTypes:              []string{"authorization_code", "refresh_token"},
				ResponseTypes:           []string{"code"},
				ClientName:              "Juggler",
				ClientURI:               "https://juggler.studio",
			},
		}
	}
	if o := cfg.OAuth; o != nil && len(o.Scopes) > 0 {
		scopes := o.Scopes
		hc.ScopeFilter = func([]string) []string { return scopes }
	}
	return auth.NewAuthorizationCodeHandler(hc)
}

// callbackResult is what the browser brought back: a code, or the
// authorization server's refusal.
type callbackResult struct {
	res *auth.AuthorizationResult
	err error
}

// signInFlow is one interactive sign-in. The connect it belongs to runs under
// ctx; its loopback listener takes the browser's redirect.
type signInFlow struct {
	ctx      context.Context
	cancel   context.CancelFunc
	redirect string
	srv      *http.Server

	authURL  chan string         // the address to open, once known
	result   chan callbackResult // the browser's answer
	done     chan error          // the connect's outcome
	finished chan struct{}       // closed by finish
	once     sync.Once
}

func newSignInFlow() (*signInFlow, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("opening the sign-in callback: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), signInTimeout)
	f := &signInFlow{
		ctx:      ctx,
		cancel:   cancel,
		redirect: fmt.Sprintf("http://127.0.0.1:%d/callback", ln.Addr().(*net.TCPAddr).Port),
		authURL:  make(chan string, 1),
		result:   make(chan callbackResult, 1),
		done:     make(chan error, 1),
		finished: make(chan struct{}),
	}
	f.srv = &http.Server{Handler: http.HandlerFunc(f.serveCallback), ReadHeaderTimeout: 30 * time.Second}
	go func() { _ = f.srv.Serve(ln) }()
	return f, nil
}

// fetch is the AuthorizationCodeFetcher: it publishes the address for the UI
// to open and waits for the browser's answer.
func (f *signInFlow) fetch(ctx context.Context, args *auth.AuthorizationArgs) (*auth.AuthorizationResult, error) {
	select {
	case <-f.finished:
		// A token refused later in the session: that needs a new sign-in.
		return nil, errSignInRequired
	default:
	}
	select {
	case f.authURL <- args.URL:
	default:
	}
	select {
	case r := <-f.result:
		return r.res, r.err
	case <-ctx.Done():
		if why := f.abandoned(); why != nil {
			return nil, why
		}
		return nil, ctx.Err()
	}
}

// abandoned reports why the sign-in ended before finishing — cancelled by the
// user, or left past signInTimeout — or nil while it is live. Nil-safe, for a
// connect that has no sign-in.
func (f *signInFlow) abandoned() error {
	if f == nil {
		return nil
	}
	select {
	case <-f.finished:
		return nil
	default:
	}
	switch {
	case errors.Is(f.ctx.Err(), context.Canceled):
		return errSignInCancelled
	case errors.Is(f.ctx.Err(), context.DeadlineExceeded):
		return errSignInTimedOut
	}
	return nil
}

// deliver hands the browser's redirect parameters to the waiting fetch.
func (f *signInFlow) deliver(q url.Values) error {
	var r callbackResult
	if e := q.Get("error"); e != "" {
		msg := e
		if d := q.Get("error_description"); d != "" {
			msg += ": " + d
		}
		r.err = fmt.Errorf("the authorization server refused the sign-in (%s)", msg)
	} else if code := q.Get("code"); code != "" {
		r.res = &auth.AuthorizationResult{Code: code, State: q.Get("state"), Iss: q.Get("iss")}
	} else {
		return errors.New("that address carries no sign-in result: paste the whole address the browser ended on")
	}
	select {
	case <-f.finished:
		return errSignInFinished
	default:
	}
	select {
	case f.result <- r:
		return r.err
	default:
		return errSignInFinished
	}
}

// deliverPasted takes the address the browser landed on, as the user copied it.
func (f *signInFlow) deliverPasted(pasted string) error {
	u, err := url.Parse(strings.TrimSpace(pasted))
	if err != nil || u.RawQuery == "" {
		return errors.New("that is not the address the browser ended on")
	}
	return f.deliver(u.Query())
}

func (f *signInFlow) serveCallback(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/callback" {
		http.NotFound(w, r)
		return
	}
	title, body := "Signed in", "You can close this tab and return to Juggler."
	if err := f.deliver(r.URL.Query()); err != nil {
		title, body = "Sign-in failed", err.Error()
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = fmt.Fprintf(w, "<!doctype html><meta charset=utf-8><title>%s</title><body style=\"font-family:system-ui;margin:3em\"><h1>%s</h1><p>%s</p>",
		html.EscapeString(title), html.EscapeString(title), html.EscapeString(body))
}

// finish records the connect's outcome and releases the listener. Idempotent.
func (f *signInFlow) finish(err error) {
	f.once.Do(func() {
		close(f.finished)
		f.done <- err
		f.cancel()
		go func() {
			// Let the browser's callback page finish loading before closing.
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = f.srv.Shutdown(ctx)
		}()
	})
}

// SignIn starts an interactive sign-in to the http server name and returns the
// address the user must open to finish it. An empty address with no error
// means the server connected without needing one.
func (m *Manager) SignIn(ctx context.Context, name string) (string, error) {
	f, err := newSignInFlow()
	if err != nil {
		return "", err
	}
	resp := make(chan mcpResp, 1)
	m.reqCh <- mcpReq{kind: reqSignIn, server: name, flow: f, resp: resp}
	if err := (<-resp).err; err != nil {
		f.finish(err)
		return "", err
	}
	select {
	case u := <-f.authURL:
		return u, nil
	case err := <-f.done:
		return "", err
	case <-ctx.Done():
		f.cancel()
		return "", ctx.Err()
	}
}

// CompleteSignIn finishes the sign-in to name with the address the browser
// ended on, for a browser that could not reach the loopback listener.
func (m *Manager) CompleteSignIn(name, landedURL string) error {
	f := m.signInFlowOf(name)
	if f == nil {
		return fmt.Errorf("no sign-in to %q is waiting", name)
	}
	return f.deliverPasted(landedURL)
}

// CancelSignIn abandons the sign-in to name, if one is waiting.
func (m *Manager) CancelSignIn(name string) error {
	if f := m.signInFlowOf(name); f != nil {
		f.cancel()
	}
	return nil
}

// SignOut forgets the saved sign-in for name and reconnects without it.
func (m *Manager) SignOut(name string) error {
	resp := make(chan mcpResp, 1)
	m.reqCh <- mcpReq{kind: reqSignOut, server: name, resp: resp}
	return (<-resp).err
}

func (m *Manager) signInFlowOf(name string) *signInFlow {
	resp := make(chan mcpResp, 1)
	m.reqCh <- mcpReq{kind: reqSignInFlow, server: name, resp: resp}
	return (<-resp).flow
}

// handleSignIn restarts name as an interactive connect bound to f. Must run on
// the manager goroutine.
func (m *Manager) handleSignIn(servers map[string]*serverState, name string, f *signInFlow) error {
	s := servers[name]
	switch {
	case s == nil:
		return fmt.Errorf("unknown mcp server %q", name)
	case !s.cfg.IsEnabled():
		return fmt.Errorf("mcp server %q is disabled", name)
	case s.cfg.untrusted:
		return fmt.Errorf("mcp server %q is not trusted yet", name)
	case s.cfg.transportKind() != "http":
		return fmt.Errorf("signing in needs the http transport; %q uses %s", name, s.cfg.transportKind())
	case hasStaticAuth(s.cfg):
		return fmt.Errorf("%q sends its own Authorization header — remove it to sign in instead", name)
	}
	m.stopServer(s)
	s.attempts = 0
	s.signIn = f
	m.startServer(s)
	if s.status != statusStarting {
		s.signIn = nil
		return errors.New(s.lastErr)
	}
	return nil
}

// handleSignOut forgets name's saved sign-in and restarts it. Must run on the
// manager goroutine.
func (m *Manager) handleSignOut(servers map[string]*serverState, name string) error {
	s := servers[name]
	if s == nil {
		return fmt.Errorf("unknown mcp server %q", name)
	}
	key := s.oauthKey
	if key == "" {
		cfg, err := expandConfig(s.cfg, s.cfg.projectRoot)
		if err != nil {
			return err
		}
		key = cfg.URL
	}
	if err := saveOAuth(key, nil); err != nil {
		return err
	}
	s.signedIn = false
	if s.cfg.IsEnabled() {
		m.stopServer(s)
		s.attempts = 0
		m.startServer(s)
	}
	return nil
}
