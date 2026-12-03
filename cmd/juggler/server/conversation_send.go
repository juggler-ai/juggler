//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"errors"
	"net/http"
	"strings"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/server/handlers"
	"juggler/cmd/juggler/worker"
)

// conversationSendRequest is the body of POST
// /api/session/conversations/{convId}/send. NotBefore and Hold hold the send
// as worker.SendMessageMessage's fields of the same names do.
type conversationSendRequest struct {
	Text      string `json:"text"`
	NotBefore int64  `json:"notBefore,omitempty"`
	Hold      string `json:"hold,omitempty"`
}

// handleConversationSend is POST /api/session/conversations/{convId}/send: a
// message sent into the conversation from outside any viewer, through the same
// intake as a typed send (worker.Manager.SendToConversation). A conversation
// nobody has open is loaded for it. It answers once the worker has taken the
// send, after waiting for the engine, without which a turn cannot start.
func (s *Server) handleConversationSend(w http.ResponseWriter, r *http.Request) {
	convID, ok := handlers.ConvIDFromVars(w, r)
	if !ok {
		return
	}
	req, ok := handlers.DecodeJSON[conversationSendRequest](w, r)
	if !ok {
		return
	}
	if strings.TrimSpace(req.Text) == "" {
		handlers.WriteMessageError(w, r, http.StatusBadRequest, msg.New("invalid request body"))
		return
	}
	// Asked before the engine wait, so a request for a conversation that is not
	// there is refused at once rather than after an engine that may never come.
	if _, known := s.convDir(convID); !known || s.workerManager == nil {
		handlers.WriteMessageError(w, r, http.StatusNotFound, msg.New("Conversation not found"))
		return
	}
	if why := s.awaitEngine(r.Context()); why != "" {
		handlers.WriteErr(w, r, http.StatusServiceUnavailable, errors.New(why))
		return
	}
	found, err := s.workerManager.SendToConversation(r.Context(), convID, s.ProjectPath(), worker.SendMessageMessage{
		Text: req.Text, NotBefore: req.NotBefore, Hold: req.Hold,
	})
	switch {
	case !found && err == nil:
		handlers.WriteMessageError(w, r, http.StatusNotFound, msg.New("Conversation not found"))
	case err != nil:
		handlers.WriteErr(w, r, http.StatusInternalServerError, err)
	default:
		handlers.WriteSuccess(w, r, nil)
	}
}

// handleConversationStop is POST /api/session/conversations/{convId}/stop: the
// Stop button's cancel, sent from outside any viewer
// (worker.Manager.StopConversation). It waits for no engine: the cancel ends a
// tool call's command on the server, and a conversation that is not loaded has
// nothing running to stop.
func (s *Server) handleConversationStop(w http.ResponseWriter, r *http.Request) {
	convID, ok := handlers.ConvIDFromVars(w, r)
	if !ok {
		return
	}
	if _, known := s.convDir(convID); !known || s.workerManager == nil {
		handlers.WriteMessageError(w, r, http.StatusNotFound, msg.New("Conversation not found"))
		return
	}
	if err := s.workerManager.StopConversation(r.Context(), convID); err != nil {
		handlers.WriteErr(w, r, http.StatusInternalServerError, err)
		return
	}
	handlers.WriteSuccess(w, r, nil)
}
