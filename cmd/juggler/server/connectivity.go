//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"time"

	"juggler/cmd/juggler/server/handlers"
	"juggler/cmd/juggler/tunnel"
	"juggler/internal/basepath"
	"juggler/internal/jlog"

	"github.com/gorilla/mux"
)

// Supervisor is how a session child reaches the machine server that spawned
// it (ingress.SupervisorAddrEnv/TokenEnv/SessionEnv): its loopback address
// and control token, and the child's session id there. Zero for a server with
// no machine server.
type Supervisor struct {
	Addr  string
	Token string
	// Session is this child's session id at the machine server, which names
	// the links that open it ("" names none).
	Session string
}

// supervisorCallTimeout bounds one call passed on to the machine server. The
// machine server answers these from memory, except a tunnel's start, which
// waits on its provider (a rendezvous, a cloudflared URL).
const supervisorCallTimeout = 2 * time.Minute

// maxExposureBody bounds the body of a switch passed on to the machine server.
const maxExposureBody = 64 << 10

// setupConnectivityRoutes registers the session's Settings → Connectivity:
// GET /api/connectivity (who else is connected), the switches for LAN access
// and tunnels, and which of them opens whenever Juggler starts. Those are the
// machine server's, machine-wide; a viewer on this machine switches and saves
// them from any session, which passes the call on (exposureRoute). So does
// GET /api/connectivity/server, the machine server's status: which process it
// is, and whether the desktop app started it or someone at a terminal. And
// /api/machine/sessions, /api/machine/folders and /api/machine/relaunch pass
// on the page's switcher's opens, stops, new folders and relaunch
// (machineRoute); what it shows of the machine comes over the page's socket
// (machine_topic.go).
func (s *Server) setupConnectivityRoutes() {
	api := s.router.PathPrefix("/api").Subrouter()
	api.HandleFunc("/connectivity", s.handleGetConnectivity).Methods("GET")
	api.Handle("/connectivity/lan", s.exposureRoute("/api/server/lan")).Methods("GET", "PUT")
	api.Handle("/connectivity/lan/open/{address}", s.exposureRouteFor(func(r *http.Request) string {
		return "/api/server/lan/open/" + url.PathEscape(mux.Vars(r)["address"])
	})).Methods("DELETE")
	api.Handle("/connectivity/tunnel", s.exposureRoute("/api/server/tunnel")).Methods("GET", "PUT")
	api.Handle("/connectivity/launch", s.exposureRoute("/api/server/launch")).Methods("GET", "PUT")
	api.Handle("/connectivity/server", s.exposureRoute("/api/server/status")).Methods("GET")
	// Who can connect: pairing a device, the devices asking to connect, the
	// paired devices, and the owner's own Tailscale, all this machine's to
	// manage. A viewer off it pairs another device, and answers those asking,
	// on its own credential, at the machine server's /pair/new and
	// /pair/requests, which it reaches directly.
	api.Handle("/connectivity/pairing", s.exposureRoute("/api/server/pairing")).Methods("POST")
	api.Handle("/connectivity/pair-requests", s.exposureRoute("/api/server/pair-requests")).Methods("GET")
	api.Handle("/connectivity/pair-requests/approve", s.exposureRoute("/api/server/pair-requests/approve")).Methods("POST")
	api.Handle("/connectivity/pair-requests/decline", s.exposureRoute("/api/server/pair-requests/decline")).Methods("POST")
	api.Handle("/connectivity/pairing/password", s.exposureRoute("/api/server/pairing/password")).Methods("GET", "PUT", "DELETE")
	api.Handle("/connectivity/pairing/password/resume", s.exposureRoute("/api/server/pairing/password/resume")).Methods("POST")
	api.Handle("/connectivity/pairing/password/suggestion", s.exposureRoute("/api/server/pairing/password/suggestion")).Methods("GET")
	api.Handle("/connectivity/devices", s.exposureRoute("/api/server/devices")).Methods("GET", "DELETE")
	api.Handle("/connectivity/devices/{id}", s.exposureRouteFor(func(r *http.Request) string {
		return "/api/server/devices/" + url.PathEscape(mux.Vars(r)["id"])
	})).Methods("PUT", "DELETE")
	api.Handle("/connectivity/tailscale", s.exposureRoute("/api/server/tailscale")).Methods("GET", "PUT")
	api.Handle("/connectivity/tailscale/serve", s.exposureRoute("/api/server/tailscale/serve")).Methods("POST")
	api.HandleFunc("/connectivity/ways-in", s.handleGetWayIn).Methods("GET")
	api.Handle("/machine/sessions", s.machineRoute(func(*http.Request) string { return "/api/server/sessions" })).Methods("POST")
	api.Handle("/machine/sessions/{id}", s.machineStopRoute()).Methods("DELETE")
	api.Handle("/machine/folders", s.machineRoute(func(*http.Request) string { return "/api/server/folders" })).Methods("POST")
	api.Handle("/machine/relaunch", s.machineRoute(func(*http.Request) string { return "/api/server/relaunch" })).Methods("POST")
}

