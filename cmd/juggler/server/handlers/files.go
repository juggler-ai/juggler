//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"

	"juggler/cmd/juggler/ops"
)

// MaxFileContentBytes caps what the content route will stream. A file viewer
// renders incrementally (PDF.js fetches page ranges), so this is a ceiling on a
// single response, not on what a viewer can display.
const MaxFileContentBytes = 100 << 20

// FilesAPI serves file bytes for rendering. The project path is looked up via a
// provider func.
type FilesAPI struct {
	pathProvider func() string

	// allowed are the folders outside the project the GET routes also serve,
	// one per file the user chose to view (see HandlePostFileAllow). They last
	// as long as the server. The slice is replaced whole, never appended to in
	// place, so a reader's copy never changes under it.
	allowed atomic.Pointer[[]string]
}

// NewFilesAPI creates the file-content handler. pathProvider must return the
// current project path on each call.
func NewFilesAPI(pathProvider func() string) *FilesAPI {
	return &FilesAPI{pathProvider: pathProvider}
}

// allowedRoots returns the folders the GET routes serve beside the project.
func (api *FilesAPI) allowedRoots() []string {
	if roots := api.allowed.Load(); roots != nil {
		return *roots
	}
	return nil
}

// allow adds dir to the folders the GET routes serve.
func (api *FilesAPI) allow(dir string) {
	for {
		old := api.allowed.Load()
		var roots []string
		if old != nil {
			roots = *old
		}
		if slices.Contains(roots, dir) {
			return
		}
		next := append(slices.Clip(roots), dir)
		if api.allowed.CompareAndSwap(old, &next) {
			return
		}
	}
}

// HandleGetFileContent streams a file's raw bytes so a file viewer can render it
// without the content round-tripping through a tool result (which, for an image,
// meant a 33% base64 inflation through the conversation document).
//
// SECURITY. This is a token-authenticated GET whose token may ride in the query
// string (a <canvas>/<img>/<iframe> load cannot set a header), so it is treated
// as the most exposed read surface in the API and is deliberately narrower than
// the read op:
//
//   - The path is resolved through the SAME helper the read op uses
//     (ops.PathScope), never a bare filepath.Join, so traversal and symlink
//     escapes are rejected by the shared, tested implementation.
//   - Containment is to the project root, plus the folder of each file the user
//     chose to view (HandlePostFileAllow). The read op's escape hatches
//     (userInitiated, outOfRootApproved) are NOT honoured here: they would have
//     to arrive as query parameters, where anything holding the token could
//     forge them and turn this into an arbitrary-file read. They are honoured
//     only by the header-authenticated POST that adds a folder.
//   - Directories are refused, and the response is served with an explicit
//     Content-Type plus nosniff so the browser cannot be talked into treating a
//     file as script.
func (api *FilesAPI) HandleGetFileContent(w http.ResponseWriter, r *http.Request) {
	api.serveProjectFile(w, r, r.URL.Query().Get("path"))
}

// FileTreePrefix is the route under which HandleGetFileTree serves files by
// path. What follows it is `<token>/<absolute path>`.
const FileTreePrefix = "/api/session/files/tree/"

// HandleGetFileTree serves the same files as HandleGetFileContent, addressed by
// URL path instead of query: GET <FileTreePrefix><token>/<absolute path>, the
// path's leading slash dropped. A page framed from here sits in its own
// directory as far as the browser can tell, so the images, styles and scripts
// it links relatively resolve to the files beside it — and to this route, with
// the token still in the path. A `../` above the project root is refused by the
// same containment as the query route; one above the filesystem root eats the
// token segment and is refused by the auth middleware.
//
// The token segment is read by apiAuthMiddleware (see fileTreeToken), not here.
func (api *FilesAPI) HandleGetFileTree(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, FileTreePrefix)
	_, filePath, ok := strings.Cut(rest, "/")
	if !ok || filePath == "" {
		http.Error(w, "path is required", http.StatusBadRequest)
		return
	}
	// A Windows path keeps its drive letter as the first segment; anything else
	// had its leading slash dropped when it was made into a URL path.
	if !isDriveLetterPath(filePath) {
		filePath = "/" + filePath
	}
	api.serveProjectFile(w, r, filepath.FromSlash(filePath))
}

