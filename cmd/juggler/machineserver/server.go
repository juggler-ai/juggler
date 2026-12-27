//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package machineserver implements `juggler serve`: the persistent, per-machine
// supervisor + broker. It owns a registry of per-project session children
// (today's server, spawned with --session-child), a single client-facing
// endpoint that reverse-proxies each project's link, /p/<key>/…, to the
// project's child, and a control API to list/spawn/stop sessions. It is a
// plain HTTP process: no engine, no webview, no providers.
package machineserver

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/remoteauth"
	"juggler/cmd/juggler/tunnel"
	"juggler/cmd/juggler/webui"
	"juggler/internal/attention"
	"juggler/internal/hostcheck"
	"juggler/internal/ingress"
	"juggler/internal/jlog"
	"juggler/internal/lanfind"
	"juggler/internal/userpaths"
)

// Server is the machine server: registry, control API, and session proxy.
type Server struct {
	reg      *registry
	lock     *MachineLock
	childBin string
	// childBuild is the Go build ID of childBin as the server started, which
	// every child it spawns is told (ingress.SupervisorBuildEnv) and must be;
	// "" when it could not be read, and then no child checks.
	childBuild  string
	addr        string
	startedAt   time.Time
	httpSrv     *http.Server
	shutdownReq chan struct{} // control-API shutdown signal (buffered, len 1)
	// ending is whether the shutdown decided on is a relaunch or a stop
	// (relaunch.go): decided before the lifetime ends, and read once it has.
	ending ending
	// installed is the build installed at the server's path while it is
	// another than the one running, or "" (watchInstalledBuild); nil until
	// first looked.
	installed atomic.Pointer[string]
	// autoRelaunchLooked, when set, is called each time autoRelaunch has looked
	// at what is installed and what runs, before it waits for a change. Tests
	// step it with this.
	autoRelaunchLooked func()
	// autoRelaunching is that the relaunch decided on is the server's own
	// (autoRelaunch), not one a client asked for, for what a foreground
	// server says as it goes.
	autoRelaunching atomic.Bool
	// notice is where a server run in a terminal's foreground tells its user
	// what it does by itself (Foreground.Out); nil for any other.
	notice io.Writer
	// token is the control API's credential, minted per process and published
	// only in server.json (see tokenGuard). Empty refuses every caller.
	token string
	// implicit is serve --implicit: a client started this server on demand.
	implicit bool
	// lan is LAN access: off unless serve --lan or this machine turns it on
	// (lan.go), and while off every caller off loopback is refused (lanGate).
	lan atomic.Bool
	// advertise announces this server on the network while LAN access is on
	// (lanfind.Advertise; see advertiseLAN); nil announces nothing. advert is
	// the announcement while LAN access is on, and what is known of it
	// (lan.go).
	advertise func(spec lanfind.Spec) (lanAdvert, error)
	advert    atomic.Pointer[advertState]
	// lookupName asks the network who answers for the server's .local name
	// (lookupLANName); nil never checks the name, so never shows it, and
	// never watches the addresses (lan_name.go). lanNamePath is where the
	// name claimed is kept ("" for memory only), and lanClaim that claim,
	// read on first use; lanClaimLock is held, by a send, around every read
	// and change of it (made on first use).
	lookupName       func(host string) ([]netip.Addr, error)
	lanNamePath      string
	lanClaimLockOnce sync.Once
	lanClaimLock     chan struct{}
	lanClaim         *lanNameClaim
	// assets is the web tree the sessions page and its assets are served from
	// (ServeOptions.Assets); nil serves no page.
	assets fs.FS
	// recents is the machine's recent-projects list: every project a session
	// is opened for goes to its front, and the sessions page offers it back.
	recents *core.RecentsStore
	// uiLocale returns the UI language the sessions page is written in ("" for
	// the source language; nil is the same). serve reads it from settings.
	uiLocale func() string
	// themeMode returns the theme mode the user chose for this machine
	// ("system", "light", "dark", or "" for none; nil is the same), which the
	// sessions page paints. serve reads it from settings.
	themeMode func() string
	// restart governs respawning crashed children (zero: the defaults).
	restart restartPolicy
	// life is the server's root context (see lifetime), and endLife its cancel.
	lifeOnce sync.Once
	life     context.Context
	endLife  context.CancelFunc
	// opening is the context every session derives from (see sessionLife),
	// and endOpening its cancel.
	openingOnce sync.Once
	opening     context.Context
	endOpening  context.CancelFunc
	// work counts the claims on sessions (registry.open) not yet released:
	// every spawn in flight and every supervisor. Shutdown waits for it.
	work sync.WaitGroup
	// leaving counts the recents writes for sessions that have left the
	// registry (rememberLeaving). Shutdown waits for it.
	leaving sync.WaitGroup
	// testChildren (serve --test) spawns every child as a test server whose
	// test window loads its session through this server's proxy. Test
	// binaries only: a production-tagged child panics on --test.
	testChildren bool
	// childDev and childAssetsFromDisk (serve --dev, --assets-from-disk) are
	// the developer flags this server passes to every child it spawns.
	childDev            bool
	childAssetsFromDisk bool
	// allowedHosts are the extra Host names a reverse proxy on this machine
	// serves this server under (serve --allow-host and the saved setting).
	// See hostGuard and callerKind.
	allowedHosts hostcheck.AllowList
	// fixedBase is the path a reverse proxy on this machine mounts this server
	// under when it cannot say so itself (serve --base-path); "" for none.
	// See requestBase.
	fixedBase string
	// starter holds startup until this pid attaches or dies; zero holds nothing.
	starter     int
	starterGone atomic.Bool
	// appStarted is a relaunched server that replaced one the desktop app
	// started (handoff.AppStarted); it has no starter of its own.
	appStarted bool
	// holders hold startup, as the starter does, for the clients of the server
	// this one replaced (holdFor): each pid still awaited, and how many.
	holders sync.Map // int → struct{}
	holding atomic.Int32
	// attached counts the clients holding the server up (see attach).
	attached atomic.Int64
	// closing is raised while a conditional shutdown decides (endIf);
	// an attach that sees it refuses.
	closing atomic.Bool
	// attachments are the held POST /api/server/attach requests, by id
	// (*attachment; see checkAttachments).
	attachments sync.Map
	// relocations are the projects asked to move, by the folder they moved
	// from (*relocation; see relocate.go).
	relocations sync.Map
	// build is what this server reports as its build (BuildOf its own
	// binary); "" reports its version alone.
	build string
	// peer answers a tunnel's WebRTC offers (ServeOptions.Peer); nil answers none.
	peer Peer
	// extraRoutes registers a distribution's routes on the control API
	// (ServeOptions.ExtraRoutes); nil registers none.
	extraRoutes ExtraRoutes
	// checkers recognise a remote caller's credential, in the order asked
	// (see authGate); nil asks callerCheckers'.
	checkers []remoteauth.Checker
	// now is the server's clock (clock); nil is the wall clock.
	now func() time.Time
	// devices are the paired devices (devices.go); nil pairs none.
	devices *deviceStore
	// identity is the fingerprint of this machine's peer identity, made first
	// with mint, else "" while there is none (peer.IdentityFingerprint); nil
	// is a server with none, which cannot pair. knownMachineID is the machine
	// id made of it, once known (machineID).
	identity       func(mint bool) (string, error)
	knownMachineID atomic.Pointer[string]
	// prover signs a message with that identity's key, answering its
	// certificate and the signature (peer.SignWithIdentity), to prove the
	// machine id (handleProveMachine); nil is a server that cannot.
	prover func(message []byte) (certDER, sig []byte, err error)
	// pairing is the pairing codes outstanding and the limits on them, made on
	// first use (pairingState).
	pairingOnce sync.Once
	pairing     *pairingState
	// passwordPath is where the pairing password is kept (password.go), ""
	// for memory only; password is its state, made on first use.
	passwordPath string
	passwordOnce sync.Once
	password     *passwordState
	// openDoor is LAN access opened to anyone on this network
	// (open_door.go), made on first use; never saved.
	doorOnce sync.Once
	openDoor *openDoorState
	// held is the grants and open requests remote callers hold under their
	// credentials, made on first use (holdings; grants.go).
	holdingsOnce sync.Once
	held         *holdings
	// tailscale is this machine's Tailscale as its CLI reports it
	// (tailscale.go); nil is a server that never asks, which lets no one in
	// by Tailscale and allows no tailnet name.
	tailscale *tailscale
	// handlerOnce builds rootHandler, the one handler every listener serves
	// (handler).
	handlerOnce sync.Once
	rootHandler http.Handler
	// tunnel is the running tunnel, if any (tunnel.go).
	tunnel atomic.Pointer[runningTunnel]
	// findable is whether the server is findable through the registered LAN
	// announcer while LAN access is on, lanAnnouncer the announcer's run while
	// it runs, and announcing every run until its Run returns
	// (lan_announcer.go). unlisted keeps a test harness's server off the
	// announcer's list, as off the network's (advertise).
	findable     atomic.Bool
	lanAnnouncer atomic.Pointer[lanAnnouncerRun]
	announcing   sync.WaitGroup
	unlisted     bool
	// ingress is the in-process listener a tunnel's data channels dial, and
	// ingressSrv what serves it; both started on first use (ingressServer).
	ingressOnce sync.Once
	ingress     atomic.Pointer[pipeListener]
	ingressSrv  atomic.Pointer[http.Server]
}

