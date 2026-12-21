//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/ingress"
	"juggler/internal/jlog"
)

// Tailscale, as the machine server sees it.
//
// `tailscale serve` publishes this server at https://<machine>.<tailnet>.ts.net,
// forwarding to it from loopback, and names who sent each request in
// Tailscale-User-Login, removing any copy the caller sent. So a request from
// loopback naming this machine's own tailnet name, not through Funnel, signed
// in as the login this machine itself is signed in as, is the owner, with no
// pairing (tailscaleChecker). Anyone else through serve — a tagged device,
// someone the machine is shared with, a Funnel caller — pairs, as does anyone
// on the tailnet address, who is an ordinary LAN caller.
//
// What this machine is signed in as is read from the CLI (`tailscale status
// --json`) at start and every tailscalePollEvery; while it does not answer, or
// Tailscale is not running, no one is let in on serve's header, and the
// tailnet name is not allowed (hostAllowed).

// tailscaleCLI runs the Tailscale CLI with args, writing what it prints to
// stdout and stderr. It fails with errNoTailscale when there is none to run.
// A seam: tests give a fake.
type tailscaleCLI func(ctx context.Context, stdout, stderr io.Writer, args ...string) error

// errNoTailscale is the CLI not being installed where it is looked for
// (findTailscaleCLI).
var errNoTailscale = errors.New("no Tailscale CLI on this machine")

const (
	// tailscalePollEvery is how often this machine's Tailscale is read again,
	// so a sign-in, a sign-out, or Tailscale starting or stopping is seen.
	tailscalePollEvery = 60 * time.Second
	// tailscaleCallTimeout bounds one read of the CLI, so a daemon that never
	// answers counts as one that is not there.
	tailscaleCallTimeout = 10 * time.Second
	// tailscaleServeWait is how long POST /api/server/tailscale/serve waits for
	// `tailscale serve` before answering with what it has printed so far: on a
	// tailnet where serve is not yet enabled, it prints a link to enable it
	// and waits for someone to follow it.
	tailscaleServeWait = 10 * time.Second
)

// tailscaleSelf is this machine as a running Tailscale names it.
type tailscaleSelf struct {
	// login is the Tailscale login the machine is signed in as, "" when the
	// machine is tagged, and so signed in as no one.
	login string
	// name is its MagicDNS name, in lower case, with no trailing dot.
	name string
}

// tailscale is this machine's Tailscale, as last read, and the switch that
// lets its owner in.
type tailscale struct {
	// run is the CLI; nil never asks it (a --test server).
	run tailscaleCLI
	// self is this machine as Tailscale names it, nil while the CLI does not
	// answer or Tailscale is not running.
	self atomic.Pointer[tailscaleSelf]
	// serving is the https address serve publishes this server at, "" for
	// none.
	serving atomic.Pointer[string]
	// installed is whether the CLI was found at the last read.
	installed atomic.Bool
	// owner is connectivity.tailscaleOwner: whether the owner's own login is
	// let in without pairing.
	owner atomic.Bool
	// serveRun is the last `tailscale serve` this server ran, while it runs
	// and once it has ended; nil before any.
	serveRun atomic.Pointer[serveRun]
	// serveWait is how long running serve waits for it to end before
	// answering (tailscaleServeWait).
	serveWait time.Duration
}

// serveRun is one `tailscale serve --bg` this server ran.
type serveRun struct {
	// out is what it has printed.
	out *lockedBuffer
	// done is closed once it has ended and Tailscale has been read again.
	done chan struct{}
	// failed is what it said when it failed, "" for none; set before done
	// closes.
	failed string
}

// newTailscale is the Tailscale of a server asking run, with the owner let in
// when owner is set.
func newTailscale(run tailscaleCLI, owner bool) *tailscale {
	ts := &tailscale{run: run, serveWait: tailscaleServeWait}
	ts.owner.Store(owner)
	return ts
}

// current is this machine as Tailscale last named it, nil for none.
func (ts *tailscale) current() *tailscaleSelf {
	if ts == nil {
		return nil
	}
	return ts.self.Load()
}