// isDriveLetterPath reports whether p begins with a Windows drive letter, as in
// "C:/Users".
func isDriveLetterPath(p string) bool {
	if len(p) < 2 || p[1] != ':' {
		return false
	}
	c := p[0]
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// projectFileCSP is the policy every project file is served under. Both GET
// routes carry the API token in the URL, and an HTML or SVG file served from
// one can read its own URL — so whatever the response is opened as, framed by
// the HTML viewer or navigated to directly, it is a sandboxed document with an
// opaque origin of its own, never the app's. The sandbox grants what the HTML
// viewer's frame grants (html-file-viewer.js SANDBOX) and no more, so a preview
// still runs its scripts, forms and dialogs. connect-src 'none' refuses it every
// fetch, XHR, WebSocket and beacon. Its relative images, styles and scripts,
// and a library from a CDN, still load — so a URL it builds for one of those
// can still carry what the page read, which no policy that lets a preview load
// its own assets can prevent.
const projectFileCSP = "sandbox allow-scripts allow-forms allow-modals; connect-src 'none'"

// serveProjectFile streams the file at requested, contained to the project
// root. Both GET routes share it, and with it the SECURITY rules on
// HandleGetFileContent.
func (api *FilesAPI) serveProjectFile(w http.ResponseWriter, r *http.Request, requested string) {
	if requested == "" {
		http.Error(w, "path is required", http.StatusBadRequest)
		return
	}

	projectPath := api.pathProvider()
	if projectPath == "" {
		http.Error(w, "no project loaded", http.StatusConflict)
		return
	}

	// Resolve (not ResolveRead): containment to the project root and the allowed
	// folders is the policy boundary for this route — see the SECURITY note above.
	scope := ops.NewPathScope(projectPath, api.allowedRoots())
	result, err := scope.Resolve(requested)
	if err != nil || result == nil || !result.IsValid {
		http.Error(w, "path is outside the project", http.StatusForbidden)
		return
	}
	absPath := result.AbsPath

	info, err := os.Stat(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			http.Error(w, "file not found", http.StatusNotFound)
			return
		}
		http.Error(w, "Couldn't inspect file", http.StatusInternalServerError)
		return
	}
	if info.IsDir() {
		http.Error(w, "path is a directory", http.StatusBadRequest)
		return
	}
	if info.Size() > MaxFileContentBytes {
		http.Error(w, "file is too large to stream", http.StatusRequestEntityTooLarge)
		return
	}

	file, err := os.Open(absPath)
	if err != nil {
		http.Error(w, "Couldn't open file", http.StatusInternalServerError)
		return
	}
	defer func() { _ = file.Close() }()

	contentType := ops.MimeForPath(absPath)
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", projectFileCSP)
	// The file is live on disk and can change under a pin, so it must never be
	// cached the way an immutable content-addressed asset is. ServeContent still
	// answers conditional requests from the modtime below.
	w.Header().Set("Cache-Control", "no-cache, must-revalidate")

	if contentType == "image/svg+xml" && r.URL.Query().Get("pinch") == "1" {
		data, err := io.ReadAll(file)
		if err != nil {
			http.Error(w, "Couldn't read file", http.StatusInternalServerError)
			return
		}
		http.ServeContent(w, r, info.Name(), info.ModTime(), bytes.NewReader(withPinchRelay(data)))
		return
	}

	// ServeContent supplies Accept-Ranges and range handling, so a viewer can
	// fetch incrementally instead of buffering the whole file.
	http.ServeContent(SendfileFallback(w), r, info.Name(), info.ModTime(), file)
}

// svgPinchRelay forwards the zoom gestures made over an SVG to the viewer that
// framed it: a trackpad pinch (WebKit's gesture events, or the Ctrl-wheel
// Chromium and Firefox turn one into) and a Ctrl- or ⌘-wheel. The frame is
// sandboxed into an opaque origin, so the viewer cannot listen inside it, and
// the SVG keeps every other event, so its own links, hovers and scripts work.
// It sends only numbers, and the viewer reads nothing else from the message
// (html-file-viewer.js, mountZoomStage), so the SVG's own scripts, which can
// post the same message, can do no more than zoom it.
const svgPinchRelay = `<script xmlns="http://www.w3.org/2000/svg"><![CDATA[
(function () {
  if (parent === window) return;
  var gesturing = false;
  var opts = { passive: false };
  function send(kind, e, scale) {
    parent.postMessage({ jugglerPinch: { kind: kind, scale: scale, x: e.clientX, y: e.clientY } }, '*');
  }
  addEventListener('gesturestart', function (e) { e.preventDefault(); gesturing = true; send('start', e, 1); }, opts);
  addEventListener('gesturechange', function (e) { e.preventDefault(); send('change', e, e.scale); }, opts);
  addEventListener('gestureend', function (e) { e.preventDefault(); gesturing = false; send('end', e, e.scale); }, opts);
  addEventListener('wheel', function (e) {
    if (!(e.ctrlKey || e.metaKey) || gesturing) return;
    e.preventDefault();
    var unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1;
    send('wheel', e, Math.exp(-Math.max(-50, Math.min(50, e.deltaY * unit)) / 100));
  }, opts);
})();
]]></script>`

