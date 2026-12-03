//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"net/http"
	"strings"
	"testing"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/server/handlers"
	"juggler/cmd/juggler/worker"
)

// The send and stop routes refuse what they cannot act on before they wait for
// anything: a conversation the project does not have, and a send with nothing
// in it. What a delivered send or stop does is the worker's, and is tested
// there (conversation_send_testonly_test.go).

func newConversationSendServer(t *testing.T) *Server {
	t.Helper()
	s := newTestServerStateWithProject(t)
	s.router = mux.NewRouter()
	s.workerManager = worker.NewManager()
	s.workerManager.SetPathProvider(s.convDir)
	t.Cleanup(s.workerManager.Shutdown)
	s.setupSessionRoutes(handlers.NewSessionAPI(s.SessionManager, nil, nil, nil, nil))
	return s
}

func TestConversationSendAndStopRoutesRefuseAnUnknownConversation(t *testing.T) {
	s := newConversationSendServer(t)
	for path, body := range map[string]string{
		"/api/session/conversations/conv_nope/send": `{"text":"hello"}`,
		"/api/session/conversations/conv_nope/stop": ``,
	} {
		// The route's own answer, not the router's for a path it has no route for.
		rec := pinboardRequest(t, s, http.MethodPost, path, body)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), `"error":"Conversation not found"`) {
			t.Errorf("POST %s: got %d (%s), want 404 Conversation not found", path, rec.Code, rec.Body.String())
		}
	}
}

func TestConversationSendRouteRefusesASendWithNothingInIt(t *testing.T) {
	s := newConversationSendServer(t)
	id, _, err := s.SessionManager().CreateConversation("target")
	if err != nil {
		t.Fatal(err)
	}
	path := "/api/session/conversations/" + id + "/send"
	for _, body := range []string{`{}`, `{"text":"   "}`, `not json`} {
		if rec := pinboardRequest(t, s, http.MethodPost, path, body); rec.Code != http.StatusBadRequest {
			t.Errorf("POST %s %s: got %d (%s), want 400", path, body, rec.Code, rec.Body.String())
		}
	}
}
