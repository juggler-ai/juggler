//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/server/handlers"
	"juggler/internal/basepath"
	"juggler/internal/ingress"
	"juggler/internal/projectlink"
)

// A web preview is an app on one of this machine's loopback ports — a dev
// server the user or the agent started — served through this session, so a
// viewer anywhere the session reaches can see it in a pin without a tunnel of
// its own. A viewer on this machine frames the port directly and needs none of
// this; the proxy is for everyone else.
//
// A preview lives at <session>/preview/<secret>/<port>/. The secret is minted
// per session and is what keeps the preview out of reach of other web pages:
// the previewed app is framed sandboxed, without an origin of its own, so its
// responses must carry Access-Control-Allow-Origin: * for its own module
// scripts to load — and a project's link is guessable from its folder's path,
// so without the secret any site the user visits could read the app through
// this server. Only ports a pin opened are forwarded (POST
// /api/session/preview/{port}); any other is a 404.
//
// The address is the same for the session's whole life, so a dev server can be
// told it before the pin exists: every command gets it as
// $JUGGLER_PREVIEW_PREFIX (previewEnv), and `vite --base
// "$JUGGLER_PREVIEW_PREFIX/5173/"` serves the app at exactly the path the
// preview forwards. An app started without one is served with the preview's
// prefix stripped instead (previewPort.keep).
//
// What being framed without an origin costs the app, and what the proxy does
// about each (measured against Vite, Next and webpack-dev-server):
//   - its module scripts and fetches are cross-origin: Access-Control-Allow-
//     Origin: * on every response, and preflights answered here;
//   - Sec-Fetch-Site says cross-site, which dev servers refuse as an attack on
//     themselves: the fetch metadata is not forwarded;
//   - document.cookie and Web Storage throw: previewShim gives the page
//     in-memory stand-ins.
//
// Every response is sandboxed by its own CSP too, so a preview opened in a tab
// of its own is no less contained than the framed one.

// previewSandbox is the sandbox a previewed app runs in, as a CSP directive:
// the HTML file viewer's, which is the same problem — a page served from this
// server's own origin that must not be able to act as it.
const previewSandbox = "sandbox allow-scripts allow-forms allow-modals"

// previewRoute is where previews are mounted, below the session's own path.
const previewRoute = "/preview/"

// previewEnvVar names the variable every command is given (previewEnv).
const previewEnvVar = "JUGGLER_PREVIEW_PREFIX"

// previewProbeTimeout bounds one look at a port: a connect and, once it
// answers, one request for its root (previewPort.keep). A loopback server
// that has not answered in this long is not one a pin can show yet; the pin
// asks again.
const previewProbeTimeout = 3 * time.Second

// previewMaxHTML is the largest HTML page the proxy will rewrite to carry
// previewShim. A larger one is passed through untouched.
const previewMaxHTML = 16 << 20

// previews is the session's web previews: its secret and the ports opened.
type previews struct {
	secret string
	// dial reaches a loopback port, trying IPv4 then IPv6: a dev server binds
	// one or the other, and which is its own business.
	dial func(ctx context.Context, port int) (net.Conn, error)
	// upstream is the transport every preview is forwarded over.
	upstream *http.Transport

	// ports is the opened set, replaced whole on every change (update), so a
	// request reads one consistent copy without taking a lock.
	ports atomic.Pointer[map[int]previewPort]
}

// previewPort is one opened port.
type previewPort struct {
	// keep is whether the app is served below the preview's prefix (started
	// with it as its base) rather than at its root. Decided by what the app
	// answers for "/": an app that serves its root is served at its root, and
	// one that redirects or refuses it was told a base, which is the prefix.
	keep bool
}

func newPreviews() *previews {
	p := &previews{secret: ingress.NewSecret(), dial: dialLoopback}
	p.ports.Store(&map[int]previewPort{})
	p.upstream = p.transport()
	return p
}

// dialLoopback connects to port on 127.0.0.1, else on ::1.
func dialLoopback(ctx context.Context, port int) (net.Conn, error) {
	var d net.Dialer
	p := strconv.Itoa(port)
	conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", p))
	if err == nil {
		return conn, nil
	}
	if conn6, err6 := d.DialContext(ctx, "tcp", net.JoinHostPort("::1", p)); err6 == nil {
		return conn6, nil
	}
	return nil, err
}

