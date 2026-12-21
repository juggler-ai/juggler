//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"

	"juggler/internal/basepath"
	"juggler/internal/ingress"
	"juggler/internal/projectlink"
)

// newPreviewTestServer is a server with the router-wide middleware a preview
// passes through, its routes, and nothing else.
func newPreviewTestServer(t *testing.T) *Server {
	t.Helper()
	s := &Server{router: mux.NewRouter(), apiToken: testAPIToken, previews: newPreviews()}
	s.router.Use(s.apiAuthMiddleware)
	api := s.router.PathPrefix("/api").Subrouter()
	api.HandleFunc("/session/preview/{port}", s.handleOpenPreview).Methods("POST")
	api.HandleFunc("/session/preview/{port}", s.handleClosePreview).Methods("DELETE")
	s.router.PathPrefix(previewRoute).HandlerFunc(s.servePreview)
	s.router.Use(corsMiddleware)
	s.router.Use(s.cacheControlMiddleware)
	return s
}

// previewUpstream is an app on a loopback port: root answers rootStatus, and
// every request is recorded.
type previewUpstream struct {
	srv  *httptest.Server
	port int
	// reqs receives every request the app is sent.
	reqs chan *http.Request
	seen []*http.Request
}

func newPreviewUpstream(t *testing.T, rootStatus int, handler http.HandlerFunc) *previewUpstream {
	t.Helper()
	u := &previewUpstream{reqs: make(chan *http.Request, 64)}
	u.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u.reqs <- r.Clone(r.Context())
		if r.URL.Path == "/" && rootStatus != http.StatusOK {
			if rootStatus/100 == 3 {
				w.Header().Set("Location", "/base/")
			}
			w.WriteHeader(rootStatus)
			return
		}
		if handler != nil {
			handler(w, r)
			return
		}
		_, _ = io.WriteString(w, "app:"+r.URL.Path)
	}))
	t.Cleanup(u.srv.Close)
	_, p, _ := net.SplitHostPort(u.srv.Listener.Addr().String())
	u.port, _ = strconv.Atoi(p)
	return u
}

// drain collects what the app has been sent so far. Every request a test
// makes has been answered before it asks, so nothing is still in flight.
func (u *previewUpstream) drain() {
	for {
		select {
		case r := <-u.reqs:
			u.seen = append(u.seen, r)
		default:
			return
		}
	}
}

func (u *previewUpstream) last(t *testing.T) *http.Request {
	t.Helper()
	u.drain()
	if len(u.seen) == 0 {
		t.Fatal("upstream saw no request")
	}
	return u.seen[len(u.seen)-1]
}

func (u *previewUpstream) count() int {
	u.drain()
	return len(u.seen)
}

// openPreview opens port the way the pin does, and returns what it answered.
func openPreview(t *testing.T, s *Server, port int) previewStatus {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/session/preview/"+strconv.Itoa(port), nil)
	req.Host = "localhost"
	req.Header.Set("X-Juggler-Token", testAPIToken)
	rec := httptest.NewRecorder()
	s.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("open preview: code=%d body=%s", rec.Code, rec.Body)
	}
	var st previewStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("open preview: %v", err)
	}
	return st
}

func previewGet(s *Server, path string, mod func(*http.Request)) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Host = "localhost"
	if mod != nil {
		mod(req)
	}
	rec := httptest.NewRecorder()
	s.router.ServeHTTP(rec, req)
	return rec
}

func previewPath(s *Server, port int, rest string) string {
	return previewRoute + s.previews.secret + "/" + strconv.Itoa(port) + rest
}