// names is whether host, with or without a port, is this machine's own
// tailnet name.
func (ts *tailscale) names(host string) bool {
	self := ts.current()
	return self != nil && self.name != "" && hostName(host) == self.name
}

// hostName is a Host header's name: in lower case, without its port.
func hostName(host string) string {
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return strings.ToLower(host)
}

// tailscaleCredential is the credential the owner's login is let in under.
func tailscaleCredential(login string) string { return "tailscale:" + login }

// hostAllowed is whether a Host other than one that names this machine
// anyway may reach this server: one of the user's allowed hosts, or this
// machine's own tailnet name while Tailscale runs. A caller on loopback
// naming either is a reverse proxy's (callerKind).
func (s *Server) hostAllowed(host string) bool {
	return s.allowedHosts.Has(host) || s.tailscale.names(host)
}

// launchTailscale is the Tailscale a server started with opts asks: none
// under --test, else the CLI, with the owner let in as the saved
// connectivity.tailscaleOwner says.
func launchTailscale(testChildren bool) *tailscale {
	if testChildren {
		return newTailscale(nil, true)
	}
	gs, err := core.LoadGlobalSettings()
	if err != nil {
		jlog.Error("serve: settings load failed, letting the Tailscale owner in: %v", err)
	}
	return newTailscale(runTailscaleCLI, gs.Connectivity.TailscaleOwnerOn())
}

// watchTailscale reads this machine's Tailscale now and every
// tailscalePollEvery until the server ends.
func (s *Server) watchTailscale() {
	if s.tailscale == nil || s.tailscale.run == nil {
		return
	}
	life := s.lifetime()
	tick := time.NewTicker(tailscalePollEvery)
	defer tick.Stop()
	for {
		s.refreshTailscale(life)
		select {
		case <-life.Done():
			return
		case <-tick.C:
		}
	}
}

// refreshTailscale reads this machine's Tailscale again: who it is signed in
// as, its name, and where serve publishes this server. A login that changes
// or goes away has its requests ended (revoke).
func (s *Server) refreshTailscale(ctx context.Context) {
	ts := s.tailscale
	if ts == nil || ts.run == nil {
		return
	}
	self, err := readTailscaleStatus(ctx, ts.run)
	ts.installed.Store(!errors.Is(err, errNoTailscale))
	serving := ""
	if self != nil {
		serving = readTailscaleServe(ctx, ts.run, self.name, s.listenPort())
	}
	ts.serving.Store(&serving)
	old := ts.self.Swap(self)
	switch {
	case self != nil && (old == nil || old.name != self.name):
		jlog.Info("🔀 Also serving under %s (this machine's Tailscale name; its callers count as remote)", self.name)
	case self == nil && old != nil:
		jlog.Info("[machineserver] Tailscale is no longer answering, so %s is no longer served: %v", old.name, err)
	}
	if old != nil && old.login != "" && (self == nil || self.login != old.login) {
		s.revoke(tailscaleCredential(old.login))
	}
}

// readTailscaleStatus is this machine as `tailscale status --json` names it,
// or nil, with why, while the CLI does not answer or Tailscale is not
// running.
func readTailscaleStatus(ctx context.Context, run tailscaleCLI) (*tailscaleSelf, error) {
	out, err := callTailscale(ctx, run, "status", "--json")
	if err != nil {
		return nil, err
	}
	var st struct {
		BackendState string
		Self         *struct {
			UserID  int64
			DNSName string
			Tags    []string
		}
		User map[string]struct{ LoginName string }
	}
	if err := json.Unmarshal(out, &st); err != nil {
		return nil, fmt.Errorf("reading tailscale status: %w", err)
	}
	if st.BackendState != "Running" || st.Self == nil || st.Self.DNSName == "" {
		return nil, fmt.Errorf("tailscale is %s", cmp.Or(st.BackendState, "not running"))
	}
	self := &tailscaleSelf{name: strings.ToLower(strings.TrimSuffix(st.Self.DNSName, "."))}
	if len(st.Self.Tags) == 0 {
		self.login = st.User[strconv.FormatInt(st.Self.UserID, 10)].LoginName
	}
	return self, nil
}

