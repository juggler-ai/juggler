//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"juggler/internal/httpx"
	"juggler/internal/jlog"

	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Server status values, exposed verbatim to the engine/UI.
const (
	statusStopped  = "stopped"
	statusStarting = "starting"
	statusRunning  = "running"
	statusFailed   = "failed"
	// statusUntrusted is a project stdio server whose command the user has not
	// trusted (trust.go). It is never started until they do.
	statusUntrusted = "untrusted"
	// statusUnauthorized is a remote server that refused Juggler's credentials
	// (HTTP 401 or 403). Retrying cannot fix it, so it waits for the user.
	statusUnauthorized = "unauthorized"
)

// untrustedMessage and untrustedRemoteMessage are the errors an untrusted
// local or remote server reports.
const (
	untrustedMessage       = "not started: this command comes from the project's .juggler/mcp.json — trust it in Settings → MCP to run it"
	untrustedRemoteMessage = "not connected: this server comes from the project's .juggler/mcp.json — trust it in Settings → MCP to connect to it"
)

const (
	// maxRestartAttempts bounds crash-restart before a server is marked failed,
	// so a broken server never restart-loops silently.
	maxRestartAttempts = 3
	// stderrRingBytes is how much recent stderr is retained per server for the
	// diagnostics UI (mcpGetLog).
	stderrRingBytes = 32 * 1024
	// connectTimeout bounds a single initialize+list handshake.
	connectTimeout = 30 * time.Second
)

const (
	// defaultRestartBackoff is the fixed delay before a crash restart. Kept
	// simple in phase 1 (no exponential curve); the attempt cap is the real
	// safety valve.
	defaultRestartBackoff = 2 * time.Second

	// defaultSettleTimeout bounds how long a snapshot caller waits for servers
	// that are still on their first connect attempt. A turn's tool list is built
	// from a snapshot, so answering early with a half-discovered set is how a
	// model ends up unable to see a tool the UI is happily listing; waiting is
	// the lesser cost. It must stay well inside the worker's context/tool request
	// timeout, so a server that never answers delays the first turn rather than
	// failing it.
	defaultSettleTimeout = 5 * time.Second
)

// ToolInfo is a discovered tool, flattened for the engine. It intentionally
// mirrors the fields the JS context item needs to build a tool definition.
type ToolInfo struct {
	Server       string `json:"server"`
	Name         string `json:"name"`         // raw MCP tool name
	Title        string `json:"title"`        // display title (falls back to name)
	Description  string `json:"description"`  // server-provided, may be long
	InputSchema  any    `json:"inputSchema"`  // JSON Schema object as decoded from the server
	ReadOnly     bool   `json:"readOnly"`     // annotations.readOnlyHint
	Destructive  bool   `json:"destructive"`  // annotations.destructiveHint (meaningful when !ReadOnly)
	SchemaTokens int    `json:"schemaTokens"` // ~chars/4 estimate of the whole definition the model is sent (estimateToolTokens)
	AutoApprove  bool   `json:"autoApprove"`  // the server is pre-approved (ServerConfig.AutoApprove)
}

// ServerStatus is one entry in the mcpListServers response.
type ServerStatus struct {
	Name         string `json:"name"`
	Status       string `json:"status"`
	Error        string `json:"error,omitempty"`
	Transport    string `json:"transport"`
	Enabled      bool   `json:"enabled"`
	ToolCount    int    `json:"toolCount"`
	SchemaTokens int    `json:"schemaTokens"`
	ServerName   string `json:"serverName,omitempty"`
	ServerVer    string `json:"serverVersion,omitempty"`
	// SignedIn reports a saved sign-in for this server (oauth.go); SigningIn,
	// a sign-in waiting for the user to finish it in the browser.
	SignedIn  bool `json:"signedIn,omitempty"`
	SigningIn bool `json:"signingIn,omitempty"`
	// CanSignIn reports a server whose last refusal offered a sign-in, or
	// one already signed in to.
	CanSignIn bool `json:"canSignIn,omitempty"`
}

// serverState is owned exclusively by the manager goroutine. The session pointer
// is the one exception: once assigned it is safe for concurrent use (the SDK
// session is goroutine-safe), so callTool can use it off-goroutine.
type serverState struct {
	name    string
	cfg     ServerConfig
	status  string
	lastErr string
	tools   []ToolInfo
	// rawTools is the server's own tool list before cfg's filter and fixed
	// arguments shape it into tools, kept so an edit to either reshapes the
	// list without respawning the server.
	rawTools []ToolInfo
	srvName  string
	srvVer   string
	session  *mcp.ClientSession
	stderr   *tailRing
	attempts int
	// generation increments on every stop/reconfigure so stale connect/crash
	// events from a superseded process are ignored.
	generation int
	// restartTimer is the pending crash restart (handleCrashed), if any. Any
	// start or stop cancels it.
	restartTimer *time.Timer
	// waiters are callTool callers parked until this server reaches a terminal
	// start outcome (running or failed).
	waiters []chan ensureResult
	// signIn is the interactive sign-in the current connect belongs to, if any.
	signIn *signInFlow
	// oauthKey is the expanded URL a sign-in is saved under, set at each start;
	// signedIn whether one is saved.
	oauthKey string
	signedIn bool
	// offersSignIn records that the server's last 401 offered a sign-in.
	offersSignIn bool
}