// The secret and the opened set are the whole of what keeps a preview from
// every other web page and every other loopback service: a port no pin opened,
// or the right port under any other secret, is a 404 that reaches nothing.
func TestPreviewForwardsOnlyOpenedPortsUnderTheSecret(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, nil)

	if rec := previewGet(s, previewPath(s, up.port, "/"), nil); rec.Code != http.StatusNotFound {
		t.Fatalf("unopened port: code=%d, want 404", rec.Code)
	}
	if n := up.count(); n != 0 {
		t.Fatalf("unopened port reached the app %d times", n)
	}

	st := openPreview(t, s, up.port)
	if !st.Listening {
		t.Fatal("open preview: a listening port reported not listening")
	}
	if want := "preview/" + s.previews.secret + "/" + strconv.Itoa(up.port) + "/"; st.Path != want {
		t.Fatalf("open preview: path=%q, want %q", st.Path, want)
	}

	if rec := previewGet(s, previewRoute+"not-the-secret/"+strconv.Itoa(up.port)+"/x", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("wrong secret: code=%d, want 404", rec.Code)
	}
	rec := previewGet(s, previewPath(s, up.port, "/x"), nil)
	if rec.Code != http.StatusOK || rec.Body.String() != "app:/x" {
		t.Fatalf("opened port: code=%d body=%q, want the app's /x", rec.Code, rec.Body)
	}

	del := httptest.NewRequest(http.MethodDelete, "/api/session/preview/"+strconv.Itoa(up.port), nil)
	del.Host = "localhost"
	del.Header.Set("X-Juggler-Token", testAPIToken)
	s.router.ServeHTTP(httptest.NewRecorder(), del)
	if rec := previewGet(s, previewPath(s, up.port, "/x"), nil); rec.Code != http.StatusNotFound {
		t.Fatalf("closed port: code=%d, want 404", rec.Code)
	}
}

// TestAPreviewPathWithoutItsSecretGetsNothing: the machine server lets a
// preview's requests from a remote caller through with no credential, cookie-
// less as a sandboxed frame's are, so the preview's secret is all that stands
// before the app. A caller the supervisor vouches for as remote, named by no
// credential, reaches an opened port under the secret and nothing else: under
// any other secret, or a port not opened, it is a 404 the app never sees.
func TestAPreviewPathWithoutItsSecretGetsNothing(t *testing.T) {
	s := newPreviewTestServer(t)
	s.ingressSecret = "supervisor-secret"
	s.router.Use(s.supervisorIngressMiddleware)
	up := newPreviewUpstream(t, http.StatusOK, nil)
	closed := newPreviewUpstream(t, http.StatusOK, nil)
	openPreview(t, s, up.port)
	// Opening probes the port; what counts is what reaches the app after.
	probes := up.count() + closed.count()
	remote := func(r *http.Request) {
		r.RemoteAddr = "127.0.0.1:40000"
		r.Header.Set(ingress.Header, "supervisor-secret")
		r.Header.Set(ingress.KindHeader, "lan")
		r.Header.Set(ingress.AddrHeader, "192.168.1.20:54321")
		r.Header.Set("Origin", "null")
	}
	for _, path := range []string{
		previewRoute + "not-the-secret/" + strconv.Itoa(up.port) + "/x",
		previewRoute + strconv.Itoa(up.port) + "/x",
		previewPath(s, closed.port, "/x"),
	} {
		if rec := previewGet(s, path, remote); rec.Code != http.StatusNotFound {
			t.Errorf("%s from a remote caller: %d, want 404", path, rec.Code)
		}
	}
	if n := up.count() + closed.count() - probes; n != 0 {
		t.Fatalf("a remote caller without the secret reached an app %d times", n)
	}
	if rec := previewGet(s, previewPath(s, up.port, "/x"), remote); rec.Code != http.StatusOK || rec.Body.String() != "app:/x" {
		t.Errorf("under the secret, from a remote caller: %d %q; want the app's /x", rec.Code, rec.Body)
	}
}

// Opening a preview is the token-gated half: a page without the token cannot
// add a port to the forwarded set.
func TestPreviewOpenNeedsTheToken(t *testing.T) {
	s := newPreviewTestServer(t)
	req := httptest.NewRequest(http.MethodPost, "/api/session/preview/5173", nil)
	req.Host = "localhost"
	rec := httptest.NewRecorder()
	s.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("untokened open: code=%d, want 401", rec.Code)
	}
	if _, open := s.previews.lookup(5173); open {
		t.Fatal("an untokened open opened the port")
	}
}