// previewEnv is the session's variables for its previews: $JUGGLER_PREVIEW_PREFIX,
// the path below which a port's preview is <prefix>/<port>/, as a viewer
// addresses it. A session a machine server spawned is addressed below its
// project's link; any other at its root.
func (p *previews) previewEnv(project string, supervised bool) map[string]string {
	link := ""
	if supervised {
		link = projectlink.Prefix(project)
	}
	return map[string]string{previewEnvVar: link + strings.TrimSuffix(previewRoute, "/") + "/" + p.secret}
}

// update applies change to a copy of the opened set and installs it, again
// on a copy of whatever another change installed first.
func (p *previews) update(change func(map[int]previewPort)) {
	for {
		old := p.ports.Load()
		next := maps.Clone(*old)
		change(next)
		if p.ports.CompareAndSwap(old, &next) {
			return
		}
	}
}

// open adds port to the forwarded set, if it is not there already.
func (p *previews) open(port int) {
	p.update(func(m map[int]previewPort) {
		if _, ok := m[port]; !ok {
			m[port] = previewPort{}
		}
	})
}

// close drops port from the forwarded set.
func (p *previews) close(port int) {
	p.update(func(m map[int]previewPort) { delete(m, port) })
}

// lookup returns port's state, if it is open.
func (p *previews) lookup(port int) (previewPort, bool) {
	pp, ok := (*p.ports.Load())[port]
	return pp, ok
}

// setKeep records how port's app is served (previewPort.keep), if it is still open.
func (p *previews) setKeep(port int, keep bool) {
	p.update(func(m map[int]previewPort) {
		if _, ok := m[port]; ok {
			m[port] = previewPort{keep: keep}
		}
	})
}

// transport is the upstream transport for every preview: whatever the
// request's URL names, it connects to the loopback port it carries.
func (p *previews) transport() *http.Transport {
	return &http.Transport{
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			_, portStr, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			port, err := strconv.Atoi(portStr)
			if err != nil {
				return nil, err
			}
			return p.dial(ctx, port)
		},
		// The app is a dev server on this machine, gzip at most (the request
		// asks for no more), which the shim needs to read.
		DisableCompression:  true,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     30 * time.Second,
	}
}

// previewStatus is what POST /api/session/preview/{port} answers.
type previewStatus struct {
	// Listening is whether something answers on the port.
	Listening bool `json:"listening"`
	// Path is the preview's address below the session's path, with a trailing
	// slash: what a remote viewer frames.
	Path string `json:"path"`
	// Keep is whether the app is served below the preview's prefix
	// (previewPort.keep), so a viewer framing the port directly frames that
	// path of it.
	Keep bool `json:"keep"`
	// Prefix is $JUGGLER_PREVIEW_PREFIX, for a base path to start an app with.
	Prefix string `json:"prefix"`
}

// handleOpenPreview opens a port for previewing and says whether anything
// answers on it yet. A pin calls it as it mounts and again while it waits for
// a server to start, so it is idempotent. POST /api/session/preview/{port}.
func (s *Server) handleOpenPreview(w http.ResponseWriter, r *http.Request) {
	port, ok := previewPortOf(mux.Vars(r)["port"])
	if !ok {
		http.Error(w, "not a port", http.StatusBadRequest)
		return
	}
	s.previews.open(port)
	st := previewStatus{
		Path:   strings.TrimPrefix(previewRoute, "/") + s.previews.secret + "/" + strconv.Itoa(port) + "/",
		Prefix: s.previews.previewEnv(s.ProjectPath(), s.supervisor.Addr != "")[previewEnvVar],
	}
	ctx, cancel := context.WithTimeout(r.Context(), previewProbeTimeout)
	defer cancel()
	if keep, listening := s.previews.probe(ctx, port); listening {
		s.previews.setKeep(port, keep)
		st.Listening, st.Keep = true, keep
	}
	handlers.WriteJSON(w, r, http.StatusOK, st)
}