// machineRoute passes a call of the page's switcher — open a session, make a
// folder, relaunch the machine server — to the machine server's route at path(r), with the control token,
// and hands back its answer as it stands. Like the machine topic, the page
// holds no control token and any viewer this child's own auth admits may ask:
// the sessions page lets any viewer, on this machine or off it, do the same.
// A session with no machine server has no such route.
func (s *Server) machineRoute(path func(*http.Request) string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.supervisor.Addr == "" {
			http.NotFound(w, r)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), supervisorCallTimeout)
		defer cancel()
		resp, err := s.callSupervisor(ctx, r.Method, path(r), http.MaxBytesReader(w, r.Body, maxExposureBody), basepath.MachineFromRequest(r))
		if err != nil {
			http.Error(w, "The machine server could not be reached.", http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		if ct := resp.Header.Get("Content-Type"); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	})
}

// machineStopRoute passes a stop of a session to the machine server, as
// machineRoute does. A stop of this child's own session is answered 202 at
// once and passed on after: the machine server's stop waits for this child to
// exit, and the child's shutdown waits for its handlers, so a relay that
// waited for the answer would hold up its own teardown. DELETE
// /api/machine/sessions/{id}.
func (s *Server) machineStopRoute() http.Handler {
	relay := s.machineRoute(func(r *http.Request) string {
		return "/api/server/sessions/" + url.PathEscape(mux.Vars(r)["id"])
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := mux.Vars(r)["id"]
		if s.supervisor.Addr == "" || id == "" || id != s.supervisor.Session {
			relay.ServeHTTP(w, r)
			return
		}
		w.WriteHeader(http.StatusAccepted)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), supervisorCallTimeout)
			defer cancel()
			resp, err := s.callSupervisor(ctx, http.MethodDelete, "/api/server/sessions/"+url.PathEscape(id), http.NoBody, "")
			if err != nil {
				jlog.Error("[server] stopping its own session %s: %v", id, err)
				return
			}
			_ = resp.Body.Close()
		}()
	})
}

// callSupervisor sends one call to the machine server's path with the control
// token, naming machineBase, the path the viewer reached the machine server
// under, when there is one (withMachineBase).
func (s *Server) callSupervisor(ctx context.Context, method, path string, body io.Reader, machineBase string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://"+s.supervisor.Addr+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Juggler-Token", s.supervisor.Token)
	req.Header.Set("Content-Type", "application/json")
	withMachineBase(req, machineBase)
	return http.DefaultClient.Do(req) //nolint:gosec // loopback machine server named by our spawner
}

// withMachineBase names, on a call passed on to the machine server for the
// page's switcher, the path the viewer reached the machine server under
// (machineBase, which the machine server's proxy told this child in
// basepath.MachineHeader), so the project links it answers with are
// addressed as the viewer reaches them. "" names none: the viewer reached it
// at its root. The calls for LAN access and tunnels never name it — the links
// those answer with reach the machine server directly, not through a proxy.
func withMachineBase(req *http.Request, machineBase string) {
	if machineBase != "" {
		req.Header.Set(basepath.Header, machineBase)
	}
}

func (s *Server) handleGetConnectivity(w http.ResponseWriter, r *http.Request) {
	// One descriptor per connected viewer (this client included). The UI excludes
	// itself by id to show how many OTHER clients share the session.
	clients := s.hub.viewerClients()
	out := map[string]any{
		"clientCount": len(clients),
		"clients":     clients,
		// exposure: this viewer may switch LAN access and tunnels here, and
		// choose which opens at start.
		"exposure": s.supervisor.Addr != "" && isLocalDirect(r),
	}
	// you: who the machine server recognised a viewer off this machine as,
	// so it can be shown its own row (Forget this device, or its login).
	if caller, ok := RemoteCaller(r); ok {
		out["you"] = caller.Viewer()
	}
	handlers.WriteJSON(w, r, 0, out)
}