// The app is told nothing of Juggler's: not its token, however it was
// carried, not the ingress tags that vouch for a remote caller, and not the
// origin and fetch metadata that dev servers refuse as cross-site. It is asked
// under the name every dev server admits.
func TestPreviewRequestCarriesNothingOfJugglers(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, nil)
	openPreview(t, s, up.port)

	previewGet(s, previewPath(s, up.port, "/page?token="+testAPIToken+"&a=1"), func(r *http.Request) {
		r.Header.Set("X-Juggler-Token", testAPIToken)
		r.Header.Set("Cookie", "c=1")
		r.Header.Set("Origin", "null")
		r.Header.Set("Referer", "http://localhost/p/k/")
		r.Header.Set("Sec-Fetch-Site", "cross-site")
		r.Header.Set("Sec-Fetch-Mode", "cors")
		r.Header.Set(ingress.Header, "secret")
		r.Header.Set(ingress.KindHeader, "lan")
		r.Header.Set(basepath.Header, "/p/k")
		r.Header.Set("Accept-Encoding", "gzip, deflate, br, zstd")
	})
	got := up.last(t)
	for _, name := range []string{"X-Juggler-Token", "Cookie", "Origin", "Referer", "Sec-Fetch-Site", "Sec-Fetch-Mode", ingress.Header, ingress.KindHeader, basepath.Header} {
		if v := got.Header.Get(name); v != "" {
			t.Errorf("app was sent %s: %q", name, v)
		}
	}
	if strings.Contains(got.URL.RawQuery, testAPIToken) || got.URL.Query().Get("a") != "1" {
		t.Errorf("app's query = %q, want a=1 and no token", got.URL.RawQuery)
	}
	if want := "localhost:" + strconv.Itoa(up.port); got.Host != want {
		t.Errorf("app was asked as Host %q, want %q", got.Host, want)
	}
	if enc := got.Header.Get("Accept-Encoding"); enc != "gzip" {
		t.Errorf("app was offered %q, want gzip alone (what the shim can read)", enc)
	}
}

// Every response — the app's, the app's own errors, and the proxy's when the
// app is gone — is sandboxed, so a preview in a tab of its own is as contained
// as the framed one; and is readable by the app's own origin-less requests.
func TestPreviewResponsesAreSandboxed(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/missing" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Security-Policy", "default-src 'self'")
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		_, _ = io.WriteString(w, "ok")
	})
	openPreview(t, s, up.port)

	check := func(name string, rec *httptest.ResponseRecorder) {
		t.Helper()
		csp := rec.Header().Values("Content-Security-Policy")
		if !slices.Contains(csp, previewSandbox) {
			t.Errorf("%s: CSP %q lacks %q", name, csp, previewSandbox)
		}
		if rec.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Errorf("%s: credentials allowed", name)
		}
		if cc := rec.Header().Get("Cache-Control"); strings.Contains(cc, "max-age=3600") {
			t.Errorf("%s: given the static assets' caching %q", name, cc)
		}
	}
	ok := previewGet(s, previewPath(s, up.port, "/"), nil)
	check("app page", ok)
	if !slices.Contains(ok.Header().Values("Content-Security-Policy"), "default-src 'self'") {
		t.Error("app page: the app's own CSP was dropped")
	}
	if ok.Header().Get("Access-Control-Allow-Origin") != "*" || ok.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Errorf("app page: ACAO=%q Referrer-Policy=%q", ok.Header().Get("Access-Control-Allow-Origin"), ok.Header().Get("Referrer-Policy"))
	}
	check("app 404", previewGet(s, previewPath(s, up.port, "/missing"), nil))

	up.srv.Close()
	gone := previewGet(s, previewPath(s, up.port, "/"), nil)
	if gone.Code != http.StatusBadGateway {
		t.Fatalf("app gone: code=%d, want 502", gone.Code)
	}
	check("app gone", gone)
}