// handleClosePreview stops forwarding a port. DELETE /api/session/preview/{port}.
func (s *Server) handleClosePreview(w http.ResponseWriter, r *http.Request) {
	port, ok := previewPortOf(mux.Vars(r)["port"])
	if !ok {
		http.Error(w, "not a port", http.StatusBadRequest)
		return
	}
	s.previews.close(port)
	w.WriteHeader(http.StatusNoContent)
}

// probe reports whether something answers on port and, if it does, whether its
// app is served below the preview's prefix (previewPort.keep): it is when its
// root is anything but a success.
func (p *previews) probe(ctx context.Context, port int) (keep, listening bool) {
	conn, err := p.dial(ctx, port)
	if err != nil {
		return false, false
	}
	_ = conn.Close()
	client := &http.Client{
		Transport: p.transport(),
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+previewUpstreamHost(port)+"/", nil)
	if err != nil {
		return false, true
	}
	resp, err := client.Do(req)
	if err != nil {
		// It accepts connections and does not speak HTTP yet, or not in time:
		// listening, served at its root until it says otherwise.
		return false, true
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()
	return resp.StatusCode < 200 || resp.StatusCode > 299, true
}

// previewPortOf parses a port number a route was given.
func previewPortOf(s string) (int, bool) {
	port, err := strconv.Atoi(s)
	if err != nil || port < 1 || port > 65535 || strconv.Itoa(port) != s {
		return 0, false
	}
	return port, true
}

// previewUpstreamHost is the Host an app is asked under: localhost, which is
// the name every dev server admits (Vite's allowedHosts, webpack's).
func previewUpstreamHost(port int) string {
	return "localhost:" + strconv.Itoa(port)
}

// isPreviewRequest reports whether r is for a preview, which the router-wide
// CORS and cache headers leave alone: the preview sets its own.
func isPreviewRequest(r *http.Request) bool {
	return strings.HasPrefix(r.URL.Path, previewRoute)
}

// servePreview forwards a request for <session>/preview/<secret>/<port>/… to
// the app on that port (see the top of this file).
func (s *Server) servePreview(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, previewRoute)
	secret, rest, _ := strings.Cut(rest, "/")
	portStr, tail, hasTail := strings.Cut(rest, "/")
	port, ok := previewPortOf(portStr)
	if !ok || subtle.ConstantTimeCompare([]byte(secret), []byte(s.previews.secret)) != 1 {
		http.NotFound(w, r)
		return
	}
	state, open := s.previews.lookup(port)
	if !open {
		http.NotFound(w, r)
		return
	}
	// The DNS-rebinding defense every token-bearing route has (hostAllowed):
	// a rebound page is same-origin to the browser, and only its Host gives it
	// away.
	if !s.hostAllowed(r) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	// Where the viewer sees this preview: below the session's own path.
	mount := requestBasePath(r) + previewRoute + secret + "/" + portStr
	if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
		answerPreviewPreflight(w, r)
		return
	}
	upstreamPath := "/" + tail
	if !hasTail {
		upstreamPath = ""
	}
	if state.keep {
		upstreamPath = mount + upstreamPath
	} else if upstreamPath == "" {
		upstreamPath = "/"
	}

	proxy := &httputil.ReverseProxy{
		Transport: s.previews.upstream,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme = "http"
			pr.Out.URL.Host = previewUpstreamHost(port)
			pr.Out.URL.Path = upstreamPath
			pr.Out.URL.RawPath = ""
			q := pr.Out.URL.Query()
			if q.Has("token") {
				q.Del("token")
				pr.Out.URL.RawQuery = q.Encode()
			}
			pr.Out.Host = previewUpstreamHost(port)
			scrubPreviewRequest(pr.Out.Header)
		},
		ModifyResponse: func(resp *http.Response) error {
			return shapePreviewResponse(resp, mount, port, state.keep)
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			w.Header().Set("Content-Security-Policy", previewSandbox)
			http.Error(w, fmt.Sprintf("Nothing answered on port %d: %v", port, previewDialError(err)), http.StatusBadGateway)
		},
		FlushInterval: -1,
	}
	proxy.ServeHTTP(w, r)
}

// previewDialError is err without the proxy's own wrapping, for the page.
func previewDialError(err error) error {
	var op *net.OpError
	if errors.As(err, &op) {
		return op.Err
	}
	return err
}