// withPinchRelay returns an SVG document with svgPinchRelay placed just inside
// its closing root tag, where it runs once the document has parsed. A document
// without a closing tag to put it in is returned unchanged.
func withPinchRelay(svg []byte) []byte {
	end := bytes.LastIndex(svg, []byte("</svg>"))
	if end < 0 {
		return svg
	}
	out := make([]byte, 0, len(svg)+len(svgPinchRelay))
	out = append(out, svg[:end]...)
	out = append(out, svgPinchRelay...)
	return append(out, svg[end:]...)
}

// FileBytesRequest is the body of a raw-bytes read. It mirrors the read op's
// path vocabulary (see ops.PathScope.ResolveRead) because it resolves through
// exactly the same call.
type FileBytesRequest struct {
	Path              string   `json:"path"`
	UserInitiated     bool     `json:"userInitiated,omitempty"`
	OutOfRootApproved bool     `json:"outOfRootApproved,omitempty"`
	AllowedPaths      []string `json:"allowedPaths,omitempty"`
}

// HandlePostFileAllow lets the GET routes serve a file outside the project that
// the user chose to view, together with the rest of its folder — so a page
// framed from the tree route loads the images, styles and scripts beside it.
// The body is a FileBytesRequest and is held to exactly what HandlePostFileBytes
// would serve, under the same header-only authentication, so it grants nothing
// that route does not: it moves an approval the user already gave onto the URL
// a frame can load.
func (api *FilesAPI) HandlePostFileAllow(w http.ResponseWriter, r *http.Request) {
	var req FileBytesRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	if req.Path == "" {
		http.Error(w, "path is required", http.StatusBadRequest)
		return
	}
	projectPath := api.pathProvider()
	if projectPath == "" {
		http.Error(w, "no project loaded", http.StatusConflict)
		return
	}
	absPath, err := ops.NewPathScope(projectPath, req.AllowedPaths).
		ResolveRead(req.Path, req.UserInitiated, req.OutOfRootApproved)
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	info, err := os.Stat(absPath)
	if err != nil || info.IsDir() {
		http.Error(w, "not a file", http.StatusBadRequest)
		return
	}

	api.allow(filepath.Dir(absPath))
	w.WriteHeader(http.StatusNoContent)
}

// HandlePostFileBytes returns a file's raw bytes to a viewer that the streaming
// GET route cannot serve: a file outside the project root, which that route
// refuses by design.
//
// SECURITY. The containment asymmetry with HandleGetFileContent is deliberate
// and rests entirely on how each route is authenticated:
//
//   - The GET route's token may ride in the query string, because a
//     <canvas>/<img>/<iframe> load cannot set a header. Anything that leaks such
//     a URL leaks a usable credential, so that route honours no escape hatch and
//     is contained to the project root, full stop.
//   - This route is POST and accepts the token ONLY as the X-Juggler-Token
//     header (apiAuthMiddleware consults ?token= for GET asset requests alone),
//     which additionally forces a CORS preflight that no cross-origin caller
//     survives. Its escape hatches therefore travel in the body, at the same
//     trust boundary /api/ops/call already grants the read op — a caller able to
//     forge them here can call readFile with the same flags anyway.
//
// So this adds no authority: it gives a file viewer the byte transport the read
// op already has, for the user-initiated (@-mention, file picker) and
// explicitly-approved out-of-root reads the viewer layer must be able to render.
func (api *FilesAPI) HandlePostFileBytes(w http.ResponseWriter, r *http.Request) {
	var req FileBytesRequest
	// The body is a small descriptor; cap it so a malformed request cannot be
	// used to buffer an arbitrary amount of memory.
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	if req.Path == "" {
		http.Error(w, "path is required", http.StatusBadRequest)
		return
	}

	projectPath := api.pathProvider()
	if projectPath == "" {
		http.Error(w, "no project loaded", http.StatusConflict)
		return
	}

	// ResolveRead is the read op's own resolver, so the escape hatches, the
	// symlink handling, and the allowed-paths grant all behave identically here.
	scope := ops.NewPathScope(projectPath, req.AllowedPaths)
	absPath, err := scope.ResolveRead(req.Path, req.UserInitiated, req.OutOfRootApproved)
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}

	info, err := os.Stat(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			http.Error(w, "file not found", http.StatusNotFound)
			return
		}
		http.Error(w, "Couldn't inspect file", http.StatusInternalServerError)
		return
	}
	if info.IsDir() {
		http.Error(w, "path is a directory", http.StatusBadRequest)
		return
	}
	if info.Size() > MaxFileContentBytes {
		http.Error(w, "file is too large to stream", http.StatusRequestEntityTooLarge)
		return
	}

	file, err := os.Open(absPath)
	if err != nil {
		http.Error(w, "Couldn't open file", http.StatusInternalServerError)
		return
	}
	defer func() { _ = file.Close() }()

	contentType := ops.MimeForPath(absPath)
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	// A POST response is not cached by default; say so explicitly since the file
	// is live on disk and every read must see the current bytes.
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.Copy(SendfileFallback(w), file)
}