// An app that serves its root is served at its root; one that redirects or
// refuses its root was started with a base path — the preview's — and is
// forwarded the whole path it was told.
func TestPreviewServesAnAppAtItsRootOrBelowItsBase(t *testing.T) {
	for _, c := range []struct {
		name       string
		rootStatus int
		want       func(mount string) string
	}{
		{"root served: prefix stripped", http.StatusOK, func(string) string { return "/a/b" }},
		{"root redirected: prefix kept", http.StatusFound, func(m string) string { return m + "/a/b" }},
		{"root refused: prefix kept", http.StatusNotFound, func(m string) string { return m + "/a/b" }},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := newPreviewTestServer(t)
			up := newPreviewUpstream(t, c.rootStatus, nil)
			st := openPreview(t, s, up.port)
			if st.Keep != (c.rootStatus != http.StatusOK) {
				t.Fatalf("keep=%v for a root answering %d", st.Keep, c.rootStatus)
			}
			previewGet(s, previewPath(s, up.port, "/a/b"), func(r *http.Request) {
				r.Header.Set(basepath.Header, "/p/proj-1234abcd")
			})
			mount := "/p/proj-1234abcd" + previewPath(s, up.port, "")
			if got, want := up.last(t).URL.Path, c.want(mount); got != want {
				t.Fatalf("app was asked for %q, want %q", got, want)
			}
		})
	}
}

// The shim goes into the app's pages, compressed or not, and nothing else.
func TestPreviewShimsPagesOnly(t *testing.T) {
	const page = "<!doctype html><title>x</title>"
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/page":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, page)
		case "/gz":
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("Content-Encoding", "gzip")
			gz := gzip.NewWriter(w)
			_, _ = io.WriteString(gz, page)
			_ = gz.Close()
		default:
			w.Header().Set("Content-Type", "text/javascript")
			_, _ = io.WriteString(w, "export {}")
		}
	})
	openPreview(t, s, up.port)

	for _, p := range []string{"/page", "/gz"} {
		rec := previewGet(s, previewPath(s, up.port, p), nil)
		got := rec.Body.String()
		if !strings.HasPrefix(got, "<!doctype html><script data-juggler-preview=") || !strings.Contains(got, previewShimJS) ||
			!strings.HasSuffix(got, "</script><title>x</title>") {
			t.Errorf("%s: body = %.80q…, want the page with the shim after its doctype", p, got)
		}
		if rec.Header().Get("Content-Encoding") != "" {
			t.Errorf("%s: still marked %q", p, rec.Header().Get("Content-Encoding"))
		}
	}
	if got := previewGet(s, previewPath(s, up.port, "/app.js"), nil).Body.String(); got != "export {}" {
		t.Errorf("script = %q, want it untouched", got)
	}
}

// rootAppPage is a page of an app served at the root of its port, linking to
// its own pages and assets every way a page can. PORT is the app's port.
const rootAppPage = `<!DOCTYPE html>
<html><head>
<base href="/">
<link rel="stylesheet" href="/assets/site.css">
<link rel="preload" as="image" imagesrcset="/i-1x.png 1x, /i-2x.png 2x">
<meta http-equiv="refresh" content="5; url=/later">
<style>body{background:url(/bg.png)} @import "/more.css";</style>
<script type="module" src="/src/main.js"></script>
<script>const inScript = "/in-script";</script>
</head><body>
<a href="/about-us">About</a> <a href="docs/x">rel</a> <a href="//cdn.example/x">cdn</a>
<a href="https://example.com/">ext</a> <a href="http://localhost:PORT/abs?q=1">abs</a>
<img src="/a.png" srcset="/a-1x.png 1x, /a-2x.png 2x, data:image/png;base64,AA,AA 3x" style="background-image:url('/s.png')">
<form action="/submit"><button formaction="/other">go</button></form>
<video poster="/p.jpg"><source src="/v.mp4"></video>
<object data="/o.svg"></object>
<svg><use xlink:href="/sprite.svg#i"></use></svg>
<a href="/q?a=1&amp;b=2">amp</a>
</body></html>`