// scrubPreviewRequest removes from a request bound for a previewed app what is
// this server's or the browser's business rather than the app's: Juggler's
// own credentials and ingress tags, which the app must never see, and the
// origin and fetch metadata, which say "null" and "cross-site" only because
// the app is framed sandboxed, and which dev servers refuse as an attack.
func scrubPreviewRequest(h http.Header) {
	for _, name := range []string{
		"X-Juggler-Token", "Cookie", "Referer", "Origin",
		"Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest", "Sec-Fetch-User",
		ingress.Header, ingress.KindHeader, ingress.AddrHeader, ingress.UserHeader,
		basepath.Header, basepath.MachineHeader,
		"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto",
	} {
		h.Del(name)
	}
	// What previewShim's rewrite can read.
	if h.Get("Accept-Encoding") != "" {
		h.Set("Accept-Encoding", "gzip")
	}
}

// answerPreviewPreflight answers a CORS preflight from the previewed app
// itself, admitting what it asks for: the app is framed without an origin, so
// even its same-app requests with a custom header are preflighted, and a dev
// server has no reason to know how.
func answerPreviewPreflight(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", r.Header.Get("Access-Control-Request-Method"))
	if hdrs := r.Header.Get("Access-Control-Request-Headers"); hdrs != "" {
		h.Set("Access-Control-Allow-Headers", hdrs)
	}
	h.Set("Access-Control-Max-Age", "600")
	h.Set("Content-Security-Policy", previewSandbox)
	w.WriteHeader(http.StatusNoContent)
}

// shapePreviewResponse fits an app's response to being served at mount: open
// to the app's own origin-less requests, sandboxed, telling no third party the
// preview's address, with its redirects below the mount, and its pages
// carrying previewShim.
func shapePreviewResponse(resp *http.Response, mount string, port int, keep bool) error {
	h := resp.Header
	h.Set("Access-Control-Allow-Origin", "*")
	h.Del("Access-Control-Allow-Credentials")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	h.Add("Content-Security-Policy", previewSandbox)
	h.Set("Referrer-Policy", "no-referrer")
	if loc := h.Get("Location"); loc != "" {
		h.Set("Location", previewLocation(loc, mount, port, keep))
	}
	if resp.StatusCode == http.StatusSwitchingProtocols {
		return nil
	}
	if !strings.HasPrefix(strings.ToLower(h.Get("Content-Type")), "text/html") {
		return nil
	}
	return injectPreviewShim(resp)
}

// previewLocation is where a redirect from the app sends the viewer: the same
// place below mount. A path the app served below its base (keep) already
// includes the mount; one at its root is put below it. A redirect to anywhere
// but the app itself is left alone.
func previewLocation(loc, mount string, port int, keep bool) string {
	u, err := url.Parse(loc)
	if err != nil {
		return loc
	}
	if u.IsAbs() || u.Host != "" {
		if !isPreviewUpstream(u.Host, port) {
			return loc
		}
		u.Scheme, u.Host = "", ""
	}
	if !strings.HasPrefix(u.Path, "/") {
		return u.String()
	}
	if !keep {
		u.Path = mount + u.Path
		u.RawPath = ""
	}
	return u.String()
}

