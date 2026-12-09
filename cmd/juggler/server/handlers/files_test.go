//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// newFilesTestAPI builds a FilesAPI rooted at a temp project containing a text
// file, a nested file, and a directory, plus a secret file OUTSIDE the project
// that traversal attempts target.
func newFilesTestAPI(t *testing.T) (*FilesAPI, string, string) {
	t.Helper()
	base := t.TempDir()
	project := filepath.Join(base, "project")
	if err := os.MkdirAll(filepath.Join(project, "src"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(project, "a.txt"), []byte("hello world"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := os.WriteFile(filepath.Join(project, "src", "app.js"), []byte("const a = 1;\n"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	secret := filepath.Join(base, "secret.txt")
	if err := os.WriteFile(secret, []byte("TOP SECRET"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	return NewFilesAPI(func() string { return project }), project, secret
}

func serveFileContent(api *FilesAPI, rawPath string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/api/session/files/content?path="+rawPath, nil)
	rec := httptest.NewRecorder()
	api.HandleGetFileContent(rec, req)
	return rec
}

// TestFileContentServesProjectFile is the happy path: a file inside the project
// streams with its bytes, an explicit content type, and nosniff.
func TestFileContentServesProjectFile(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)

	rec := serveFileContent(api, filepath.Join(project, "src", "app.js"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "const a = 1;\n" {
		t.Errorf("body = %q, want the file's bytes", got)
	}
	if got := rec.Header().Get("Content-Type"); got != "text/javascript" {
		t.Errorf("Content-Type = %q, want text/javascript", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
	// A live file must never be cached like an immutable asset.
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "no-cache") {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
	// Range support is what lets a viewer fetch a large file incrementally.
	if got := rec.Header().Get("Accept-Ranges"); got != "bytes" {
		t.Errorf("Accept-Ranges = %q, want bytes", got)
	}
}

// TestFileContentAcceptsRelativePath confirms a project-relative path resolves
// against the project root, matching how the read op reports paths.
func TestFileContentAcceptsRelativePath(t *testing.T) {
	api, _, _ := newFilesTestAPI(t)

	rec := serveFileContent(api, "a.txt")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "hello world" {
		t.Errorf("body = %q, want the file's bytes", got)
	}
}

// TestFileContentRejectsTraversal is the load-bearing security test: no spelling
// of a path outside the project may stream. This route's token can ride in the
// query string, so containment is its own boundary rather than a second line of
// defence.
func TestFileContentRejectsTraversal(t *testing.T) {
	api, project, secret := newFilesTestAPI(t)

	cases := []struct {
		name string
		path string
	}{
		{"relative dot-dot", "../secret.txt"},
		{"nested dot-dot", "src/../../secret.txt"},
		{"absolute outside", secret},
		{"absolute parent", filepath.Join(project, "..", "secret.txt")},
		{"deep dot-dot", "../../../../../../etc/passwd"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := serveFileContent(api, tc.path)
			if rec.Code == http.StatusOK {
				t.Fatalf("path %q streamed with status 200 and body %q; want refusal",
					tc.path, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), "TOP SECRET") {
				t.Fatalf("path %q leaked out-of-project content", tc.path)
			}
		})
	}
}

// TestFileContentRejectsSymlinkEscape covers the traversal case a lexical path
// check would miss: a symlink inside the project pointing out of it.
func TestFileContentRejectsSymlinkEscape(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevation on Windows")
	}
	api, project, secret := newFilesTestAPI(t)

	link := filepath.Join(project, "escape.txt")
	if err := os.Symlink(secret, link); err != nil {
		t.Skipf("symlink unsupported here: %v", err)
	}

	rec := serveFileContent(api, link)
	if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), "TOP SECRET") {
		t.Fatalf("a symlink out of the project streamed its target's content")
	}
}

// TestFileContentRejectsDirectory and the missing/empty cases: each failure mode
// gets its own status so a viewer can tell "not found" from "refused".
func TestFileContentRejectsDirectory(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)

	rec := serveFileContent(api, filepath.Join(project, "src"))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 for a directory", rec.Code)
	}
}

func TestFileContentMissingFile(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)

	rec := serveFileContent(api, filepath.Join(project, "nope.txt"))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
}

// serveFileTree requests absPath through the tree route, spelled as the client
// spells it: the token, then the absolute path without its leading slash.
func serveFileTree(api *FilesAPI, absPath string) *httptest.ResponseRecorder {
	p := strings.TrimPrefix(filepath.ToSlash(absPath), "/")
	req := httptest.NewRequest(http.MethodGet, FileTreePrefix+"tok/"+p, nil)
	rec := httptest.NewRecorder()
	api.HandleGetFileTree(rec, req)
	return rec
}

// TestFileTreeServesProjectFile is the tree route's happy path: the same bytes
// and headers as the query route, from a path a page's relative links can reach.
func TestFileTreeServesProjectFile(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)

	rec := serveFileTree(api, filepath.Join(project, "src", "app.js"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "const a = 1;\n" {
		t.Errorf("body = %q, want the file's bytes", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

// TestFileRoutesServeUnderASandbox: both GET routes carry the API token in the
// URL, and an HTML file served from them can read its own URL. So whatever the
// response is opened as — framed by the HTML viewer or navigated to directly —
// it runs in an opaque origin, never the app's, and can open no connection to
// carry the token anywhere.
func TestFileRoutesServeUnderASandbox(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)
	page := filepath.Join(project, "index.html")
	if err := os.WriteFile(page, []byte("<script>fetch(location.href)</script>"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"query route": serveFileContent(api, page),
		"tree route":  serveFileTree(api, page),
	} {
		csp := rec.Header().Get("Content-Security-Policy")
		directives := map[string]string{}
		for _, d := range strings.Split(csp, ";") {
			name, value, _ := strings.Cut(strings.TrimSpace(d), " ")
			directives[name] = value
		}
		sandbox, ok := directives["sandbox"]
		if !ok || strings.Contains(sandbox, "allow-same-origin") || strings.Contains(sandbox, "allow-top-navigation") {
			t.Errorf("%s: CSP %q, want a sandbox without allow-same-origin or top navigation", name, csp)
		}
		if directives["connect-src"] != "'none'" {
			t.Errorf("%s: CSP %q, want connect-src 'none'", name, csp)
		}
	}
}

// TestFileRoutesRelayPinchFromSVG: an SVG previewed in its sandboxed frame keeps
// the pinches made over it, which the viewer cannot hear, so asked with
// `?pinch=1` the routes serve it with a script that forwards them. Only an SVG
// with a closing root tag gets it; everything else, and an SVG asked without
// the flag, is served byte for byte, under the same sandbox.
func TestFileRoutesRelayPinchFromSVG(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)
	const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4\" height=\"3\"><rect width=\"4\" height=\"3\"/></svg>\n"
	files := map[string]string{
		"pic.svg":    svg,
		"broken.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\">",
		"page.html":  "<html><svg></svg></html>",
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(project, name), []byte(body), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
	get := func(target string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		rec := httptest.NewRecorder()
		if strings.HasPrefix(target, FileTreePrefix) {
			api.HandleGetFileTree(rec, req)
		} else {
			api.HandleGetFileContent(rec, req)
		}
		return rec
	}
	tree := func(name string) string {
		return FileTreePrefix + "tok/" + strings.TrimPrefix(filepath.ToSlash(filepath.Join(project, name)), "/")
	}

	for route, target := range map[string]string{
		"tree route":  tree("pic.svg") + "?pinch=1",
		"query route": "/api/session/files/content?pinch=1&path=" + filepath.Join(project, "pic.svg"),
	} {
		rec := get(target)
		body := rec.Body.String()
		head, _, _ := strings.Cut(svg, "</svg>")
		if rec.Code != http.StatusOK || !strings.HasPrefix(body, head) || !strings.HasSuffix(body, "</svg>\n") {
			t.Fatalf("%s: status %d, body %q; want the SVG with the relay before its closing tag", route, rec.Code, body)
		}
		if !strings.Contains(body, "<script") || !strings.Contains(body, "gesturechange") || !strings.Contains(body, "postMessage") {
			t.Errorf("%s: body %q carries no pinch relay", route, body)
		}
		if got := rec.Header().Get("Content-Security-Policy"); got != projectFileCSP {
			t.Errorf("%s: CSP %q, want the same sandbox as every project file", route, got)
		}
		if got := rec.Header().Get("Content-Type"); got != "image/svg+xml" {
			t.Errorf("%s: Content-Type %q, want image/svg+xml", route, got)
		}
	}
	for name, target := range map[string]string{
		"pic.svg":    tree("pic.svg"),
		"broken.svg": tree("broken.svg") + "?pinch=1",
		"page.html":  tree("page.html") + "?pinch=1",
	} {
		if rec := get(target); rec.Body.String() != files[name] {
			t.Errorf("%s: body %q, want the file's own bytes", target, rec.Body.String())
		}
	}
}

// TestFileTreeRejectsTraversal: a page's `../` links are exactly how this route
// is asked for a path outside the project, so it must refuse them as the query
// route does.
func TestFileTreeRejectsTraversal(t *testing.T) {
	api, project, secret := newFilesTestAPI(t)

	for _, p := range []string{secret, filepath.Join(project, "src") + "/../../secret.txt"} {
		rec := serveFileTree(api, p)
		if rec.Code == http.StatusOK || strings.Contains(rec.Body.String(), "TOP SECRET") {
			t.Fatalf("path %q streamed (status %d); want refusal", p, rec.Code)
		}
	}
	req := httptest.NewRequest(http.MethodGet, FileTreePrefix+"tok", nil)
	rec := httptest.NewRecorder()
	api.HandleGetFileTree(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 when no path follows the token", rec.Code)
	}
}

func TestFileContentRequiresPath(t *testing.T) {
	api, _, _ := newFilesTestAPI(t)

	req := httptest.NewRequest(http.MethodGet, "/api/session/files/content", nil)
	rec := httptest.NewRecorder()
	api.HandleGetFileContent(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 when path is absent", rec.Code)
	}
}

// TestFileContentNoProject: with no project open there is no containment root,
// so the route refuses rather than falling back to the process cwd.
func TestFileContentNoProject(t *testing.T) {
	api := NewFilesAPI(func() string { return "" })

	rec := serveFileContent(api, "a.txt")
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 with no project loaded", rec.Code)
	}
}

func serveFileBytes(api *FilesAPI, body FileBytesRequest) *httptest.ResponseRecorder {
	encoded, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, "/api/session/files/bytes", bytes.NewReader(encoded))
	rec := httptest.NewRecorder()
	api.HandlePostFileBytes(rec, req)
	return rec
}

// TestFileBytesServesProjectFile is the happy path shared with the GET route.
func TestFileBytesServesProjectFile(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)

	rec := serveFileBytes(api, FileBytesRequest{Path: filepath.Join(project, "src", "app.js")})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "const a = 1;\n" {
		t.Errorf("body = %q, want the file's bytes", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

// TestFileBytesContainsByDefault: with no escape hatch asserted, this route is
// contained exactly like the GET one — the hatches are opt-in per request, not a
// property of being a POST.
func TestFileBytesContainsByDefault(t *testing.T) {
	api, _, secret := newFilesTestAPI(t)

	for _, path := range []string{secret, "../secret.txt", "../../../../../../etc/passwd"} {
		rec := serveFileBytes(api, FileBytesRequest{Path: path})
		if rec.Code == http.StatusOK {
			t.Fatalf("path %q streamed unflagged with body %q; want refusal", path, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "TOP SECRET") {
			t.Fatalf("path %q leaked out-of-project content", path)
		}
	}
}

// TestFileBytesHonoursEscapeHatches is the reason this route exists: a file the
// user @-mentioned (userInitiated) or approved a read of (outOfRootApproved)
// resolves outside the project, so its viewer can render bytes the streaming URL
// would refuse.
func TestFileBytesHonoursEscapeHatches(t *testing.T) {
	api, _, secret := newFilesTestAPI(t)

	cases := []struct {
		name string
		req  FileBytesRequest
	}{
		{"user-initiated", FileBytesRequest{Path: secret, UserInitiated: true}},
		{"approved read", FileBytesRequest{Path: secret, OutOfRootApproved: true}},
		{"granted root", FileBytesRequest{Path: secret, AllowedPaths: []string{filepath.Dir(secret)}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := serveFileBytes(api, tc.req)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body %q)", rec.Code, rec.Body.String())
			}
			if got := rec.Body.String(); got != "TOP SECRET" {
				t.Errorf("body = %q, want the out-of-project file's bytes", got)
			}
		})
	}
}

// TestFileAllowServesTheFolderOnly: a file outside the project the user chose to
// view is served by the GET routes together with its folder, and nothing above
// it; without an escape hatch nothing is allowed at all.
func TestFileAllowServesTheFolderOnly(t *testing.T) {
	api, _, secret := newFilesTestAPI(t)
	dir := filepath.Join(filepath.Dir(secret), "pages")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	page := filepath.Join(dir, "index.html")
	sibling := filepath.Join(dir, "img.svg")
	for _, p := range []string{page, sibling} {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
	allow := func(req FileBytesRequest) int {
		encoded, _ := json.Marshal(req)
		rec := httptest.NewRecorder()
		api.HandlePostFileAllow(rec, httptest.NewRequest(http.MethodPost, "/api/session/files/allow", bytes.NewReader(encoded)))
		return rec.Code
	}

	if code := allow(FileBytesRequest{Path: page}); code != http.StatusForbidden {
		t.Fatalf("allow without an escape hatch: status %d, want 403", code)
	}
	if rec := serveFileTree(api, page); rec.Code == http.StatusOK {
		t.Fatalf("a refused allow still served the page")
	}
	if code := allow(FileBytesRequest{Path: page, UserInitiated: true}); code != http.StatusNoContent {
		t.Fatalf("allow: status %d, want 204", code)
	}
	for _, p := range []string{page, sibling} {
		if rec := serveFileTree(api, p); rec.Code != http.StatusOK {
			t.Errorf("%s: status %d, want 200 once allowed", p, rec.Code)
		}
	}
	if rec := serveFileTree(api, secret); rec.Code == http.StatusOK || strings.Contains(rec.Body.String(), "TOP SECRET") {
		t.Errorf("the folder above the allowed one streamed (status %d)", rec.Code)
	}
}

// TestFileBytesFailureModes: each refusal keeps its own status so a viewer can
// tell "not found" from "refused" from "no project".
func TestFileBytesFailureModes(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)

	cases := []struct {
		name string
		api  *FilesAPI
		req  FileBytesRequest
		want int
	}{
		{"empty path", api, FileBytesRequest{}, http.StatusBadRequest},
		{"directory", api, FileBytesRequest{Path: filepath.Join(project, "src")}, http.StatusBadRequest},
		{"missing file", api, FileBytesRequest{Path: filepath.Join(project, "nope.txt")}, http.StatusNotFound},
		{"no project", NewFilesAPI(func() string { return "" }), FileBytesRequest{Path: "a.txt"}, http.StatusConflict},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if rec := serveFileBytes(tc.api, tc.req); rec.Code != tc.want {
				t.Fatalf("status = %d, want %d", rec.Code, tc.want)
			}
		})
	}
}

// TestFileRoutesSurviveSendfileDenial: a sandbox that denies sendfile must not
// cut a viewed file short, on any of the three routes that stream one, whether
// the denial comes before any byte moved or after net/http's 512-byte sniff.
func TestFileRoutesSurviveSendfileDenial(t *testing.T) {
	api, project, _ := newFilesTestAPI(t)
	body := bytes.Repeat([]byte("source line héllo\n"), 4096)
	big := filepath.Join(project, "big.txt")
	if err := os.WriteFile(big, body, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	encoded, _ := json.Marshal(FileBytesRequest{Path: big})

	routes := map[string]func(http.ResponseWriter){
		"query route": func(w http.ResponseWriter) {
			api.HandleGetFileContent(w, httptest.NewRequest(http.MethodGet, "/api/session/files/content?path="+big, nil))
		},
		"tree route": func(w http.ResponseWriter) {
			p := strings.TrimPrefix(filepath.ToSlash(big), "/")
			api.HandleGetFileTree(w, httptest.NewRequest(http.MethodGet, FileTreePrefix+"tok/"+p, nil))
		},
		"bytes route": func(w http.ResponseWriter) {
			api.HandlePostFileBytes(w, httptest.NewRequest(http.MethodPost, "/api/session/files/bytes", bytes.NewReader(encoded)))
		},
	}
	for name, serve := range routes {
		for _, sniff := range []int64{0, 512} {
			t.Run(fmt.Sprintf("%s/sniff=%d", name, sniff), func(t *testing.T) {
				w := &deniedSendfileWriter{ResponseRecorder: httptest.NewRecorder(), sniff: sniff}
				serve(w)
				if w.Code != http.StatusOK {
					t.Fatalf("status = %d, want 200 (body %q)", w.Code, w.Body.String())
				}
				if !bytes.Equal(w.Body.Bytes(), body) {
					t.Errorf("body differs: got %d bytes, want %d", w.Body.Len(), len(body))
				}
			})
		}
	}
}

// TestFileBytesRejectsMalformedBody: a body that is not a descriptor is a 400,
// not a panic.
func TestFileBytesRejectsMalformedBody(t *testing.T) {
	api, _, _ := newFilesTestAPI(t)

	req := httptest.NewRequest(http.MethodPost, "/api/session/files/bytes", strings.NewReader("not json"))
	rec := httptest.NewRecorder()
	api.HandlePostFileBytes(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 for a malformed body", rec.Code)
	}
}
