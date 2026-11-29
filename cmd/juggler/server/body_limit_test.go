//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/server/handlers"
	"juggler/cmd/juggler/worker"
)

// TestBodyCapPerRoute pins each route's cap through the real outer handler
// chain (newHTTPServer().Handler): a route whose handler applies a cap above
// the server default — a video asset upload, a conversation import — is read
// to that cap and not cut off at the default, a dropped-file upload is not
// capped at all, and every other body is still cut off at the default.
func TestBodyCapPerRoute(t *testing.T) {
	// Each route reads its body whole under the cap its real handler applies,
	// so what refuses a body under that cap is the server's outer limit.
	readUnder := func(limit int64) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			n, err := io.Copy(io.Discard, http.MaxBytesReader(w, r.Body, limit))
			if err != nil {
				w.WriteHeader(http.StatusRequestEntityTooLarge)
				return
			}
			_, _ = w.Write([]byte(strconv.FormatInt(n, 10)))
		}
	}
	const unbounded = 1 << 40
	s := &Server{router: mux.NewRouter()}
	s.router.HandleFunc("/api/session/conversations/{convId}/assets", readUnder(handlers.MaxAssetUploadBody)).Methods("POST")
	s.router.HandleFunc(worker.ImportPath, readUnder(worker.MaxImportBytes)).Methods("POST")
	s.router.HandleFunc("/api/session/conversations/{convId}/drops", readUnder(unbounded)).Methods("POST")
	s.router.HandleFunc("/api/session/conversations/{convId}/drops", readUnder(unbounded)).Methods("PUT")
	s.router.HandleFunc("/api/ops/call", readUnder(unbounded)).Methods("POST")
	h := s.newHTTPServer().Handler

	post := func(method, path string, size int64) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, bytes.NewReader(make([]byte, size)))
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr
	}
	over := int64(defaultMaxBodyBytes + 1)
	for _, c := range []struct {
		name, method, path string
	}{
		{"asset upload", http.MethodPost, "/api/session/conversations/c1/assets"},
		{"import", http.MethodPost, worker.ImportPath},
		{"drop upload", http.MethodPost, "/api/session/conversations/c1/drops"},
	} {
		if rr := post(c.method, c.path, over); rr.Code != http.StatusOK || rr.Body.String() != strconv.FormatInt(over, 10) {
			t.Errorf("%s past the default cap: status %d, body %q; want the whole %d bytes read", c.name, rr.Code, rr.Body.String(), over)
		}
	}
	for _, c := range []struct{ method, path string }{
		{http.MethodPost, "/api/ops/call"},
		{http.MethodPut, "/api/session/conversations/c1/drops"},
	} {
		if rr := post(c.method, c.path, over); rr.Code != http.StatusRequestEntityTooLarge {
			t.Errorf("%s %s: status %d, want the default cap's 413", c.method, c.path, rr.Code)
		}
	}
	if rr := post(http.MethodPost, worker.ImportPath, worker.MaxImportBytes+1); rr.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("import past its own cap: status %d, want 413", rr.Code)
	}
}