// A page of an app served at the root of its port is read by the viewer below
// the preview's mount, where its links to its own root would leave the app
// for Juggler's: each is put below the mount — in the page, its styles and
// its stylesheets, compressed or not — while a link anywhere else, a relative
// one, and a script's text are left as they are. An app started with the
// preview's base path writes its links below the mount itself, and is left
// alone.
func TestPreviewKeepsARootAppsLinksBelowItsMount(t *testing.T) {
	for _, keep := range []bool{false, true} {
		t.Run(map[bool]string{false: "served at its root", true: "served below its base"}[keep], func(t *testing.T) {
			s := newPreviewTestServer(t)
			var port string
			rootStatus := http.StatusOK
			if keep {
				rootStatus = http.StatusNotFound
			}
			up := newPreviewUpstream(t, rootStatus, func(w http.ResponseWriter, r *http.Request) {
				page := strings.ReplaceAll(rootAppPage, "PORT", port)
				switch path.Base(r.URL.Path) {
				case "page":
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					_, _ = io.WriteString(w, page)
				case "gz":
					w.Header().Set("Content-Type", "text/html")
					w.Header().Set("Content-Encoding", "gzip")
					gz := gzip.NewWriter(w)
					_, _ = io.WriteString(gz, page)
					_ = gz.Close()
				case "site.css":
					w.Header().Set("Content-Type", "text/css")
					_, _ = io.WriteString(w, `@import url("/fonts.css"); .a{background:url( '/x.png' )} .b{background:url(rel.png)}`)
				}
			})
			port = strconv.Itoa(up.port)
			openPreview(t, s, up.port)
			mount := "/p/proj-1234abcd" + previewPath(s, up.port, "")
			get := func(rest string) string {
				if keep {
					rest = mount + rest
				}
				rec := previewGet(s, previewPath(s, up.port, rest), func(r *http.Request) {
					r.Header.Set(basepath.Header, "/p/proj-1234abcd")
				})
				if rec.Code != http.StatusOK {
					t.Fatalf("%s: code=%d", rest, rec.Code)
				}
				return rec.Body.String()
			}
			m := mount
			if keep {
				m = ""
			}
			for _, p := range []string{"/page", "/gz"} {
				body := get(p)
				var missing []string
				for _, want := range []string{
					`<base href="` + m + `/">`,
					`href="` + m + `/assets/site.css"`,
					`imagesrcset="` + m + `/i-1x.png 1x, ` + m + `/i-2x.png 2x"`,
					`content="5; url=` + m + `/later"`,
					`url(` + m + `/bg.png)`, `@import "` + m + `/more.css"`,
					`src="` + m + `/src/main.js"`,
					`const inScript = "/in-script";`,
					`href="` + m + `/about-us"`, `href="docs/x"`, `href="//cdn.example/x"`, `href="https://example.com/"`,
					`src="` + m + `/a.png"`,
					`srcset="` + m + `/a-1x.png 1x, ` + m + `/a-2x.png 2x, data:image/png;base64,AA,AA 3x"`,
					`url(&#39;` + m + `/s.png&#39;)`,
					`action="` + m + `/submit"`, `formaction="` + m + `/other"`,
					`poster="` + m + `/p.jpg"`, `src="` + m + `/v.mp4"`, `data="` + m + `/o.svg"`,
					`xlink:href="` + m + `/sprite.svg#i"`,
					`href="` + m + `/q?a=1&amp;b=2"`,
				} {
					if keep && strings.Contains(want, "&#39;") {
						want = `url('/s.png')` // an untouched tag keeps its own quoting
					}
					if !strings.Contains(body, want) {
						missing = append(missing, want)
					}
				}
				abs := `href="http://localhost:` + port + `/abs?q=1"`
				if !keep {
					abs = `href="` + m + `/abs?q=1"`
				}
				if !strings.Contains(body, abs) {
					missing = append(missing, abs)
				}
				if len(missing) > 0 {
					t.Errorf("%s: missing\n  %s\nfrom\n%s", p, strings.Join(missing, "\n  "), body)
				}
			}
			css := get("/assets/site.css")
			if want := `@import url("` + m + `/fonts.css"); .a{background:url( '` + m + `/x.png' )} .b{background:url(rel.png)}`; css != want {
				t.Errorf("stylesheet = %q, want %q", css, want)
			}
		})
	}
}