// ensureResult is delivered to a parked callTool caller. defaultArgs and allows
// are a snapshot of the server's argument/visibility policy taken on the manager
// goroutine, so CallTool can apply them without touching shared state.
type ensureResult struct {
	session     *mcp.ClientSession
	err         error
	defaultArgs map[string]any    // configured fixed arguments, merged into each call
	allows      func(string) bool // reports whether a raw tool name is permitted
}

// reqKind enumerates messages to the manager goroutine.
type reqKind int

const (
	reqReconcile reqKind = iota
	reqListServers
	reqSnapshot
	reqSnapshotSettled
	reqListTools
	reqEnsure
	reqAwait
	reqControl
	reqGetLog
	reqSetHook
	reqClose
	reqSync
	reqSignIn
	reqSignInFlow
	reqSignOut
	// internal events posted by connect/monitor goroutines
	evStarting
	evConnected
	evCrashed
	evAppendLog
	evToolsChanged
	evSetTools
	evSettleTimeout
	evRestart
)

type mcpReq struct {
	kind    reqKind
	project string
	server  string
	action  string
	// event payloads
	generation int
	session    *mcp.ClientSession
	srvName    string
	srvVer     string
	tools      []ToolInfo
	logData    string
	err        error
	hookFn     func()
	flow       *signInFlow
	// response
	resp chan mcpResp
}

type mcpResp struct {
	servers  []ServerStatus
	tools    []ToolInfo
	complete bool
	ensure   ensureResult
	log      string
	flow     *signInFlow
	err      error
}

// Manager is the process-global MCP client. Construct with NewManager and call
// Start once; all state lives behind reqCh and is owned by the run goroutine.
type Manager struct {
	reqCh chan mcpReq
	// restartBackoff and settleTimeout are read by the run goroutine. NewManager
	// sets them to their defaults; a test may change them before Start, and
	// nothing may change them after.
	restartBackoff time.Duration
	settleTimeout  time.Duration
	// onChange is owned by the run goroutine: it is invoked whenever the
	// discovered tool snapshot changes, so the engine can reload registries.
	// Installed via the reqSetHook message (never written from another
	// goroutine) so there is no data race.
	onChange func()
	// settleWaiters are snapshot callers parked until no server is still on its
	// first connect attempt. Owned by the run goroutine, like onChange.
	settleWaiters []chan mcpResp
	// settleTimers are the settleTimeout timers of the parked settleWaiters,
	// cancelled when the waiters are released. Owned by the run goroutine.
	settleTimers []*time.Timer
	// closed is set by Close, after which no server starts. Owned by the run
	// goroutine, like onChange.
	closed bool
	// connects counts the connect goroutines still in their handshake, and
	// sessionCloses the sessions being closed (closeSession), so Close can wait
	// for both. Each Add is made on the run goroutine.
	connects      sync.WaitGroup
	sessionCloses sync.WaitGroup
	// background counts the other goroutines a server's life starts — session
	// monitors, re-lists, and timers that have fired or are pending — so Close
	// can wait for them too. Each Add is made on the run goroutine, or on a
	// connect goroutine that connects still counts.
	background sync.WaitGroup
}

// pkg-global manager instance, wired by Register (ops.go).
var manager *Manager

// NewManager creates a manager. Start must be called to run its goroutine.
func NewManager() *Manager {
	return &Manager{
		reqCh:          make(chan mcpReq, 32),
		restartBackoff: defaultRestartBackoff,
		settleTimeout:  defaultSettleTimeout,
	}
}

// Start launches the manager goroutine. Call once at process startup.
func (m *Manager) Start() { go m.run() }

// Close stops every server — closing a stdio server's session ends its
// process — and waits until they have stopped, and every goroutine and timer
// their lives started has finished, or ctx ends, whichever is first. No server
// starts after it: a tool call made later fails. The manager goroutine itself
// keeps answering, so nothing that asks of it afterwards hangs.
func (m *Manager) Close(ctx context.Context) error {
	if err := m.roundTrip(ctx, reqClose); err != nil {
		return err
	}
	// A handshake still in flight hands back a session after the stop; it is
	// closed as superseded once the run goroutine sees it, which the sync round
	// trip orders before the wait on the closes.
	if err := waitGroupCtx(ctx, &m.connects); err != nil {
		return err
	}
	if err := m.roundTrip(ctx, reqSync); err != nil {
		return err
	}
	if err := waitGroupCtx(ctx, &m.sessionCloses); err != nil {
		return err
	}
	// Every session is closed, so each monitor's Wait has returned; the stops
	// cancelled the restart timers, and releasing the settle waiters theirs.
	return waitGroupCtx(ctx, &m.background)
}

// goBackground runs fn on a goroutine counted by background. Must run on the
// manager goroutine, or on a connect goroutine.
func (m *Manager) goBackground(fn func()) {
	m.background.Add(1)
	go func() {
		defer m.background.Done()
		fn()
	}()
}

// after posts req to the manager goroutine once d has passed, counted by
// background until it is posted or cancelled (cancelTimer). Must run on the
// manager goroutine.
func (m *Manager) after(d time.Duration, req mcpReq) *time.Timer {
	m.background.Add(1)
	return time.AfterFunc(d, func() {
		defer m.background.Done()
		m.reqCh <- req
	})
}

// cancelTimer stops a timer made by after. A nil timer, or one that has already
// fired, is left alone: its callback accounts for itself.
func (m *Manager) cancelTimer(t *time.Timer) {
	if t != nil && t.Stop() {
		m.background.Done()
	}
}