// isPreviewUpstream reports whether host names the previewed app itself.
func isPreviewUpstream(host string, port int) bool {
	h, p, err := net.SplitHostPort(host)
	if err != nil || p != strconv.Itoa(port) {
		return false
	}
	switch h {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	return false
}

// injectPreviewShim puts previewShim at the start of an HTML response, ahead
// of anything of the app's that could reach for the storage it replaces.
func injectPreviewShim(resp *http.Response) error {
	body := resp.Body
	if resp.ContentLength > previewMaxHTML {
		return nil
	}
	var reader io.Reader = body
	gzipped := strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip")
	if gzipped {
		gz, err := gzip.NewReader(body)
		if err != nil {
			return err
		}
		reader = gz
	} else if enc := resp.Header.Get("Content-Encoding"); enc != "" && !strings.EqualFold(enc, "identity") {
		return nil
	}
	page, err := io.ReadAll(io.LimitReader(reader, previewMaxHTML+1))
	_ = body.Close()
	if err != nil {
		return err
	}
	if len(page) > previewMaxHTML {
		return fmt.Errorf("preview page larger than %d bytes", previewMaxHTML)
	}
	out := make([]byte, 0, len(previewShim)+len(page))
	out = append(out, previewShim...)
	out = append(out, page...)
	resp.Body = io.NopCloser(bytes.NewReader(out))
	resp.ContentLength = int64(len(out))
	resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("ETag")
	return nil
}

// previewShim gives a previewed page in-memory stand-ins for document.cookie,
// localStorage and sessionStorage, which throw in a sandboxed frame. It
// replaces only what throws, so a page that has them (a tab of its own on a
// browser that allows them) keeps the real ones. Nothing persists: a reload
// starts the app afresh, as a private window would. It carries
// previewNavScript too, which tells the pin where the page has got to.
const previewShim = `<script>(()=>{const mk=()=>{const m=new Map();return{getItem:k=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v))},removeItem:k=>{m.delete(String(k))},clear:()=>{m.clear()},key:i=>[...m.keys()][i]??null,get length(){return m.size}}};` +
	`for(const n of['localStorage','sessionStorage']){try{void window[n]}catch{Object.defineProperty(window,n,{value:mk(),configurable:true})}}` +
	`let jar=new Map();try{void document.cookie}catch{Object.defineProperty(Document.prototype,'cookie',{configurable:true,get(){return[...jar].map(([k,v])=>k+'='+v).join('; ')},set(c){const kv=String(c).split(';')[0];const i=kv.indexOf('=');if(i<0)return;const k=kv.slice(0,i).trim();if(/max-age=0|expires=thu, 01 jan 1970/i.test(c))jar.delete(k);else jar.set(k,kv.slice(i+1))}})}})();` +
	previewNavScript + `</script>`

// previewNavScript lets the Web preview pin follow a previewed page and move it
// back and forward. It speaks only in the pin's own frame — the one named
// "juggler-preview" — and not in frames the app opens inside it.
//
//   - It tells the pin the page's path whenever it changes: on loading, on
//     pushState and replaceState (marked replace, which renames the pin's
//     entry rather than adding one), and on popstate and hashchange.
//   - Asked by the pin to traverse to a path, it goes there by the frame's own
//     history when the entry that far away is that path — so a single-page
//     app keeps its state — and otherwise loads it in place, with no new entry.
//
// It never reads anything the pin sends but a path on this same origin.
const previewNavScript = `(()=>{if(window.name!=='juggler-preview'||window.parent===window)return;` +
	`const here=()=>location.pathname+location.search+location.hash;let last='';` +
	`const tell=(replace)=>{const h=here();if(h===last)return;last=h;parent.postMessage({type:'juggler-preview:location',href:h,replace:!!replace},'*')};` +
	`for(const k of['pushState','replaceState']){const f=history[k];history[k]=function(...a){const r=f.apply(this,a);tell(k==='replaceState');return r}}` +
	`addEventListener('popstate',()=>tell());addEventListener('hashchange',()=>tell());` +
	`addEventListener('message',e=>{const d=e.data;if(e.source!==parent||!d||d.type!=='juggler-preview:traverse'||typeof d.href!=='string'||!/^\/(?![/\\])/.test(d.href))return;` +
	`try{const n=window.navigation,cur=n&&n.currentEntry,to=cur&&n.entries()[cur.index+(d.delta|0)];if(to){const u=new URL(to.url);if(u.pathname+u.search+u.hash===d.href){n.traverseTo(to.key);return}}}catch{}` +
	`location.replace(d.href)});tell()})();`

// setupPreviewRoutes registers the web previews: the pin's open and close
// (token-gated, under /api), and the previews themselves, which carry their
// own secret (see the top of this file).
func (s *Server) setupPreviewRoutes() {
	api := s.router.PathPrefix("/api").Subrouter()
	api.HandleFunc("/session/preview/{port}", s.handleOpenPreview).Methods("POST")
	api.HandleFunc("/session/preview/{port}", s.handleClosePreview).Methods("DELETE")
	s.router.PathPrefix(previewRoute).HandlerFunc(s.servePreview)
	ops.SetSessionEnv(s.previews.previewEnv(s.ProjectPath(), s.supervisor.Addr != ""))
}