// A root app's modules import each other by their paths from its root, which
// only an import map can put below the mount: the page is given one mapping
// the root there, unless it has its own, which is given the mapping instead,
// so the page never has two (which a browser may refuse).
func TestPreviewMapsARootAppsModulesBelowItsMount(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		if r.URL.Path == "/own" {
			_, _ = io.WriteString(w, `<!doctype html><script type="importmap">{"imports":{"react":"/node_modules/react.js","lit/":"https://cdn.example/lit/"},"scopes":{"/vendor/":{"a":"/vendor/a.js"}}}</script><script type="module">import "react"</script>`)
			return
		}
		_, _ = io.WriteString(w, `<!doctype html><script type="module">import "/src/main.js"</script>`)
	})
	openPreview(t, s, up.port)
	mount := previewPath(s, up.port, "")

	maps := func(body string) []map[string]any {
		var out []map[string]any
		for _, m := range regexp.MustCompile(`(?s)<script type="importmap">(.*?)</script>`).FindAllStringSubmatch(body, -1) {
			var v map[string]any
			if err := json.Unmarshal([]byte(m[1]), &v); err != nil {
				t.Fatalf("import map %q: %v", m[1], err)
			}
			out = append(out, v)
		}
		return out
	}
	root := map[string]any{"/": mount + "/", mount + "/": mount + "/"}

	got := maps(previewGet(s, previewPath(s, up.port, "/page"), nil).Body.String())
	if len(got) != 1 || !reflect.DeepEqual(got[0], map[string]any{"imports": root}) {
		t.Errorf("page without a map: maps %v, want one of %v", got, root)
	}

	got = maps(previewGet(s, previewPath(s, up.port, "/own"), nil).Body.String())
	want := map[string]any{
		"imports": map[string]any{"react": mount + "/node_modules/react.js", "lit/": "https://cdn.example/lit/", "/": mount + "/", mount + "/": mount + "/"},
		"scopes":  map[string]any{mount + "/vendor/": map[string]any{"a": mount + "/vendor/a.js"}},
	}
	if len(got) != 1 || !reflect.DeepEqual(got[0], want) {
		t.Errorf("page with its own map: maps %v, want only %v", got, want)
	}
}

// Anything ahead of the doctype puts a page in quirks mode, so the shim
// follows the doctype, and whatever comments come before it.
func TestPreviewShimFollowsTheDoctype(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "\ufeff<!-- built -->\n<!DOCTYPE html><title>x</title>")
	})
	openPreview(t, s, up.port)
	body := previewGet(s, previewPath(s, up.port, "/page"), nil).Body.String()
	if !strings.HasPrefix(body, "\ufeff<!-- built -->\n<!DOCTYPE html><script") || !strings.HasSuffix(body, "</script><title>x</title>") {
		t.Errorf("page = %q, want the shim right after its doctype", body)
	}
}

// A preflight from the app is answered here, admitting what it asks: a dev
// server has no reason to know how, and the app's own requests need it.
func TestPreviewAnswersTheAppsPreflights(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, nil)
	openPreview(t, s, up.port)
	before := up.count()

	req := httptest.NewRequest(http.MethodOptions, previewPath(s, up.port, "/data"), nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "null")
	req.Header.Set("Access-Control-Request-Method", "POST")
	req.Header.Set("Access-Control-Request-Headers", "rsc, next-router-state-tree")
	rec := httptest.NewRecorder()
	s.router.ServeHTTP(rec, req)
	h := rec.Header()
	if rec.Code != http.StatusNoContent || h.Get("Access-Control-Allow-Origin") != "*" ||
		h.Get("Access-Control-Allow-Methods") != "POST" || h.Get("Access-Control-Allow-Headers") != "rsc, next-router-state-tree" {
		t.Fatalf("preflight: code=%d headers=%v", rec.Code, h)
	}
	if up.count() != before {
		t.Fatal("preflight was forwarded to the app")
	}
}

// A page on attacker.example rebound to 127.0.0.1 is same-origin to the
// browser; its Host is what gives it away, as on every token-bearing route.
func TestPreviewRefusesARebindingHost(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, nil)
	openPreview(t, s, up.port)
	rec := previewGet(s, previewPath(s, up.port, "/"), func(r *http.Request) { r.Host = "attacker.example" })
	if rec.Code != http.StatusForbidden {
		t.Fatalf("rebinding Host: code=%d, want 403", rec.Code)
	}
}