// readTailscaleServe is the https address `tailscale serve` publishes this
// server at under name, from `tailscale serve status --json`: the first
// handler forwarding to this machine on port. "" for none.
func readTailscaleServe(ctx context.Context, run tailscaleCLI, name, port string) string {
	out, err := callTailscale(ctx, run, "serve", "status", "--json")
	if err != nil || port == "" {
		return ""
	}
	var cfg struct {
		Web map[string]struct {
			Handlers map[string]struct{ Proxy string }
		}
	}
	if json.Unmarshal(out, &cfg) != nil {
		return ""
	}
	for hostPort, web := range cfg.Web {
		host, servePort, err := net.SplitHostPort(hostPort)
		if err != nil || !strings.EqualFold(strings.TrimSuffix(host, "."), name) {
			continue
		}
		for _, h := range web.Handlers {
			if proxiesTo(h.Proxy, port) {
				if servePort == "443" {
					return "https://" + name + "/"
				}
				return "https://" + net.JoinHostPort(name, servePort) + "/"
			}
		}
	}
	return ""
}

// proxiesTo is whether a serve handler's Proxy target is this machine on
// port.
func proxiesTo(proxy, port string) bool {
	if !strings.Contains(proxy, "://") {
		proxy = "http://" + proxy
	}
	u, err := url.Parse(proxy)
	if err != nil || u.Port() != port {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	return u.Hostname() == "localhost" || (ip != nil && ip.IsLoopback())
}

// callTailscale runs the CLI with args for what it prints, bounded by
// tailscaleCallTimeout; a failure carries what it said.
func callTailscale(ctx context.Context, run tailscaleCLI, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, tailscaleCallTimeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	if err := run(ctx, &stdout, &stderr, args...); err != nil {
		if said := strings.TrimSpace(stderr.String()); said != "" {
			return nil, fmt.Errorf("%w: %s", err, said)
		}
		return nil, err
	}
	return stdout.Bytes(), nil
}

// runTailscaleCLI is the Tailscale CLI this machine has (findTailscaleCLI).
func runTailscaleCLI(ctx context.Context, stdout, stderr io.Writer, args ...string) error {
	path, env, ok := findTailscaleCLI()
	if !ok {
		return errNoTailscale
	}
	cmd := exec.CommandContext(ctx, path, args...) //nolint:gosec // the Tailscale CLI, found in its known places, with fixed arguments
	cmd.Env = append(os.Environ(), env...)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	return cmd.Run()
}

// findTailscaleCLI is where this machine's Tailscale CLI is, and what it must
// be run with: `tailscale` on PATH, else on macOS the app's own binary, which
// TAILSCALE_BE_CLI makes the CLI, else on Windows tailscale.exe under Program
// Files.
func findTailscaleCLI() (path string, env []string, ok bool) {
	if p, err := exec.LookPath("tailscale"); err == nil {
		return p, nil, true
	}
	var candidates []string
	switch runtime.GOOS {
	case "darwin":
		const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
		if fileExists(app) {
			return app, []string{"TAILSCALE_BE_CLI=1"}, true
		}
	case "windows":
		for _, dir := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)")} {
			if dir != "" {
				candidates = append(candidates, filepath.Join(dir, "Tailscale", "tailscale.exe"))
			}
		}
	}
	for _, p := range candidates {
		if fileExists(p) {
			return p, nil, true
		}
	}
	return "", nil, false
}

// fileExists is whether path is a file.
func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

// tailscaleChecker lets in a request through `tailscale serve` signed in as
// this machine's own Tailscale login (tailscaleOwnerLogin), as the owner,
// under the credential tailscale:<login>.
type tailscaleChecker struct{ s *Server }