// handleGetWayIn serves a viewer off this machine the way in it came by, and
// no other, so it can bring another device into this session the same way:
// for a LAN viewer, LAN access with this session's link at each address; for
// one that came through a tunnel, that tunnel's link, while it is the one
// running. Anything wider stays this machine's to share (the machine server's
// localOnly): a tunnel's link works from anywhere, so a LAN viewer who read it
// would hold a grant wider than the one it came in by. A viewer on this
// machine, or one that came another way (a reverse proxy), is answered with
// neither. GET /api/connectivity/ways-in; a session with no machine server
// has no such route.
//
// The answer carries nothing that switches anything: a LAN state is cut to
// whether it is on and its addresses, a tunnel to its running link and its
// mode's copy.
func (s *Server) handleGetWayIn(w http.ResponseWriter, r *http.Request) {
	if s.supervisor.Addr == "" {
		http.NotFound(w, r)
		return
	}
	out := map[string]any{}
	_, lan := r.Context().Value(supervisedLANCallerKey{}).(string)
	kind := RemoteIngressKind(r)
	_, viaTunnel := tunnel.Find(tunnel.Mode(kind))
	viaTunnel = viaTunnel && kind != ""
	switch {
	case lan:
		var state struct {
			Enabled bool              `json:"enabled"`
			URLs    []json.RawMessage `json:"urls"`
		}
		if !s.readSupervisor(r.Context(), "/api/server/lan", &state) {
			http.Error(w, "The machine server could not be reached.", http.StatusBadGateway)
			return
		}
		if state.URLs == nil {
			state.URLs = []json.RawMessage{}
		}
		out["lan"] = state
	case viaTunnel:
		var state struct {
			Modes   []map[string]any `json:"modes"`
			Running json.RawMessage  `json:"running"`
		}
		if !s.readSupervisor(r.Context(), "/api/server/tunnel", &state) {
			http.Error(w, "The machine server could not be reached.", http.StatusBadGateway)
			return
		}
		var running struct {
			Mode string `json:"mode"`
		}
		if json.Unmarshal(state.Running, &running) != nil || running.Mode != kind {
			break
		}
		for _, m := range state.Modes {
			if m["mode"] == kind {
				out["tunnel"] = map[string]any{"mode": m, "running": state.Running}
			}
		}
	}
	handlers.WriteJSON(w, r, 0, out)
}

// readSupervisor GETs the machine server's path, naming this session, and
// decodes its answer into v; false when it could not be reached or refused.
func (s *Server) readSupervisor(ctx context.Context, path string, v any) bool {
	ctx, cancel := context.WithTimeout(ctx, supervisorCallTimeout)
	defer cancel()
	if s.supervisor.Session != "" {
		path += "?session=" + url.QueryEscape(s.supervisor.Session)
	}
	resp, err := s.callSupervisor(ctx, http.MethodGet, path, http.NoBody, "")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(v) == nil
}

// exposureRoute passes a call to the machine server's route at path, with its
// query and the control token, and hands back its answer as it stands. It names
// this session, so the answer carries, beside each address of the machine,
// the link that opens this session through it (?session=). Only a viewer on
// this machine may (the machine server's localOnly, which cannot tell callers
// apart once they arrive from here); a session with no machine server has no
// such route.
func (s *Server) exposureRoute(path string) http.Handler {
	return s.exposureRouteFor(func(*http.Request) string { return path })
}

// exposureRouteFor is exposureRoute to the machine server's route at path(r).
func (s *Server) exposureRouteFor(path func(*http.Request) string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.supervisor.Addr == "" {
			http.NotFound(w, r)
			return
		}
		if !isLocalDirect(r) {
			http.Error(w, "Only this machine can do that.", http.StatusForbidden)
			return
		}
		// The viewer's query goes on with it (DELETE …/devices?stranded=1 means
		// something else without it), beside this session's own name, which
		// no viewer's replaces.
		query := r.URL.Query()
		query.Del("session")
		if s.supervisor.Session != "" {
			query.Set("session", s.supervisor.Session)
		}
		target := "http://" + s.supervisor.Addr + path(r)
		if len(query) > 0 {
			target += "?" + query.Encode()
		}
		ctx, cancel := context.WithTimeout(r.Context(), supervisorCallTimeout)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, r.Method, target, //nolint:gosec // the host is this machine's own server; only the query is the viewer's
			http.MaxBytesReader(w, r.Body, maxExposureBody))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		req.Header.Set("X-Juggler-Token", s.supervisor.Token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req) //nolint:gosec // loopback machine server named by our spawner
		if err != nil {
			http.Error(w, "The machine server could not be reached.", http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		if ct := resp.Header.Get("Content-Type"); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	})
}