// TokenHeader carries the control-API token on a request to /api/server/*.
const TokenHeader = "X-Juggler-Token"

// lifetime is the server's root context. Every session's context derives from
// it, and endLifetime cancels it at shutdown. Made on first use, so a Server
// literal needs none.
func (s *Server) lifetime() context.Context {
	s.lifeOnce.Do(func() { s.life, s.endLife = context.WithCancel(context.Background()) })
	return s.life
}

// endLifetime cancels the root context: every backoff ends, every child still
// in its handshake is killed, and no session opens again.
func (s *Server) endLifetime() {
	s.lifetime()
	s.endLife()
}

// sessionLife is the context every session derives from: the lifetime, or
// less of it. A relaunch ends it first (endSessions), so nothing opens while
// the server hands on what the lifetime still holds open (stopToRelaunch).
func (s *Server) sessionLife() context.Context {
	s.openingOnce.Do(func() { s.opening, s.endOpening = context.WithCancel(s.lifetime()) })
	return s.opening
}

// endSessions ends sessionLife: no session opens again, and every one is
// stopping, as at the end of the lifetime.
func (s *Server) endSessions() {
	s.sessionLife()
	s.endOpening()
}

// childExtraArgs returns the flags a session child gets beyond the fixed
// ones: this server's developer flags, and under --test the test harness, in
// a window pointed at the child's own session here — link, its project's
// link — so a browser test drives it through the proxy (always from on-disk
// assets).
func (s *Server) childExtraArgs(link string) []string {
	var args []string
	if s.childDev {
		args = append(args, "--dev")
	}
	if s.childAssetsFromDisk || s.testChildren {
		args = append(args, "--assets-from-disk")
	}
	if s.testChildren {
		args = append(args, "--test", "--test-window-url", "http://"+s.addr+link)
	}
	return args
}

// childEnv is what the child for session id is told of this server: its
// loopback address and control token (ingress.SupervisorAddrEnv/TokenEnv), by
// which the child serves its viewer's switches for LAN access and tunnels, and
// the session's id (SupervisorSessionEnv), by which it asks for the links that
// open it. It widens nothing: server.json already gives both to any process
// of this user, and the token reads every session's id from the control API.
// A server with no address or token yet tells none of those. The child is also
// told the build it must be (childBuild, ingress.SupervisorBuildEnv).
func (s *Server) childEnv(id string) []string {
	var env []string
	if s.childBuild != "" {
		env = append(env, ingress.SupervisorBuildEnv+"="+s.childBuild)
	}
	if s.addr == "" || s.token == "" {
		return env
	}
	return append(env,
		ingress.SupervisorAddrEnv+"="+s.addr,
		ingress.SupervisorTokenEnv+"="+s.token,
		ingress.SupervisorSessionEnv+"="+id)
}