func (c tailscaleChecker) Check(r *http.Request) (remoteauth.Caller, bool, error) {
	s := c.s
	login := s.tailscaleOwnerLogin(r)
	if login == "" || s.devices == nil {
		return remoteauth.Caller{}, false, nil
	}
	owner, err := s.devices.ownerID()
	if err != nil {
		return remoteauth.Caller{}, false, err
	}
	return remoteauth.Caller{
		Principal:  remoteauth.Principal{ID: owner, Kind: remoteauth.Owner},
		Credential: remoteauth.Credential{ID: tailscaleCredential(login), Kind: remoteauth.Tailscale, Name: login},
	}, true, nil
}

// tailscaleOwnerLogin is the owner's Tailscale login when r comes through
// serve signed in as it, else "". It must:
//
//   - be let in by the switch (connectivity.tailscaleOwner);
//   - arrive on loopback, from no tunnel, naming this machine's own tailnet
//     name (a proxy caller: callerKind) — the one way serve reaches us, and a
//     forger on loopback already holds the machine's token;
//   - not come through Funnel, whose callers serve names no login for;
//   - be signed in as the login this machine is, which a tagged machine has
//     none of.
func (s *Server) tailscaleOwnerLogin(r *http.Request) string {
	ts := s.tailscale
	self := ts.current()
	if self == nil || self.login == "" || !ts.owner.Load() {
		return ""
	}
	if hostName(r.Host) != self.name || s.callerKind(r) != ingress.KindProxy {
		return ""
	}
	if r.Header.Get("Tailscale-Funnel-Request") != "" || r.Header.Get("Tailscale-User-Login") != self.login {
		return ""
	}
	return self.login
}

// listenPort is the port this server listens on, "" before it does.
func (s *Server) listenPort() string {
	_, port, err := net.SplitHostPort(s.addr)
	if err != nil {
		return ""
	}
	return port
}

// tailscaleView is this machine's Tailscale as GET /api/server/tailscale
// shows it.
type tailscaleView struct {
	// Installed is whether the CLI was found.
	Installed bool `json:"installed"`
	// Running is whether Tailscale answers and is running.
	Running bool `json:"running"`
	// Login is the login this machine is signed in as, absent when tagged.
	Login string `json:"login,omitempty"`
	// Name is the machine's tailnet name.
	Name string `json:"name,omitempty"`
	// Serving is the https address serve publishes this server at, if any,
	// and ServingQR its QR drawing.
	Serving   string `json:"serving,omitempty"`
	ServingQR string `json:"servingQR,omitempty"`
	// Port is the port this server listens on, which serve forwards to.
	Port int `json:"port"`
	// Command is the command that publishes this server with serve.
	Command string `json:"command"`
	// Owner is the switch: the owner's own login let in without pairing.
	Owner bool `json:"owner"`
	// ServePending is the serve this server ran still running, having
	// printed ServeOutput: on a tailnet where serve is not yet enabled, a
	// link to enable it, which serve waits for someone to follow.
	ServePending bool   `json:"servePending,omitempty"`
	ServeOutput  string `json:"serveOutput,omitempty"`
	// ServeError is what the serve this server last ran said when it failed,
	// while serve does not publish this server.
	ServeError string `json:"serveError,omitempty"`
}

// tailscaleState is this machine's Tailscale as it stands.
func (s *Server) tailscaleState() tailscaleView {
	port, _ := strconv.Atoi(s.listenPort())
	if port == 0 {
		port = DefaultPort
	}
	v := tailscaleView{Port: port, Command: fmt.Sprintf("tailscale serve --bg %d", port), Owner: true}
	ts := s.tailscale
	if ts == nil {
		return v
	}
	v.Owner = ts.owner.Load()
	v.Installed = ts.installed.Load()
	if self := ts.current(); self != nil {
		v.Installed, v.Running, v.Login, v.Name = true, true, self.login, self.name
	}
	if serving := ts.serving.Load(); serving != nil && *serving != "" {
		v.Serving = *serving
		v.ServingQR = newPageLink(*serving).QR
	}
	if run := ts.serveRun.Load(); run != nil && v.Serving == "" {
		select {
		case <-run.done:
			v.ServeError = run.failed
		default:
			v.ServePending, v.ServeOutput = true, strings.TrimSpace(run.out.String())
		}
	}
	return v
}