// The dev server's live reload is a WebSocket, which must come through.
func TestPreviewCarriesTheAppsWebSocket(t *testing.T) {
	s := newPreviewTestServer(t)
	up := newPreviewUpstream(t, http.StatusOK, func(w http.ResponseWriter, r *http.Request) {
		c, err := (&websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		_, m, err := c.ReadMessage()
		if err == nil {
			_ = c.WriteMessage(websocket.TextMessage, append([]byte("echo:"), m...))
		}
	})
	openPreview(t, s, up.port)
	front := httptest.NewServer(s.router)
	defer front.Close()
	u, _ := url.Parse(front.URL)
	hdr := http.Header{"Origin": {"null"}}
	conn, resp, err := websocket.DefaultDialer.Dial("ws://localhost:"+u.Port()+previewPath(s, up.port, "/hmr"), hdr)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	if err := conn.WriteMessage(websocket.TextMessage, []byte("hi")); err != nil {
		t.Fatal(err)
	}
	_, m, err := conn.ReadMessage()
	if err != nil || string(m) != "echo:hi" {
		t.Fatalf("read = %q, %v; want echo:hi", m, err)
	}
}

func TestPreviewLocation(t *testing.T) {
	const mount = "/p/k/preview/S/5173"
	for _, c := range []struct {
		loc  string
		keep bool
		want string
	}{
		{"/login?next=/", false, mount + "/login?next=/"},
		{"http://localhost:5173/login", false, mount + "/login"},
		{"http://127.0.0.1:5173" + mount + "/x", true, mount + "/x"},
		{mount + "/x", true, mount + "/x"},
		{"https://accounts.example/auth", false, "https://accounts.example/auth"},
		{"http://localhost:9999/elsewhere", false, "http://localhost:9999/elsewhere"},
		{"relative/page", false, "relative/page"},
	} {
		if got := previewLocation(c.loc, mount, 5173, c.keep); got != c.want {
			t.Errorf("previewLocation(%q, keep=%v) = %q, want %q", c.loc, c.keep, got, c.want)
		}
	}
}

// Only a URL naming the app's own root is put below the mount: never one that
// names another host however it is spelled ("//", "/\" — which a browser reads
// as "//"), a relative one, one already below the mount, or something that is
// not a web URL at all.
func TestPreviewURLBelow(t *testing.T) {
	const mount = "/p/k/preview/S/5173"
	for _, c := range []struct{ in, want string }{
		{"/", mount + "/"},
		{"/a/b?c=1#d", mount + "/a/b?c=1#d"},
		{"  /padded ", mount + "/padded"},
		{"http://localhost:5173", mount + "/"},
		{"HTTP://[::1]:5173/x#y", mount + "/x#y"},
		{"http://localhost:5173" + mount + "/x", mount + "/x"},
		{mount, mount},
		{mount + "?q", mount + "?q"},
		{mount + "x", mount + mount + "x"},
		{"//cdn.example/x", "//cdn.example/x"},
		{`/\cdn.example/x`, `/\cdn.example/x`},
		{"relative", "relative"},
		{"../up", "../up"},
		{"#top", "#top"},
		{"", ""},
		{"https://example.com/x", "https://example.com/x"},
		{"http://localhost:9999/x", "http://localhost:9999/x"},
		{"data:text/plain,/x", "data:text/plain,/x"},
		{"javascript:void('/x')", "javascript:void('/x')"},
		{"mailto:a@example.com", "mailto:a@example.com"},
	} {
		if got := previewURLBelow(c.in, mount, 5173); got != c.want {
			t.Errorf("previewURLBelow(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// $JUGGLER_PREVIEW_PREFIX is the address a viewer sees: below the project's
// link for a session a machine server spawned, at the root otherwise.
func TestPreviewEnvNamesTheViewersAddress(t *testing.T) {
	p := newPreviews()
	if got, want := p.previewEnv("/src/my app", true)[previewEnvVar], projectlink.Prefix("/src/my app")+"/preview/"+p.secret; got != want {
		t.Errorf("supervised: %q, want %q", got, want)
	}
	if got, want := p.previewEnv("/src/my app", false)[previewEnvVar], "/preview/"+p.secret; got != want {
		t.Errorf("standalone: %q, want %q", got, want)
	}
	if len(p.secret) < 32 || newPreviews().secret == p.secret {
		t.Errorf("secret %q is not a fresh random one", p.secret)
	}
}
