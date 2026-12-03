//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
)

// SendToConversation delivers send to the conversation as a typed send is
// delivered, loading it headless when nobody has it open, and returns once the
// worker has handled it: an idle thread has started its turn, a busy one has
// queued the message, and a held send waits in the queue. found is false, with
// nothing delivered, for a conversation the session does not know or that has
// been removed.
//
// The load is waited for before the send is queued, so the send never reaches
// a worker ahead of its init. A worker loaded here stays loaded, as one
// LoadHeldConversations loads does.
//
// Call it only once the engine is attached, for LoadHeldConversations' reason:
// a turn started before then asks the engine for its context and fails.
func (m *Manager) SendToConversation(ctx context.Context, conversationID, projectPath string, send SendMessageMessage) (found bool, err error) {
	init := &InitMessage{
		Type:         msgInit,
		Conversation: SerializedConversation{ID: conversationID, LoadFromDisk: true},
		Config:       WorkerConfig{ProjectPath: projectPath},
	}
	w, err := m.initHeadless(conversationID, "server:send", init)
	if err != nil || w == nil {
		return false, err
	}
	send.Type = msgSendMessage
	payload, err := json.Marshal(send)
	if err != nil {
		return true, err
	}
	return true, w.SendAndWait(ctx, msgSendMessage, payload)
}

// StopConversation stops the conversation's turn in flight as the Stop button
// does, by the same cancel frame, and returns once the worker has handled it.
// A conversation with no worker loaded has nothing running, so nothing is
// loaded to stop it.
func (m *Manager) StopConversation(ctx context.Context, conversationID string) error {
	w := m.Get(conversationID)
	if w == nil {
		return nil
	}
	payload, err := json.Marshal(CancelMessage{Type: msgCancel, Reason: "stop route"})
	if err != nil {
		return err
	}
	return w.SendAndWait(ctx, msgCancel, payload)
}