// startServe runs `tailscale serve --bg <port>`, unless the serve it ran
// last is still running, and is the run either way. Once serve ends,
// Tailscale is read again, so where it publishes this server is seen.
func (s *Server) startServe(port string) *serveRun {
	ts := s.tailscale
	for {
		last := ts.serveRun.Load()
		if last != nil {
			select {
			case <-last.done:
			default:
				return last
			}
		}
		run := &serveRun{out: &lockedBuffer{lock: make(chan struct{}, 1)}, done: make(chan struct{})}
		if !ts.serveRun.CompareAndSwap(last, run) {
			continue
		}
		go func() {
			defer close(run.done)
			if err := ts.run(s.lifetime(), run.out, run.out, "serve", "--bg", port); err != nil {
				run.failed = strings.TrimSpace(run.out.String())
				if errors.Is(err, errNoTailscale) || run.failed == "" {
					run.failed = err.Error()
				}
				jlog.Info("[machineserver] tailscale serve --bg %s failed: %s", port, run.failed)
			}
			s.refreshTailscale(s.lifetime())
		}()
		return run
	}
}

// handleGetTailscale serves this machine's Tailscale. GET
// /api/server/tailscale; this machine only (localOnly).
func (s *Server) handleGetTailscale(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.tailscaleState())
}

// handleSetTailscale saves whether the owner's own Tailscale login is let in
// without pairing, and answers with the result. Switched off, the requests
// held under that login end. PUT /api/server/tailscale {"owner": bool}; this
// machine only (localOnly).
func (s *Server) handleSetTailscale(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Owner *bool `json:"owner"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&req); err != nil || req.Owner == nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("say whether your own Tailscale devices need no pairing: owner, true or false"))
		return
	}
	on := *req.Owner
	if _, err := core.UpdateGlobalSettings(func(gs *core.GlobalSettings) bool {
		gs.Connectivity.TailscaleOwner = &on
		return true
	}); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if ts := s.tailscale; ts != nil {
		ts.owner.Store(on)
		if self := ts.current(); !on && self != nil && self.login != "" {
			s.revoke(tailscaleCredential(self.login))
		}
	}
	writeJSON(w, http.StatusOK, s.tailscaleState())
}

// handleRunTailscaleServe runs `tailscale serve --bg <port>` on this machine,
// publishing this server on its tailnet name, unless the serve it ran last is
// still running, and answers with Tailscale as it then stands, how serve
// ended included (ServeError). A serve not ended within serveWait — one
// waiting for the user to follow the link it printed — is answered as
// running, 202, and carries on; every read of Tailscale shows it running,
// with what it has printed, until it ends (tailscaleState). POST
// /api/server/tailscale/serve; this machine only (localOnly).
func (s *Server) handleRunTailscaleServe(w http.ResponseWriter, r *http.Request) {
	ts := s.tailscale
	port := s.listenPort()
	if ts == nil || ts.run == nil || port == "" {
		writeMessageError(w, http.StatusConflict, msg.New("Tailscale cannot be reached from this server."))
		return
	}
	run := s.startServe(port)
	wait := time.NewTimer(ts.serveWait)
	defer wait.Stop()
	select {
	case <-run.done:
		writeJSON(w, http.StatusOK, s.tailscaleState())
	case <-wait.C:
		writeJSON(w, http.StatusAccepted, s.tailscaleState())
	case <-r.Context().Done():
	}
}

// lockedBuffer is a buffer one goroutine writes while another reads it.
type lockedBuffer struct {
	lock chan struct{}
	buf  bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.lock <- struct{}{}
	defer func() { <-b.lock }()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.lock <- struct{}{}
	defer func() { <-b.lock }()
	return b.buf.String()
}