// roundTrip sends one request to the manager goroutine and waits for its
// answer, or for ctx to end.
func (m *Manager) roundTrip(ctx context.Context, kind reqKind) error {
	resp := make(chan mcpResp, 1)
	select {
	case m.reqCh <- mcpReq{kind: kind, resp: resp}:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-resp:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// waitGroupCtx waits for wg, or for ctx to end.
func waitGroupCtx(ctx context.Context, wg *sync.WaitGroup) error {
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// closeSession closes sess off the manager goroutine, counted so Close can wait
// for it. Must run on the manager goroutine.
func (m *Manager) closeSession(sess *mcp.ClientSession) {
	m.sessionCloses.Add(1)
	go func() {
		defer m.sessionCloses.Done()
		_ = sess.Close()
	}()
}

// notifyChange fires the change hook without blocking the manager goroutine.
func (m *Manager) notifyChange() {
	if m.onChange != nil {
		go m.onChange()
	}
}

// run is the single owner goroutine for all server state.
func (m *Manager) run() {
	servers := map[string]*serverState{}
	activeProject := ""

	for req := range m.reqCh {
		switch req.kind {
		case reqReconcile:
			activeProject = req.project
			m.reconcile(servers, req.project)
			req.resp <- mcpResp{}

		case reqListServers:
			req.resp <- mcpResp{servers: listStatuses(servers)}

		case reqSnapshot:
			req.resp <- mcpResp{tools: flattenTools(servers), complete: discoveryComplete(servers)}

		case reqSnapshotSettled:
			if firstStartPending(servers) {
				m.settleWaiters = append(m.settleWaiters, req.resp)
				m.settleTimers = append(m.settleTimers, m.after(m.settleTimeout, mcpReq{kind: evSettleTimeout}))
			} else {
				req.resp <- mcpResp{tools: flattenTools(servers), complete: discoveryComplete(servers)}
			}

		case reqListTools:
			var out []ToolInfo
			if req.server == "" {
				out = flattenTools(servers)
			} else if s := servers[req.server]; s != nil {
				out = s.toolInfos()
			}
			req.resp <- mcpResp{tools: out}

		case reqEnsure:
			m.handleEnsure(servers, req)

		case reqAwait:
			// Parked with the callTool callers, which are woken at the same
			// terminal outcomes; the result itself is unused.
			if s := servers[req.server]; s != nil && s.status == statusStarting {
				s.waiters = append(s.waiters, forward(req.resp))
			} else {
				req.resp <- mcpResp{}
			}

		case reqControl:
			req.resp <- mcpResp{err: m.handleControl(servers, req.server, req.action, activeProject)}

		case reqSetHook:
			m.onChange = req.hookFn

		case reqClose:
			m.closed = true
			for _, s := range servers {
				m.stopServer(s)
			}
			req.resp <- mcpResp{}

		case reqSync:
			req.resp <- mcpResp{}

		case reqSignIn:
			req.resp <- mcpResp{err: m.handleSignIn(servers, req.server, req.flow)}

		case reqSignInFlow:
			var flow *signInFlow
			if s := servers[req.server]; s != nil {
				flow = s.signIn
			}
			req.resp <- mcpResp{flow: flow}

		case reqSignOut:
			req.resp <- mcpResp{err: m.handleSignOut(servers, req.server)}

		case reqGetLog:
			log := ""
			if s := servers[req.server]; s != nil && s.stderr != nil {
				log = string(s.stderr.bytes())
			}
			req.resp <- mcpResp{log: log}

		case evStarting:
			if s := servers[req.server]; s != nil && s.generation == req.generation {
				s.status = statusStarting
			}

		case evConnected:
			m.handleConnected(servers, req)

		case evCrashed:
			m.handleCrashed(servers, req)

		case evAppendLog:
			if s := servers[req.server]; s != nil && s.stderr != nil {
				s.stderr.write([]byte(req.logData))
			}

		case evToolsChanged:
			// The server announced tools/list_changed; re-list off-goroutine.
			if s := servers[req.server]; s != nil && s.session != nil && s.generation == req.generation {
				name, gen, sess := req.server, req.generation, s.session
				m.goBackground(func() { m.relist(name, gen, sess) })
			}

		case evSetTools:
			if s := servers[req.server]; s != nil && s.generation == req.generation {
				s.rawTools = req.tools
				s.tools = applyServerConfig(s.cfg, req.tools)
				m.notifyChange()
			}

		case evRestart:
			// A crashed server's backoff ended (handleCrashed). It restarts only
			// if nothing since has stopped, restarted or replaced it.
			if s := servers[req.server]; s != nil && s.status == statusStarting && s.session == nil {
				m.startServer(s)
			}

		case evSettleTimeout:
			// The wait is bounded, not conditional: a server that never answers
			// hands back whatever has been discovered so far rather than holding
			// the turn that asked.
			if len(m.settleWaiters) > 0 {
				jlog.Info("[mcp] still starting after %v — answering with %d tool(s) discovered so far",
					m.settleTimeout, len(flattenTools(servers)))
				m.releaseSettleWaiters(servers)
			}
		}

		// Any message can be the one that settles the last starting server, so the
		// check lives here rather than in each handler that could clear it.
		if len(m.settleWaiters) > 0 && !firstStartPending(servers) {
			m.releaseSettleWaiters(servers)
		}
	}
}

// firstStartPending reports whether any enabled server is still on its FIRST
// connect attempt, i.e. has never reached a terminal outcome. A server being
// restarted after a crash does not count: it has already answered once, and its
// backoff must not hold up a tool list.
func firstStartPending(servers map[string]*serverState) bool {
	for _, s := range servers {
		if s.cfg.IsEnabled() && s.status == statusStarting && s.attempts == 0 {
			return true
		}
	}
	return false
}

// releaseSettleWaiters hands the current snapshot to every parked caller.
func (m *Manager) releaseSettleWaiters(servers map[string]*serverState) {
	tools := flattenTools(servers)
	complete := discoveryComplete(servers)
	for _, w := range m.settleWaiters {
		w <- mcpResp{tools: tools, complete: complete}
	}
	m.settleWaiters = nil
	for _, t := range m.settleTimers {
		m.cancelTimer(t)
	}
	m.settleTimers = nil
}

// discoveryComplete reports whether every enabled server has published its tool
// list — i.e. whether this snapshot is all there is ever going to be.
//
// The engine caches the snapshot it builds tool lists from, and uses this to
// decide whether that cache may be latched. While it is false the engine re-asks
// once a turn, so a server that arrives late is picked up by the next turn. That
// retry is the backstop for the change broadcast: with only the broadcast, one
// missed notification left the model with no MCP tools for the rest of the
// session while every UI surface listed them in full.
//
// An enabled server that never connects therefore keeps this false, costing one
// cheap snapshot call per turn. That is the intended trade: a wrong answer must
// never be the one that gets latched.
func discoveryComplete(servers map[string]*serverState) bool {
	for _, s := range servers {
		// An untrusted or unauthorized server changes only when the user acts,
		// and that reconcile fires the change hook, so it holds nothing back.
		if s.cfg.IsEnabled() && s.status != statusRunning && s.status != statusUntrusted && s.status != statusUnauthorized {
			return false
		}
	}
	return true
}

// reconcile diffs the desired config against running servers: it stops servers
// that were removed or disabled, updates configs, and starts newly-enabled ones.
//
// A server whose spawn config (spawnKey) changed is spawned again, because its
// process is the old command with the old environment; a failed one gets a fresh
// set of attempts, since the edit is likely its fix. An edit that changes only
// how its tools are shaped reshapes the list it already has.
func (m *Manager) reconcile(servers map[string]*serverState, project string) {
	desired, err := loadMergedConfig(project)
	if err != nil {
		jlog.Error("[mcp] config load failed for %s: %v", project, err)
		return
	}

	// Stop servers no longer desired or now disabled.
	for name, s := range servers {
		dc, ok := desired[name]
		if !ok || !dc.IsEnabled() {
			m.stopServer(s)
			if !ok {
				delete(servers, name)
			} else {
				s.cfg = dc
				s.status = statusStopped
			}
		}
	}

	changed := false
	for name, dc := range desired {
		s := servers[name]
		if s == nil {
			s = &serverState{name: name, status: statusStopped, stderr: newTailRing(stderrRingBytes)}
			servers[name] = s
			changed = true
		}
		// Engines cache the snapshot they approve from, and nothing else about
		// a running server changes when only this flag does.
		if s.cfg.AutoApprove != dc.AutoApprove && len(s.tools) > 0 {
			changed = true
		}
		wasUntrusted := s.status == statusUntrusted
		if dc.IsEnabled() && s.status != statusStopped && !wasUntrusted && spawnKey(s.cfg) != spawnKey(dc) {
			jlog.Info("[mcp] config of server %q changed; restarting it", name)
			m.stopServer(s)
			s.attempts = 0
			changed = true
		} else if s.rawTools != nil && toolShapeKey(s.cfg) != toolShapeKey(dc) {
			s.tools = applyServerConfig(dc, s.rawTools)
			changed = true
		}
		s.cfg = dc
		if dc.IsEnabled() && (s.status == statusStopped || (wasUntrusted && !dc.untrusted)) {
			m.startServer(s)
			changed = changed || wasUntrusted
		}
	}
	if changed {
		m.notifyChange()
	}
}

// failStart marks a server failed before it could launch (bad config) and wakes
// any parked callers with the reason. Must run on the manager goroutine.
func (m *Manager) failStart(s *serverState, msg string) {
	s.status = statusFailed
	s.lastErr = msg
	m.drainWaiters(s, ensureResult{err: fmt.Errorf("mcp server %q: %s", s.name, msg)})
}

// startServer transitions a stopped server to starting and launches its connect
// goroutine. Must run on the manager goroutine.
func (m *Manager) startServer(s *serverState) {
	// Every start — reconcile, a tool call, Start/Restart, a crash restart —
	// comes through here, so this is the one gate on running a command, or
	// contacting a server, that a repository supplied. Whatever this start
	// becomes, it supersedes a crash restart still waiting out its backoff.
	m.cancelTimer(s.restartTimer)
	s.restartTimer = nil
	if m.closed {
		m.failStart(s, "MCP has shut down")
		return
	}
	if s.cfg.untrusted {
		msg := untrustedMessage
		if s.cfg.transportKind() != "stdio" {
			msg = untrustedRemoteMessage
		}
		s.status = statusUntrusted
		s.lastErr = msg
		m.drainWaiters(s, ensureResult{err: fmt.Errorf("mcp server %q %s", s.name, msg)})
		return
	}
	switch s.cfg.transportKind() {
	case "stdio":
		if strings.TrimSpace(s.cfg.Command) == "" {
			// An entry with a url and no transport is a remote server whose
			// transport line was left out, not a stdio server missing its
			// command — say so, because "no command configured" sends the reader
			// looking for the wrong mistake entirely.
			if strings.TrimSpace(s.cfg.URL) != "" {
				m.failStart(s, `has a "url" but no transport — add "transport": "http" (or "sse") to this entry`)
				return
			}
			m.failStart(s, "no command configured")
			return
		}
	case "http", "sse":
		if strings.TrimSpace(s.cfg.URL) == "" {
			m.failStart(s, "no url configured")
			return
		}
	default:
		m.failStart(s, fmt.Sprintf("unsupported transport %q", s.cfg.transportKind()))
		return
	}
	// Expanded here, at every start, so a restart picks up an edited env file;
	// s.cfg keeps the text as written, which reconcile compares against.
	cfg, err := expandConfig(s.cfg, s.cfg.projectRoot)
	if err != nil {
		m.failStart(s, err.Error())
		return
	}
	key := ""
	if cfg.transportKind() == "http" {
		key = cfg.URL
	}
	if key != s.oauthKey {
		s.offersSignIn = false
	}
	s.oauthKey = key
	s.signedIn = loadOAuth(s.oauthKey) != nil
	s.generation++
	s.status = statusStarting
	s.lastErr = ""
	gen := s.generation
	name := s.name
	si := s.signIn
	jlog.Info("[mcp] starting server %q (%s)", name, cfg.transportKind())
	m.connects.Add(1)
	go func() {
		defer m.connects.Done()
		m.connect(name, gen, cfg, si)
	}()
}

// stopServer closes a running session and marks the server stopped. Bumping the
// generation makes any in-flight connect/monitor events for the old process
// no-ops. Must run on the manager goroutine.
func (m *Manager) stopServer(s *serverState) {
	s.generation++
	m.cancelTimer(s.restartTimer)
	s.restartTimer = nil
	if s.session != nil {
		m.closeSession(s.session)
		s.session = nil
	}
	s.status = statusStopped
	s.tools = nil
	s.rawTools = nil
	if s.signIn != nil {
		s.signIn.cancel()
		s.signIn = nil
	}
	// Fail any parked callers.
	m.drainWaiters(s, ensureResult{err: fmt.Errorf("mcp server %q stopped", s.name)})
}

// connect runs the blocking handshake off the manager goroutine and posts the
// outcome back as an event.
//
// si is the interactive sign-in this connect belongs to, or nil. Its context
// replaces the connect timeout, since it waits on the user in the browser, and
// it is told the outcome.
func (m *Manager) connect(name string, gen int, cfg ServerConfig, si *signInFlow) {
	m.reqCh <- mcpReq{kind: evStarting, server: name, generation: gen}

	var ctx context.Context
	var cancel context.CancelFunc
	if si != nil {
		ctx, cancel = context.WithCancel(si.ctx)
	} else {
		ctx, cancel = context.WithTimeout(context.Background(), connectTimeout)
	}
	defer cancel()
	var outcome error
	if si != nil {
		defer func() { si.finish(outcome) }()
	}

	rec := &authRecorder{}
	oauth, err := oauthHandlerFor(cfg, si)
	if err != nil {
		outcome = fmt.Errorf("sign-in: %w", err)
		m.reqCh <- mcpReq{kind: evCrashed, server: name, generation: gen, err: outcome}
		return
	}
	transport, err := m.buildTransport(name, cfg, rec, oauth)
	if err != nil {
		outcome = err
		m.reqCh <- mcpReq{kind: evCrashed, server: name, generation: gen, err: err}
		return
	}

	client := mcp.NewClient(&mcp.Implementation{Name: "juggler", Version: "1.0.0"}, &mcp.ClientOptions{
		ToolListChangedHandler: func(context.Context, *mcp.ToolListChangedRequest) {
			m.reqCh <- mcpReq{kind: evToolsChanged, server: name, generation: gen}
		},
	})

	session, err := client.Connect(ctx, transport, nil)
	if err != nil {
		if why := si.abandoned(); why != nil {
			// The SDK surfaces a cancelled sign-in as whichever call noticed
			// first; the flow knows why it ended.
			err = why
		}
		outcome = rec.classify(fmt.Errorf("connect: %w", err))
		m.reqCh <- mcpReq{kind: evCrashed, server: name, generation: gen, err: outcome}
		return
	}

	tools, err := listTools(ctx, name, session)
	if err != nil {
		_ = session.Close()
		outcome = rec.classify(fmt.Errorf("tools/list: %w", err))
		m.reqCh <- mcpReq{kind: evCrashed, server: name, generation: gen, err: outcome}
		return
	}

	info := session.InitializeResult()
	srvName, srvVer := "", ""
	if info != nil && info.ServerInfo != nil {
		srvName, srvVer = info.ServerInfo.Name, info.ServerInfo.Version
	}
	m.reqCh <- mcpReq{
		kind: evConnected, server: name, generation: gen,
		session: session, tools: tools, srvName: srvName, srvVer: srvVer,
	}

	// Monitor the session; when it ends, report a crash so the manager can
	// restart or mark it failed.
	m.goBackground(func() {
		werr := session.Wait()
		m.reqCh <- mcpReq{kind: evCrashed, server: name, generation: gen, err: rec.classify(waitErr(werr))}
	})
}

// buildTransport constructs the SDK transport for a server from its configured
// transport kind, which normalize() has already reduced to one of three
// canonical values. stdio spawns a child process and routes its stderr into the
// server's log ring; http and sse connect to a remote URL, with any configured
// headers injected on every request. startServer has already validated that the
// required Command/URL is present for the kind.
func (m *Manager) buildTransport(name string, cfg ServerConfig, rec *authRecorder, oauth auth.OAuthHandler) (mcp.Transport, error) {
	switch cfg.transportKind() {
	case "stdio":
		cmd := exec.Command(cfg.Command, cfg.Args...) //nolint:gosec // user-approved server command
		cmd.Env = os.Environ()
		for k, v := range cfg.Env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		// Route stderr into the server's ring via events so the manager goroutine
		// remains the sole owner of the ring buffer.
		cmd.Stderr = &logWriter{ch: m.reqCh, server: name}
		return &mcp.CommandTransport{Command: cmd}, nil
	case "http":
		return &mcp.StreamableClientTransport{
			Endpoint:     cfg.URL,
			HTTPClient:   httpClientWithHeaders(cfg.Headers, rec),
			OAuthHandler: oauth,
		}, nil
	case "sse":
		return &mcp.SSEClientTransport{
			Endpoint:   cfg.URL,
			HTTPClient: httpClientWithHeaders(cfg.Headers, rec),
		}, nil
	default:
		return nil, fmt.Errorf("unsupported transport %q", cfg.transportKind())
	}
}

// httpClientWithHeaders returns a proxy-aware *http.Client that injects the
// given static headers (e.g. Authorization) on every request, so remote MCP
// servers are reachable through a configured proxy, and notes in rec any
// response refusing those credentials.
func httpClientWithHeaders(headers map[string]string, rec *authRecorder) *http.Client {
	return &http.Client{Transport: &headerRoundTripper{headers: headers, rec: rec, base: httpx.Transport()}}
}

// headerRoundTripper is an http.RoundTripper that sets static headers on each
// outgoing request before delegating to base, and records a 401 or 403 answer.
type headerRoundTripper struct {
	headers map[string]string
	rec     *authRecorder
	base    http.RoundTripper
}

func (h *headerRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if len(h.headers) > 0 {
		// Clone so the shared request template is never mutated.
		req = req.Clone(req.Context())
		for k, v := range h.headers {
			req.Header.Set(k, v)
		}
	}
	resp, err := h.base.RoundTrip(req)
	if err == nil && h.rec != nil {
		h.rec.observe(resp)
	}
	return resp, err
}

// authRecorder remembers the most recent HTTP 401 or 403 a server answered with
// on one connection. The SDK reports a refused request as a generic error, and
// the status code is what tells "your credentials were refused" from a crash.
// It also notes a 401 whose challenge points at OAuth metadata — the MCP
// authorization spec's sign of a server the user can sign in to.
type authRecorder struct {
	status       atomic.Int32
	offersSignIn atomic.Bool
}

func (r *authRecorder) observe(resp *http.Response) {
	code := resp.StatusCode
	if code != http.StatusUnauthorized && code != http.StatusForbidden {
		return
	}
	r.status.Store(int32(code))
	if code == http.StatusUnauthorized {
		for _, v := range resp.Header.Values("WWW-Authenticate") {
			if strings.Contains(strings.ToLower(v), "resource_metadata") {
				r.offersSignIn.Store(true)
			}
		}
	}
}

// classify wraps err as an *authError when the server refused this
// connection's credentials, so handleCrashed stops instead of retrying.
func (r *authRecorder) classify(err error) error {
	if r == nil || err == nil {
		return err
	}
	if code := int(r.status.Load()); code != 0 {
		return &authError{status: code, offersSignIn: r.offersSignIn.Load(), err: err}
	}
	return err
}

// authError is a connect or session failure caused by the server refusing
// Juggler's credentials.
type authError struct {
	status       int
	offersSignIn bool
	err          error
}

func (e *authError) Error() string {
	for _, known := range []error{errSignInRequired, errSignInCancelled, errSignInTimedOut} {
		if errors.Is(e.err, known) {
			return known.Error()
		}
	}
	if e.offersSignIn {
		return errSignInRequired.Error()
	}
	return fmt.Sprintf("HTTP %d %s: the server refused the credentials sent (%v)", e.status, http.StatusText(e.status), e.err)
}

func (e *authError) Unwrap() error { return e.err }

// relist re-fetches the tool list after a tools/list_changed notification.
func (m *Manager) relist(name string, gen int, session *mcp.ClientSession) {
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	tools, err := listTools(ctx, name, session)
	if err != nil {
		jlog.Error("[mcp] relist %s failed: %v", name, err)
		return
	}
	m.reqCh <- mcpReq{kind: evSetTools, server: name, generation: gen, tools: tools}
}

// handleConnected records a successful connection and wakes parked callers.
func (m *Manager) handleConnected(servers map[string]*serverState, req mcpReq) {
	s := servers[req.server]
	if s == nil || s.generation != req.generation {
		// Superseded; drop this session.
		if req.session != nil {
			m.closeSession(req.session)
		}
		return
	}
	s.session = req.session
	s.rawTools = req.tools
	s.tools = applyServerConfig(s.cfg, req.tools)
	s.srvName = req.srvName
	s.srvVer = req.srvVer
	s.status = statusRunning
	s.lastErr = ""
	s.attempts = 0
	s.signIn = nil
	s.signedIn = loadOAuth(s.oauthKey) != nil
	// The tool count is what a "why can't the model see it?" search needs first,
	// and the difference from the raw count is the per-server filter doing its
	// job. Without this line the whole subsystem leaves no trace in the log.
	if hidden := len(req.tools) - len(s.tools); hidden > 0 {
		jlog.Info("[mcp] server %q ready: %d tool(s), %d hidden by this server's filter", s.name, len(s.tools), hidden)
	} else {
		jlog.Info("[mcp] server %q ready: %d tool(s)", s.name, len(s.tools))
	}
	m.drainWaiters(s, s.readyEnsure())
	m.notifyChange()
}

// handleCrashed handles a failed connect or a session that ended, applying
// bounded restart backoff.
func (m *Manager) handleCrashed(servers map[string]*serverState, req mcpReq) {
	s := servers[req.server]
	if s == nil || s.generation != req.generation {
		return
	}
	s.session = nil
	s.tools = nil
	s.rawTools = nil
	s.signIn = nil
	errMsg := "server exited"
	if req.err != nil {
		errMsg = req.err.Error()
	}
	if tail := strings.TrimSpace(string(s.stderr.bytes())); tail != "" {
		errMsg = errMsg + "\n" + lastLines(tail, 5)
	}

	// Refused credentials stay refused however often they are sent, so the
	// server waits for the user to change them.
	var ae *authError
	if errors.As(req.err, &ae) {
		s.offersSignIn = ae.offersSignIn || s.offersSignIn
		s.status = statusUnauthorized
		s.lastErr = errMsg
		jlog.Error("[mcp] server %q refused its credentials: %s", s.name, errMsg)
		m.drainWaiters(s, ensureResult{err: fmt.Errorf("mcp server %q: %s", s.name, errMsg)})
		m.notifyChange()
		return
	}

	if s.attempts < maxRestartAttempts && s.cfg.IsEnabled() {
		s.attempts++
		s.status = statusStarting
		s.lastErr = errMsg
		name := s.name
		jlog.Info("[mcp] server %q crashed (attempt %d/%d): %s", name, s.attempts, maxRestartAttempts, errMsg)
		m.cancelTimer(s.restartTimer)
		s.restartTimer = m.after(m.restartBackoff, mcpReq{kind: evRestart, server: name})
		m.notifyChange()
		return
	}

	s.status = statusFailed
	s.lastErr = errMsg
	jlog.Error("[mcp] server %q failed: %s", s.name, errMsg)
	m.drainWaiters(s, ensureResult{err: fmt.Errorf("mcp server %q failed: %s", s.name, errMsg)})
	m.notifyChange()
}

// handleEnsure returns a ready session for callTool, starting the server if
// needed and parking the caller until a terminal outcome.
func (m *Manager) handleEnsure(servers map[string]*serverState, req mcpReq) {
	s := servers[req.server]
	if s == nil {
		req.resp <- mcpResp{ensure: ensureResult{err: fmt.Errorf("unknown mcp server %q", req.server)}}
		return
	}
	if !s.cfg.IsEnabled() {
		req.resp <- mcpResp{ensure: ensureResult{err: fmt.Errorf("mcp server %q is disabled", req.server)}}
		return
	}
	switch s.status {
	case statusRunning:
		req.resp <- mcpResp{ensure: s.readyEnsure()}
	case statusFailed, statusUnauthorized:
		// Give an explicit call a fresh attempt.
		s.attempts = 0
		s.waiters = append(s.waiters, forward(req.resp))
		m.startServer(s)
	case statusStopped, statusUntrusted:
		s.waiters = append(s.waiters, forward(req.resp))
		m.startServer(s)
	default: // starting
		s.waiters = append(s.waiters, forward(req.resp))
	}
}

// handleControl implements mcpServerControl actions.
func (m *Manager) handleControl(servers map[string]*serverState, name, action, project string) error {
	s := servers[name]
	if s == nil && action != "reload" {
		return fmt.Errorf("unknown mcp server %q", name)
	}
	switch action {
	case "start":
		if s.status == statusRunning {
			return nil
		}
		s.attempts = 0
		m.startServer(s)
	case "stop":
		m.stopServer(s)
	case "restart":
		m.stopServer(s)
		s.attempts = 0
		m.startServer(s)
	case "reload":
		m.reconcile(servers, project)
	default:
		return fmt.Errorf("unknown action %q", action)
	}
	return nil
}

// drainWaiters delivers a result to every parked caller and clears the list.
func (m *Manager) drainWaiters(s *serverState, res ensureResult) {
	for _, w := range s.waiters {
		w <- res
	}
	s.waiters = nil
}

// forward adapts a mcpResp response channel into an ensureResult channel so
// parked waiters can be woken uniformly.
func forward(resp chan mcpResp) chan ensureResult {
	ch := make(chan ensureResult, 1)
	go func() { resp <- mcpResp{ensure: <-ch} }()
	return ch
}

// readyEnsure builds the success result for a callTool caller, capturing the
// server's current fixed-argument and tool-visibility policy alongside the live
// session. Called only on the manager goroutine, so s.cfg is read race-free.
func (s *serverState) readyEnsure() ensureResult {
	return ensureResult{
		session:     s.session,
		defaultArgs: s.cfg.DefaultArguments,
		allows:      s.cfg.Tools.allowsTool,
	}
}

// listTools fetches and flattens the server's tool list.
func listTools(ctx context.Context, server string, session *mcp.ClientSession) ([]ToolInfo, error) {
	res, err := session.ListTools(ctx, nil)
	if err != nil {
		return nil, err
	}
	out := make([]ToolInfo, 0, len(res.Tools))
	for _, t := range res.Tools {
		if t == nil {
			continue
		}
		ti := ToolInfo{
			Server:      server,
			Name:        t.Name,
			Title:       displayTitle(t),
			Description: t.Description,
			InputSchema: t.InputSchema,
		}
		if t.Annotations != nil {
			ti.ReadOnly = t.Annotations.ReadOnlyHint
			if t.Annotations.DestructiveHint != nil {
				ti.Destructive = *t.Annotations.DestructiveHint
			} else {
				ti.Destructive = !t.Annotations.ReadOnlyHint
			}
		} else {
			ti.Destructive = true // unknown → treat as destructive
		}
		ti.SchemaTokens = estimateToolTokens(ti)
		out = append(out, ti)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// displayTitle resolves the human display name: title, annotations.title, name.
func displayTitle(t *mcp.Tool) string {
	if t.Title != "" {
		return t.Title
	}
	if t.Annotations != nil && t.Annotations.Title != "" {
		return t.Annotations.Title
	}
	return t.Name
}

// maxDescriptionChars is how much of a server's tool description the model is
// sent: MAX_DESC_CHARS in web/extensions/juggler-mcp/context-items/
// mcp-tool-context-item.js, which builds the definition. The two must agree
// for a server's estimate to match the context meter's.
const maxDescriptionChars = 1024

// estimateToolTokens approximates the token cost of a tool as the model is sent
// it — chars/4 of the definition buildToolDefinition (mcp-tool-context-item.js)
// makes from it: its LLM-facing name, its description (or the stand-in for a
// missing one) cut to maxDescriptionChars, and its input schema. This is the
// same count the context meter and the transaction view make of the
// definition, so Settings → MCP agrees with them for each server.
func estimateToolTokens(t ToolInfo) int {
	desc := t.Description
	if desc == "" {
		title := t.Title
		if title == "" {
			title = t.Name
		}
		desc = fmt.Sprintf("%s (via MCP server %q)", title, t.Server)
	}
	if r := []rune(desc); len(r) > maxDescriptionChars {
		desc = string(r[:maxDescriptionChars]) + "…"
	}
	schema := t.InputSchema
	if schema == nil {
		schema = map[string]any{"type": "object", "properties": map[string]any{}}
	}
	category := "write"
	if t.ReadOnly {
		category = "read"
	}
	data, err := json.Marshal(struct {
		Name        string `json:"name"`
		Category    string `json:"category"`
		Description string `json:"description"`
		InputSchema any    `json:"input_schema"`
	}{"mcp__" + t.Server + "__" + t.Name, category, desc, schema})
	if err != nil {
		return 0
	}
	return (len(data) + 3) / 4
}

// listStatuses builds the mcpListServers response.
func listStatuses(servers map[string]*serverState) []ServerStatus {
	out := make([]ServerStatus, 0, len(servers))
	for _, s := range servers {
		tokens := 0
		for _, t := range s.tools {
			tokens += t.SchemaTokens
		}
		out = append(out, ServerStatus{
			Name:         s.name,
			Status:       s.status,
			Error:        s.lastErr,
			Transport:    s.cfg.transportKind(),
			Enabled:      s.cfg.IsEnabled(),
			ToolCount:    len(s.tools),
			SchemaTokens: tokens,
			ServerName:   s.srvName,
			ServerVer:    s.srvVer,
			SignedIn:     s.signedIn,
			SigningIn:    s.signIn != nil,
			CanSignIn:    s.signedIn || s.offersSignIn,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// flattenTools returns every running server's tools as one snapshot.
func flattenTools(servers map[string]*serverState) []ToolInfo {
	var out []ToolInfo
	for _, name := range sortedServerNames(servers) {
		out = append(out, servers[name].toolInfos()...)
	}
	return out
}

// toolInfos returns a copy of the server's discovered tools stamped with its
// current AutoApprove. The flag is read from the config at answer time rather
// than stored with the tools, which are only refreshed when the server lists
// them: a setting withdrawn from a running server must stop approving at once.
func (s *serverState) toolInfos() []ToolInfo {
	out := make([]ToolInfo, len(s.tools))
	for i, t := range s.tools {
		t.AutoApprove = s.cfg.AutoApprove
		out[i] = t
	}
	return out
}

func sortedServerNames(servers map[string]*serverState) []string {
	names := make([]string, 0, len(servers))
	for name := range servers {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// waitErr normalizes a session.Wait() error into a non-nil error for reporting.
func waitErr(err error) error {
	if err != nil {
		return err
	}
	return fmt.Errorf("server process exited")
}

// lastLines returns the last n lines of s.
func lastLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// logWriter forwards a server's stderr into the manager as append-log events.
type logWriter struct {
	ch     chan mcpReq
	server string
}

func (w *logWriter) Write(p []byte) (int, error) {
	// Copy: the caller may reuse p after Write returns.
	w.ch <- mcpReq{kind: evAppendLog, server: w.server, logData: string(p)}
	return len(p), nil
}