// handler is the machine server's handler (routes), built on first use and
// shared by every listener — the local one, each tunnel's ingress server and
// the in-process ingress — each wrapping it as it needs. Built once, so
// ExtraRoutes is called once and the state a distribution's routes keep is one
// state whichever way a request arrives.
func (s *Server) handler() http.Handler {
	s.handlerOnce.Do(func() { s.rootHandler = s.routes() })
	return s.rootHandler
}

// routes builds the machine server's handler: the sessions page at / and the
// assets it loads, the control API under /api/server, and each project's link,
// /p/<key>/, where its session is served. Everything is wrapped in the
// tunnel gate, the LAN gate, then the host guard, then the origin guard, then
// the auth gate, so no caller gets in through a tunnel that has closed, none
// off loopback while LAN access is off, neither a DNS-rebinding page nor a
// drive-by page on another origin can drive the control API or ride the proxy,
// and a remote caller is named by its credential (authGate) only once those
// have passed. The control API alone also takes the token (tokenGuard); a
// session's routes are guarded by its child, with the child's own token.
func (s *Server) routes() http.Handler {
	r := mux.NewRouter()
	api := r.PathPrefix("/api/server").Subrouter()
	api.Use(s.tokenGuard)
	api.HandleFunc("/status", s.handleStatus).Methods("GET")
	api.HandleFunc("/sessions", s.handleListSessions).Methods("GET")
	api.HandleFunc("/sessions", s.handleOpenSession).Methods("POST")
	api.HandleFunc("/sessions/{id}", s.handleStopSession).Methods("DELETE")
	api.HandleFunc("/sessions/{id}/relocate", s.localOnly(s.handleRelocateSession)).Methods("POST")
	api.HandleFunc("/relocations", s.handleRelocation).Methods("GET")
	api.HandleFunc("/recents", s.handleRecents).Methods("GET")
	api.HandleFunc("/events", s.handleEvents).Methods("GET")
	api.HandleFunc("/folders", s.handleCreateFolder).Methods("POST")
	api.HandleFunc("/shutdown", s.localOnly(s.handleShutdown)).Methods("POST")
	api.HandleFunc("/relaunch", s.handleRelaunch).Methods("POST")
	api.HandleFunc("/hold", s.localOnly(s.handleHold)).Methods("POST")
	// Reading the ways in is this machine's alone, as switching them is: a
	// LAN viewer who could read the running tunnel's link would carry its
	// grant off the network.
	api.HandleFunc("/lan", s.localOnly(s.handleGetLAN)).Methods("GET")
	api.HandleFunc("/lan", s.localOnly(s.handleSetLAN)).Methods("PUT")
	api.HandleFunc("/lan/open/{address}", s.localOnly(s.handlePutOut)).Methods("DELETE")
	api.HandleFunc("/tunnel", s.localOnly(s.handleGetTunnel)).Methods("GET")
	api.HandleFunc("/tunnel", s.localOnly(s.handleSetTunnel)).Methods("PUT")
	api.HandleFunc("/launch", s.localOnly(s.handleGetLaunch)).Methods("GET")
	api.HandleFunc("/launch", s.localOnly(s.handleSetLaunch)).Methods("PUT")
	// The settings document is this computer's, as what opens at start is
	// (settings.go).
	api.HandleFunc("/settings", s.localOnly(s.handleGetSettings)).Methods("GET")
	api.HandleFunc("/settings", s.localOnly(s.handlePutSettings)).Methods("PUT")
	// Pairing a device is the owner's: this machine, or a device already
	// paired (handleMintPairing). The list of them is this machine's alone.
	api.HandleFunc("/pairing", s.handleMintPairing).Methods("POST")
	// So is answering a device that asks to connect (pair_requests.go).
	api.HandleFunc("/pair-requests", s.handleListRequests).Methods("GET")
	api.HandleFunc("/pair-requests/approve", s.handleApproveRequest).Methods("POST")
	api.HandleFunc("/pair-requests/decline", s.handleDeclineRequest).Methods("POST")
	api.HandleFunc("/tailscale", s.localOnly(s.handleGetTailscale)).Methods("GET")
	api.HandleFunc("/tailscale", s.localOnly(s.handleSetTailscale)).Methods("PUT")
	api.HandleFunc("/tailscale/serve", s.localOnly(s.handleRunTailscaleServe)).Methods("POST")
	api.HandleFunc("/pairing/password", s.localOnly(s.handleGetPassword)).Methods("GET")
	api.HandleFunc("/pairing/password", s.localOnly(s.handleSetPassword)).Methods("PUT")
	api.HandleFunc("/pairing/password", s.localOnly(s.handleClearPassword)).Methods("DELETE")
	api.HandleFunc("/pairing/password/resume", s.localOnly(s.handleResumePassword)).Methods("POST")
	api.HandleFunc("/pairing/password/suggestion", s.localOnly(s.handleSuggestPassword)).Methods("GET")
	api.HandleFunc("/devices", s.localOnly(s.handleListDevices)).Methods("GET")
	api.HandleFunc("/devices", s.localOnly(s.handleAddDevice)).Methods("POST")
	api.HandleFunc("/devices", s.localOnly(s.handleRemoveAllDevices)).Methods("DELETE")
	api.HandleFunc("/devices/{id}", s.localOnly(s.handleRenameDevice)).Methods("PUT")
	api.HandleFunc("/devices/{id}", s.localOnly(s.handleRemoveDevice)).Methods("DELETE")
	api.HandleFunc("/i18n/locales", s.handleLocales).Methods("GET")
	api.HandleFunc("/attach", s.handleAttach).Methods("POST")
	api.HandleFunc("/attach/{id}/beat", s.handleBeat).Methods("POST")
	api.HandleFunc("/attach/{id}/holds", s.handleTakeHold).Methods("POST")
	api.HandleFunc("/attach/{id}/holds/{hold}", s.handleReleaseHold).Methods("DELETE")
	// A distribution's own, after every built-in one, so they shadow none.
	if s.extraRoutes != nil {
		s.extraRoutes(api, serverHost{s})
	}
	r.HandleFunc("/api/version", s.handleVersion).Methods("GET")
	r.HandleFunc("/api/pair", s.handlePair).Methods("POST")
	r.HandleFunc("/pair", s.handlePairPage).Methods("GET")
	r.HandleFunc("/pair/forget", s.handleForget).Methods("POST")
	r.HandleFunc("/pair/new", s.handleMintOnCredential).Methods("POST")
	r.HandleFunc("/pair/requests", s.onCredential(s.handleListRequests)).Methods("GET")
	r.HandleFunc("/pair/requests/approve", s.onCredential(s.handleApproveRequest)).Methods("POST")
	r.HandleFunc("/pair/requests/decline", s.onCredential(s.handleDeclineRequest)).Methods("POST")
	r.HandleFunc("/api/pair/prove", s.handleProveMachine).Methods("POST")
	r.HandleFunc("/api/pair/password", s.handlePasswordExchange).Methods("POST")
	r.HandleFunc("/api/pair/requests", s.handleAskToConnect).Methods("POST")
	r.HandleFunc("/api/pair/requests/{id}", s.handlePollRequest).Methods("GET")
	r.HandleFunc("/api/pair/requests/{id}", s.handleCancelRequest).Methods("DELETE")
	r.HandleFunc("/api/pair/ticket", s.handleMintTicket).Methods("POST")
	r.HandleFunc("/pair/enter", s.handlePairEnter).Methods("GET")
	r.HandleFunc("/p/{key}", s.redirectProjectLink)
	r.PathPrefix("/p/{key}/").HandlerFunc(s.handleProjectProxy)
	r.HandleFunc("/", s.handlePage).Methods("GET")
	r.PathPrefix("/v" + assetVersion + "/").Handler(s.assetHandler()).Methods("GET")
	// What a desktop window showing the page drags by (page.go, IsWindow).
	r.HandleFunc("/wails/runtime.js", webui.ServeWailsRuntime).Methods("GET")
	r.HandleFunc("/wails/custom.js", webui.ServeWailsCustomJS).Methods("GET", "HEAD")
	return s.tunnelGate(s.lanGate(s.hostGuard(s.originGuard(s.authGate(r)))))
}

