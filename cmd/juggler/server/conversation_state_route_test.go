//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/server/handlers"
)

// The saved document is fetched by a viewer in Range pieces, so that a first
// sync of a large conversation over a link that drops survives the drop: each
// piece is asked for from the byte the last one ended, and pinned with If-Range
// to the version the earlier pieces came from.

// newStateRouteServer wires the real session routes behind the real /api token
// gate, over a temp-dir session holding one conversation whose saved document
// is doc.
func newStateRouteServer(t *testing.T, doc []byte) (s *Server, convID string) {
	t.Helper()
	mgr, err := core.NewSessionManagerForPath(t.TempDir())
	if err != nil {
		t.Fatalf("NewSessionManagerForPath: %v", err)
	}
	t.Cleanup(mgr.Shutdown)
	convID, _, err = mgr.CreateConversation("big")
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if err := mgr.SaveConversationBinary(convID, doc); err != nil {
		t.Fatalf("SaveConversationBinary: %v", err)
	}
	s = &Server{router: mux.NewRouter(), apiToken: testAPIToken}
	s.router.Use(s.apiAuthMiddleware)
	s.setupSessionRoutes(handlers.NewSessionAPI(
		func() *core.SessionManager { return mgr }, nil, nil, nil, nil))
	return s, convID
}

func stateRequest(s *Server, method, convID string, header map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "/api/session/conversations/"+convID+"/state", nil)
	req.Host = "localhost"
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	s.router.ServeHTTP(rec, req)
	return rec
}

func stateDoc() []byte {
	doc := make([]byte, 64*1024)
	for i := range doc {
		doc[i] = byte(i * 7)
	}
	return doc
}

func TestConversationStateRouteServesRanges(t *testing.T) {
	doc := stateDoc()
	s, convID := newStateRouteServer(t, doc)

	head := stateRequest(s, http.MethodHead, convID, map[string]string{"X-Juggler-Token": testAPIToken})
	if head.Code != http.StatusOK {
		t.Fatalf("HEAD: got %d, want 200: %s", head.Code, head.Body.String())
	}
	etag := head.Header().Get("ETag")
	if etag == "" || head.Header().Get("Content-Length") != "65536" || head.Header().Get("Accept-Ranges") != "bytes" {
		t.Fatalf("HEAD must give the size, an ETag and Accept-Ranges: %v", head.Header())
	}

	piece := stateRequest(s, http.MethodGet, convID, map[string]string{
		"X-Juggler-Token": testAPIToken,
		"Range":           "bytes=1000-1999",
		"If-Range":        etag,
	})
	if piece.Code != http.StatusPartialContent {
		t.Fatalf("Range GET: got %d, want 206", piece.Code)
	}
	if !bytes.Equal(piece.Body.Bytes(), doc[1000:2000]) {
		t.Fatalf("Range GET returned %d bytes, not bytes 1000-1999 of the file", piece.Body.Len())
	}

	// The file was replaced since the ETag the earlier pieces came from: the
	// piece asked for would splice two versions, so the whole file comes back.
	stale := stateRequest(s, http.MethodGet, convID, map[string]string{
		"X-Juggler-Token": testAPIToken,
		"Range":           "bytes=1000-1999",
		"If-Range":        `"not-this-version"`,
	})
	if stale.Code != http.StatusOK || !bytes.Equal(stale.Body.Bytes(), doc) {
		t.Fatalf("If-Range with a stale ETag: got %d with %d bytes, want 200 with the whole file", stale.Code, stale.Body.Len())
	}
}

func TestConversationStateRouteRequiresTheToken(t *testing.T) {
	s, convID := newStateRouteServer(t, stateDoc())
	if rec := stateRequest(s, http.MethodGet, convID, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("untokened state GET: got %d, want 401", rec.Code)
	}
	if rec := stateRequest(s, http.MethodGet, "conv_nope", map[string]string{"X-Juggler-Token": testAPIToken}); rec.Code != http.StatusNotFound {
		t.Fatalf("state GET of an unknown conversation: got %d, want 404", rec.Code)
	}
}