// mintToken returns a fresh random control-API token.
func mintToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		// A guessable token would hand the control API to anything that can
		// reach the port, so refuse to start rather than serve with one.
		panic("machineserver.mintToken: crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// tokenGuard holds the control API to the same discipline as a session
// child's /api: the request must carry the token, in TokenHeader, or it is
// refused with 401 before the route runs. The token is published only in
// server.json, which only the user the server runs as can read, so it is what
// tells this user's own clients apart from anything else that can reach the
// port — another account on this machine, or a page that got past the Host
// and Origin guards. A custom header also forces a CORS preflight on any
// cross-origin fetch, which the origin guard then refuses. A server with no
// token refuses everyone; an empty header never matches.
//
// That token is this machine's alone: a caller off it never holds it, and is
// refused it. A remote caller's sessions page carries a grant instead
// (mintGrant), which stands in TokenHeader for the page's own calls, and is
// taken back with its credential (revoke). A remote caller a checker
// recognised that carries a Bearer credential in Authorization (a script, the
// desktop app) needs no grant: that header is one a page on another site
// cannot send either. A cookie alone never passes, being sent by the browser
// whoever asks.
func (s *Server) tokenGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := r.Header.Get(TokenHeader)
		var ok bool
		if s.callerKind(r) == "" {
			ok = s.token != "" && subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) == 1
		} else {
			_, ok = s.grantCredential(got)
			if _, named := remoteauth.CallerOf(r); named && strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
				ok = true
			}
		}
		if !ok {
			http.Error(w, "Unauthorized: missing or invalid server token", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// lanGate refuses every caller off loopback while LAN access is off, whatever
// it asks for, before anything is forwarded. Exposure is the machine server's
// alone: a child binds loopback and every caller reaches it from here. A
// caller through the user's own reverse proxy (ingress.KindProxy) is not
// refused: naming the proxy's host is the user's grant. Nor is a tunnel's,
// whose gate is the tunnel's own (tunnelGate).
func (s *Server) lanGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.lan.Load() && s.callerKind(r) == ingress.KindLAN {
			http.Error(w, "Forbidden: this Juggler server accepts connections from this machine only", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// hostGuard is the machine server's DNS-rebinding defence: every request must
// name this machine in its Host (hostcheck.NamesThisMachine), whoever sends it
// and whatever it asks for. A rebinding page passes originGuard — its Origin
// and Host are both the attacker's domain — so without this it could drive the
// control API from loopback, and load a session's page (which carries that
// child's API token) and open its WebSocket. Behind the proxy the child cannot
// make up for it: a caller off loopback reaches it tagged as remote ingress,
// which skips its own Host check and its viewer-socket token. So the check is
// made here, once, before anything is forwarded. The user's allowed hosts
// pass too: a name they list is one whose DNS they control, which is what a
// rebinding page lacks. This machine's own tailnet name passes while
// Tailscale runs (hostAllowed), and so does a tunnel's caller naming the
// tunnel's own public host (tunnelHostAllowed).
func (s *Server) hostGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hostcheck.NamesThisMachine(r.Host) && !s.hostAllowed(r.Host) && !tunnelHostAllowed(r) {
			http.Error(w, hostcheck.Refusal(r.Host), http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// originGuard rejects browser requests whose Origin is a different host. A
// request with no Origin (curl, the desktop app, same-origin fetches without
// one) passes; a cross-origin page's fetch/POST against the loopback control
// API is refused. The session children keep their own per-instance API-token
// auth behind the proxy — this guard is the machine server's own surface.
//
// The one exception is Origin "null" on a session's web preview
// (isPreviewPath): a previewed app is framed sandboxed, without an origin of
// its own, so every module script, fetch and socket it opens says "null". The
// child forwards those only for a preview's secret (server/preview.go), so
// what this admits is the previewed app talking to itself.
//
// The other is GET /api/version from this server itself at another of its
// LAN hosts (ownOrigin): a page served at one of its addresses asking whether
// its device reaches the server's .local name (handleVersion). What that
// route answers is public already.
func (s *Server) originGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" && (o != "null" || !isPreviewPath(r.URL.Path)) {
			u, err := url.Parse(o)
			if err != nil || (u.Host != r.Host && (!isVersionRead(r) || !s.ownOrigin(u))) {
				http.Error(w, "cross-origin request rejected", http.StatusForbidden)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// statusResponse is the GET /api/server/status payload — the machine-scope
// analogue of a child's /api/health/instance, used by discovery to classify a
// lock holder as healthy or stale.
type statusResponse struct {
	Status    string    `json:"status"`
	PID       int       `json:"pid"`
	Addr      string    `json:"addr"`
	Version   string    `json:"version"`
	StartedAt time.Time `json:"startedAt"`
	Sessions  int       `json:"sessions"`
	// Implicit is serve --implicit (see ServerInfo.Implicit).
	Implicit bool `json:"implicit,omitempty"`
	// Attached is how many clients hold the server up (see attach).
	Attached int `json:"attached"`
	// AwaitingStarter is the client that started the server not yet attached,
	// which holds it up until it does or dies (ServeOptions.StartedBy).
	AwaitingStarter bool `json:"awaitingStarter,omitempty"`
	// AppStarted is a server the desktop app started: run with --started-by,
	// which only DetachedStarter passes. A server run in a terminal — bare
	// juggler, or juggler serve by hand — is not, implicit or not.
	AppStarted bool `json:"appStarted,omitempty"`
	// Build is which build of Version the server is (BuildOf).
	Build string `json:"build,omitempty"`
	// InstalledBuild is the build installed at the server's path (BuildOf),
	// while it is another than the one running, which a relaunch takes up
	// (relaunch.go); empty otherwise.
	InstalledBuild string `json:"installedBuild,omitempty"`
	// LAN is whether LAN access is on (lan.go).
	LAN bool `json:"lan"`
	// Tunnel is the mode of the running tunnel, if any (tunnel.go).
	Tunnel string `json:"tunnel,omitempty"`
	// TunnelTitle is that mode's title (tunnel.ModeSpec.Title), for a client
	// process with no modes registered to name it by.
	TunnelTitle *msg.Message `json:"tunnelTitle,omitempty"`
	// PeerIdentity is the fingerprint this machine presents to a peer, while a
	// tunnel is open and if it answers offers.
	PeerIdentity string `json:"peerIdentity,omitempty"`
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.status())
}

// status is the server's status record, as GET /api/server/status serves it.
func (s *Server) status() statusResponse {
	st := statusResponse{
		Status:    "ok",
		PID:       os.Getpid(),
		Addr:      s.addr,
		Version:   core.Version,
		StartedAt: s.startedAt,
		Sessions:  len(s.reg.snapshot()),
		Implicit:  s.implicit,
		Attached:  int(s.attached.Load()),
		Build:     cmp.Or(s.build, core.Version),
		LAN:       s.lan.Load(),
		// The build a relaunch would take up, while there is another.
		InstalledBuild: s.installedBuild(),
		// The same reading of the hold as heldUp's.
		AwaitingStarter: s.starter > 0 && !s.starterGone.Load(),
		AppStarted:      s.startedByApp(),
	}
	// The peer identity is named while a tunnel is open, the only time a peer
	// can reach this machine. Asking for it reads or mints it, which every
	// client's status probe would otherwise do on a machine that never opens
	// one.
	if t := s.tunnel.Load(); t != nil {
		st.Tunnel = string(t.mode)
		st.TunnelTitle = modeTitle(st.Tunnel)
		if s.peer != nil {
			st.PeerIdentity = s.peer.Fingerprint()
		}
	}
	return st
}

// handleVersion serves the version and rendezvous protocol, with no token: a
// rendezvous bootstrap checks it before it loads the page. GET /api/version.
// It says whether the server pairs devices, and names the machine once it has
// an identity, which it never makes to answer.
func (s *Server) handleVersion(w http.ResponseWriter, r *http.Request) {
	if o := r.Header.Get("Origin"); o != "" {
		if u, err := url.Parse(o); err == nil && u.Host != r.Host && s.ownOrigin(u) {
			w.Header().Set("Access-Control-Allow-Origin", o)
			w.Header().Add("Vary", "Origin")
		}
	}
	var id string
	if s.devices != nil {
		id, _ = s.machineID(false)
	}
	writeJSON(w, http.StatusOK, versionResponse{
		Pairing:              s.devices != nil,
		PairingPassword:      s.passwordSet(),
		MachineID:            id,
		Version:              core.Version,
		ProtocolVersion:      tunnel.RendezvousProtocolVersion,
		EmbedVersion:         embedVersion,
		WindowProtocol:       WindowProtocol,
		MinAppWindowProtocol: MinAppWindowProtocol,
		Name:                 lanfind.MachineName(),
	})
}

func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, sessionsUnder(s.requestBase(r), s.reg.snapshot()))
}

// awaitingSpawn is called as an open with "wait" starts waiting for the spawn
// in flight for session id. A seam for tests, which settle the spawn only once
// the open is waiting on it.
var awaitingSpawn = func(string) {}

// handleOpenSession spawns (or reuses) the session child for a project (see
// openSession). POST /api/server/sessions {"project": "/abs/path" or
// "~/path", "wait": bool, "attachment": optional id}. An attachment names the
// caller's, as one opening the session for a window it is loading: the session
// it answers running is held for that window's first request while the
// attachment stands (registry.awaitFirstRequest).
func (s *Server) handleOpenSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Project    string `json:"project"`
		Wait       bool   `json:"wait"`
		Attachment string `json:"attachment"`
	}
	body := http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(body).Decode(&req); err != nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	project, err := resolveProject(req.Project)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	res := s.openSession(r.Context(), project, req.Wait)
	switch {
	case res.status == 0:
		// The caller went while it waited: there is no one to answer.
	case res.refusal != nil:
		writeMessageError(w, res.status, *res.refusal)
	default:
		sess := res.sess
		if req.Attachment != "" && sess.State == SessionRunning {
			if ended := s.attachmentEnded(req.Attachment); ended != nil {
				s.reg.awaitFirstRequest(sess.ID, ended)
			}
		}
		sess.Link = linkUnder(s.requestBase(r), sess.Link)
		writeJSON(w, res.status, sess)
	}
}

// openResult is how an open went: the session's record and the status that
// reports it, or a refusal. A zero status means the caller went before there
// was an answer.
type openResult struct {
	sess    Session
	status  int
	refusal *msg.Message
}

// openSession spawns (or reuses) the session child for project, an absolute
// folder (resolveProject). Reuse answers 200 with the live record; a fresh
// spawn waits until the child reports its address (for as long as it makes
// progress, childProgressWindow) and answers 201. A spawn already in flight answers
// "starting" at once, or with wait once that spawn has settled, as a fresh one
// would (see awaitStarted). A wait ends early when caller ends. The server
// shutting down refuses with 503.
func (s *Server) openSession(caller context.Context, project string, wait bool) openResult {
	var newer *core.WrittenByNewerError
	if errors.As(core.CheckProjectWritable(project), &newer) {
		jlog.Error("[machineserver] refusing to open %s: %v", project, newer)
		return refused(http.StatusConflict, writtenByNewerMessage(newer))
	}
	sess, cl, err := s.reg.open(s.sessionLife(), project, &s.work)
	if err != nil {
		return refused(http.StatusServiceUnavailable, msg.New("the machine server is shutting down"))
	}
	if cl == nil {
		if sess.State == SessionStopping {
			if done := s.reg.whenStopped(sess.ID); done != nil {
				select {
				case <-done:
				case <-caller.Done():
					return openResult{}
				}
			}
			return s.openSession(caller, project, wait)
		}
		// A running child, or a spawn already in flight (state "starting"),
		// which the caller either waits for here or polls the sessions list
		// until it flips.
		if wait {
			return s.awaitStarted(caller, sess.ID)
		}
		return openResult{sess: sess, status: http.StatusOK}
	}

	c, err := spawnChild(cl.ctx, s.childBin, project, s.childExtraArgs(sess.Link), s.childEnv(sess.ID))
	if err != nil {
		if cl.ctx.Err() != nil {
			// A stop or shutdown cancelled the spawn, and removes the session
			// itself once this claim is released.
			cl.release()
			return refused(http.StatusConflict, msg.New("session was removed during spawn"))
		}
		jlog.Error("[machineserver] spawn failed for %s: %v", project, err)
		if errors.Is(err, errOtherBuild) {
			s.reg.failForBuild(sess.ID, nil)
		} else {
			s.reg.setError(sess.ID, err.Error())
		}
		cl.release()
		errSess, _ := s.reg.get(sess.ID)
		return openResult{sess: errSess, status: http.StatusBadGateway}
	}
	if !s.reg.setRunning(sess.ID, c, c.cmd.Process.Pid) {
		// A stop claimed the session as the handshake finished — don't leak
		// an unsupervised child.
		c.stop()
		cl.release()
		return refused(http.StatusConflict, msg.New("session was removed during spawn"))
	}
	s.startSupervising(sess.ID, c, cl)
	jlog.Info("[machineserver] session %s: %s at %s (pid %d)", sess.ID, project, c.addr, c.cmd.Process.Pid)
	s.rememberRecent(project)
	sess, _ = s.reg.get(sess.ID)
	return openResult{sess: sess, status: http.StatusCreated}
}

// writtenByNewerMessage says why a project a newer build saved will not open,
// naming that build where the project records it.
func writtenByNewerMessage(e *core.WrittenByNewerError) msg.Message {
	if e.WrittenBy == "" {
		return msg.New("This project was saved by a newer version of Juggler. Update Juggler to open it.")
	}
	return msg.New("This project was last saved by Juggler {version}. Update Juggler to open it.", "version", e.WrittenBy)
}

// refused is an openResult that refuses with status and m.
func refused(status int, m msg.Message) openResult {
	return openResult{status: status, refusal: &m}
}

// awaitStarted answers an open with "wait" for session id, which another open
// is spawning or has spawned: once the session is no longer starting, with
// its record — 200 running, 502 errored — or 409 if a stop removed it. A
// session waiting to restart is answered as it stands: its backoff is not a
// spawn in flight. The wait is bounded by the spawn's own no-progress
// window and by the caller staying.
func (s *Server) awaitStarted(caller context.Context, id string) openResult {
	if started := s.reg.whenStarted(id); started != nil {
		awaitingSpawn(id)
		select {
		case <-started:
		case <-caller.Done():
			return openResult{}
		}
	}
	sess, ok := s.reg.get(id)
	switch {
	case !ok:
		return refused(http.StatusConflict, msg.New("session was removed during spawn"))
	case sess.State == SessionError:
		return openResult{sess: sess, status: http.StatusBadGateway}
	default:
		return openResult{sess: sess, status: http.StatusOK}
	}
}

// rememberRecent puts project at the front of the machine's recents, and tells
// the events streams. A failure costs only a missing entry on the sessions
// page, so it is logged, not served.
func (s *Server) rememberRecent(project string) {
	if s.recents == nil {
		return
	}
	if err := s.recents.Add(project); err != nil {
		jlog.Error("[machineserver] recording %s in recents: %v", project, err)
	}
	s.reg.touch()
}

// rememberLeaving has every session that leaves the registry put its project
// at the front of the recents (rememberRecent), so Recent is in order of use
// and a project just left heads it. The write goes off the registry's actor,
// counted in leaving, which the server's shutdown waits for.
func (s *Server) rememberLeaving() {
	s.reg.onLeave(func(project string) {
		s.leaving.Add(1)
		go func() {
			defer s.leaving.Done()
			s.rememberRecent(project)
		}()
	})
}

// recentsResponse is the GET /api/server/recents payload.
type recentsResponse struct {
	Paths []string `json:"paths"`
	// Links maps each of Paths to its project's link (projectlink.go).
	Links map[string]string `json:"links"`
	// Keys maps each of Paths to its project's storage key
	// (core.ProjectStorageKey), as Session.ProjectKey has it.
	Keys map[string]string `json:"keys"`
	// Waiting maps each of Paths whose saved attention summary has
	// conversations waiting on the user to how many (attention.Read).
	Waiting map[string]int `json:"waiting"`
	// Used maps each of Paths to when it was last opened or left, where
	// known (RecentsStore.Touch).
	Used map[string]time.Time `json:"used"`
}

// handleRecents serves the machine's recent projects, most recent first, with
// folders that no longer exist dropped (RecentsStore.Prune), and how many of
// each one's conversations its saved attention summary has waiting.
// GET /api/server/recents.
func (s *Server) handleRecents(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.recentsNow().under(s.requestBase(r)))
}

// recentsNow is the recents as handleRecents serves them to a caller at this
// server's root (recentsResponse.under puts them below another). A summary
// that cannot be read counts as none waiting.
func (s *Server) recentsNow() recentsResponse {
	paths := append([]string{}, s.knownRecents()...)
	out := recentsResponse{Paths: paths, Links: make(map[string]string, len(paths)), Keys: make(map[string]string, len(paths)), Waiting: map[string]int{}, Used: map[string]time.Time{}}
	if s.recents != nil {
		used, err := s.recents.Used()
		if err != nil {
			jlog.Error("[machineserver] reading recents: %v", err)
		}
		for _, p := range paths {
			if at, ok := used[p]; ok {
				out.Used[p] = at
			}
		}
	}
	for _, p := range paths {
		out.Links[p] = projectLink(p)
		out.Keys[p] = core.ProjectStorageKey(p)
		saved, err := attention.Read(p)
		if err != nil {
			jlog.Error("[machineserver] reading %s: %v", attention.Path(p), err)
		}
		if n := attention.CountWaiting(saved); n > 0 {
			out.Waiting[p] = n
		}
	}
	return out
}

// handleStopSession stops a session child and drops its registry entry. A
// session with no live child yet — starting, or waiting to restart — is
// cancelled: a child in its handshake is killed, a backoff ends, and the stop
// answers once its spawner or supervisor has let it go.
// DELETE /api/server/sessions/{id}.
func (s *Server) handleStopSession(w http.ResponseWriter, r *http.Request) {
	if !s.stopSession(mux.Vars(r)["id"]) {
		writeMessageError(w, http.StatusNotFound, msg.New("unknown session"))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// stopSession joins any existing teardown or owns it. A retirement still
// being decided is taken over (takeRetirement): the child is stopped rather
// than waited on. Only a completed teardown removes a child.
func (s *Server) stopSession(id string) bool {
	found := false
	for {
		if c, ok := s.reg.beginStop(id); ok {
			c.stop()
			s.reg.remove(id)
			return true
		}
		if c, ok := s.reg.takeRetirement(id); ok {
			c.stop()
			s.reg.remove(id)
			return true
		}
		if done, ok := s.reg.cancelPending(id); ok {
			<-done
			s.reg.remove(id)
			return true
		}
		if done := s.reg.whenStopped(id); done != nil {
			found = true
			<-done
			continue
		}
		var exists, removed bool
		s.reg.do(func(m map[string]*sessionEntry) {
			e := m[id]
			exists = e != nil
			if exists && e.State == SessionError {
				e.end()
				delete(m, id)
				removed = true
			}
		})
		if removed || !exists {
			return found || removed
		}
		// A lifecycle transition occurred between the actor calls above.
		found = true
	}
}

// handleShutdown asks the whole machine server to shut down gracefully.
// Responds 202 first; the run loop drains children after. With "expect"
// (shutdownRequest) the shutdown happens only if the server holds no more
// than that (endIf), and is otherwise refused 409 with what it holds.
// This machine only (localOnly): a viewer on the LAN stops sessions, not the
// server — though it may relaunch it, once this machine allows that
// (handleRelaunch). POST /api/server/shutdown [{"expect": Occupancy}].
func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	var req shutdownRequest
	body, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if len(body) > 0 {
		if err := json.Unmarshal(body, &req); err != nil {
			writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
			return
		}
	}
	if req.Expect != nil {
		if now, ok := s.endIf(*req.Expect, false); !ok {
			m := msg.New("the Juggler server is in use, so it was not stopped")
			writeJSON(w, http.StatusConflict, shutdownRefusal{errorBody: errorBody{Error: m.English(), Message: &m}, Occupancy: now})
			return
		}
		w.WriteHeader(http.StatusAccepted)
		jlog.Info("[machineserver] conditional shutdown requested via control API")
		return
	}
	s.ending.stop()
	w.WriteHeader(http.StatusAccepted)
	jlog.Info("[machineserver] shutdown requested via control API")
	s.requestShutdown()
}

// shutdownRefusal is the 409 answer to a conditional shutdown refused.
type shutdownRefusal struct {
	errorBody
	Occupancy Occupancy `json:"occupancy"`
}

// endIf begins the shutdown — a relaunch, with relaunch — if the server holds
// no more than expect (Occupancy.Covers), and returns what it holds. The
// decision and the end of sessionLife are one step on the registry actor, so
// no session opens (open checks it on the actor) between them. A shutdown ends
// the whole lifetime there; a relaunch only sessionLife, and leaves the rest
// to stopToRelaunch, which hands on the attachments and tunnel the lifetime
// holds open first. An attach is not on the actor: closing is raised before
// the client count is read, and an attach counts itself before it reads
// closing (handleAttach), so of the two at least one sees the other and
// refuses.
func (s *Server) endIf(expect Occupancy, relaunch bool) (Occupancy, bool) {
	var now Occupancy
	ok := false
	s.reg.do(func(m map[string]*sessionEntry) {
		s.closing.Store(true)
		now = Occupancy{Sessions: make([]Session, 0, len(m)), Clients: int(s.attached.Load()), LAN: s.lan.Load(), HandStarted: !s.implicit}
		for _, e := range m {
			now.Sessions = append(now.Sessions, e.Session)
		}
		sort.Slice(now.Sessions, func(i, j int) bool { return now.Sessions[i].StartedAt.Before(now.Sessions[j].StartedAt) })
		if s.starter > 0 && !s.starterGone.Load() {
			now.Clients++
		}
		if t := s.tunnel.Load(); t != nil {
			now.Tunnel = string(t.mode)
			now.TunnelTitle = modeTitle(now.Tunnel)
		}
		if !expect.Covers(now) {
			// Attaching opens again — unless a shutdown has been decided on
			// meanwhile, which keeps it closed.
			if !s.ending.decided() {
				s.closing.Store(false)
			}
			return
		}
		// A relaunch asked for once a stop is decided on is that stop: a stop
		// is final (ending).
		if relaunch && s.ending.relaunch() {
			s.endSessions()
		} else {
			s.ending.stop()
			s.endLifetime()
		}
		ok = true
	})
	if ok {
		s.requestShutdown()
	}
	return now, ok
}

// requestShutdown asks serve's run loop to shut the server down, the one path
// every shutdown takes. A request while one is pending adds nothing.
func (s *Server) requestShutdown() {
	select {
	case s.shutdownReq <- struct{}{}:
	default:
	}
}

// stopAllChildren shuts every session down and waits for it: it ends the
// server's lifetime (endLifetime), stops each running child concurrently and
// claims each starting or restarting session for the stop (cancelPending),
// then waits for every spawn and supervisor to release its claim before it
// drops the records. The snapshot it takes after ending the lifetime is the
// registry call open's counting relies on. Part of server shutdown: called
// once the HTTP listener has stopped accepting.
func (s *Server) stopAllChildren() {
	s.endLifetime()
	done := make(chan struct{})
	sessions := s.reg.snapshot()
	for _, sess := range sessions {
		go func() {
			s.stopSession(sess.ID)
			done <- struct{}{}
		}()
	}
	for range sessions {
		<-done
	}
	s.work.Wait()
	s.leaving.Wait()
}

// resolveProject validates a control-API project path: absolute, or under ~
// (expanded to the home of the user the server runs as); it must exist and be a
// directory. A relative path is refused: it would resolve against the folder
// `juggler serve` started in, which means nothing to a caller in a browser, so
// a CLI caller sends an absolute path instead.
func resolveProject(p string) (string, error) {
	if p == "" {
		return "", msg.NewError("project path is required")
	}
	expanded := userpaths.ExpandHome(p)
	if !filepath.IsAbs(expanded) {
		return "", msg.NewError("project {path}: give an absolute path, or one starting with ~/", "path", p)
	}
	abs := filepath.Clean(expanded)
	info, err := os.Stat(abs)
	if err != nil {
		return "", msg.NewError("project {path}: {error}", "path", abs, "error", err.Error()).Wrap(err)
	}
	if !info.IsDir() {
		return "", msg.NewError("project {path}: not a directory", "path", abs)
	}
	return abs, nil
}

// childBinPath locates the binary to spawn session children from:
// $JUGGLER_SERVER_BIN if set (dev/test override), else our own executable —
// the machine server and the session child are the same binary.
func childBinPath() (string, error) {
	if env := os.Getenv("JUGGLER_SERVER_BIN"); env != "" {
		return env, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("cannot locate own executable to spawn session children: %w", err)
	}
	return exe, nil
}

// errorBody is the control API's error envelope, the one a session child's
// /api routes send: {"error": English, "message": {...}}. Error is for the CLI
// and logs; Message, when present, is the same text for the sessions page to
// show translated with serverText.
type errorBody struct {
	Error   string       `json:"error"`
	Message *msg.Message `json:"message,omitempty"`
}

// relaunchNeededBody is the error envelope for a session that only relaunching
// the server can open again (Session.RelaunchNeeded), saying so.
type relaunchNeededBody struct {
	errorBody
	RelaunchNeeded bool `json:"relaunchNeeded"`
}

// writeMessageError sends the error envelope for m.
func writeMessageError(w http.ResponseWriter, status int, m msg.Message) {
	writeJSON(w, status, errorBody{Error: m.English(), Message: &m})
}

// writeError sends err as the error envelope, with the message of the
// *msg.Error it is or wraps when that message is the whole of its text.
func writeError(w http.ResponseWriter, status int, err error) {
	body := errorBody{Error: err.Error()}
	var me *msg.Error
	if errors.As(err, &me) && me.Error() == err.Error() {
		m := me.Message
		body.Message = &m
	}
	writeJSON(w, status, body)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		jlog.Error("[machineserver] failed to encode response: %v", err)
	}
}
