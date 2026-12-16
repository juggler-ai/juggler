//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

// A send or a stop from outside any viewer (the server's send and stop routes):
// the send loads a conversation nobody has open and takes the same intake as a
// typed send, so an idle thread starts a turn, a busy one queues it and a held
// send waits; the stop reaches the same cancel the Stop button sends.

import (
	"context"
	"testing"
	"time"

	"juggler/cmd/juggler/providers/provider"
)

// sendManager is a Manager over store whose workers run on fc, answer with
// script and have their engine requests answered.
func sendManager(t *testing.T, store *heldStore, fc *fakeClock, script ...MockResponse) *Manager {
	t.Helper()
	return gatedSendManager(t, store, fc, nil, script...)
}

// gatedSendManager is sendManager with gate, when non-nil, installed in the
// first worker's mock before that worker takes its first send.
func gatedSendManager(t *testing.T, store *heldStore, fc *fakeClock, gate *mockPauseGate, script ...MockResponse) *Manager {
	t.Helper()
	stop := make(chan struct{})
	m := newManager(func(w *ConversationWorker) {
		fc.install(w)
		w.setMockResponses(script)
		if gate != nil {
			gate.install(w)
		}
		feedEngine(w, stop)
	})
	store.wire(m)
	t.Cleanup(func() {
		m.Shutdown()
		close(stop)
	})
	return m
}

// storedConversation writes an empty conversation with a model to disk, as one
// nobody has open.
func storedConversation(t *testing.T, store *heldStore, id string) {
	t.Helper()
	doc := NewConversationDocument(id, "user:test")
	t.Cleanup(doc.Destroy)
	doc.SetMetadata(keyDefaultModelConfig, map[string]any{"provider": "test", "model": "test"})
	store.writeDoc(t, id, doc)
}

func reply(text string) MockResponse {
	return MockResponse{Blocks: []LLMResponseBlock{{Type: provider.ContentBlockTypeText, Content: text}}, StopReason: "end_turn"}
}

func sendTo(t *testing.T, m *Manager, store *heldStore, id string, send SendMessageMessage) *ConversationWorker {
	t.Helper()
	found, err := m.SendToConversation(context.Background(), id, store.project, send)
	if err != nil || !found {
		t.Fatalf("SendToConversation(%s) = found %v, err %v; want it delivered", id, found, err)
	}
	w := m.Get(id)
	if w == nil {
		t.Fatalf("the send left %s unloaded", id)
	}
	return w
}

// TestSendToAnIdleConversationStartsATurn: a send to a conversation nobody has
// open loads it and is answered.
func TestSendToAnIdleConversationStartsATurn(t *testing.T) {
	const id = "conv-send-idle"
	store := newHeldStore(t, id)
	storedConversation(t, store, id)
	m := sendManager(t, store, newFakeClock(), reply("hi there"))

	w := sendTo(t, m, store, id, SendMessageMessage{Text: "hello"})
	awaitTranscript(t, w, []string{ItemTypeUser + ":hello", ItemTypeAssistant + ":hi there"})
}

// TestSendToABusyConversationIsQueued: a send arriving while a turn is in
// flight waits in the queue rather than starting a second turn.
//
// The second send goes once the turn is parked on its paused reply. Sent while
// the turn is still preparing its request, it would be queued just the same,
// and then rightly taken into that request at the run's boundary before the
// call, leaving the queue empty again.
func TestSendToABusyConversationIsQueued(t *testing.T) {
	const id = "conv-send-busy"
	store := newHeldStore(t, id)
	storedConversation(t, store, id)
	first := reply("first answer")
	first.PauseBeforeReturn = true
	gate := newMockPauseGate(t)
	m := gatedSendManager(t, store, newFakeClock(), gate, first, reply("second answer"))

	w := sendTo(t, m, store, id, SendMessageMessage{Text: "first"})
	gate.reached(t, w)()
	sendTo(t, m, store, id, SendMessageMessage{Text: "second"})
	requireLabels(t, "the queue", queuedLabels(t, w, ""), []string{"second"})
}

// TestHeldSendToAConversationWaits: a send carrying a time waits in the queue
// for it, and the conversation's timer is armed for that time.
func TestHeldSendToAConversationWaits(t *testing.T) {
	const id = "conv-send-held"
	store := newHeldStore(t, id)
	storedConversation(t, store, id)
	fc := newFakeClock()
	m := sendManager(t, store, fc, reply("good morning to you"))

	at := fakeEpoch.Add(time.Hour)
	w := sendTo(t, m, store, id, SendMessageMessage{Text: "good morning", NotBefore: at.UnixMilli()})
	requireLabels(t, "the queue", queuedLabels(t, w, ""), []string{"good morning"})
	if got := transcript(w); len(got) != 0 {
		t.Fatalf("transcript = %q, want nothing before the send's time", got)
	}
	fc.fire(fc.awaitArm(t, at))
	awaitTranscript(t, w, []string{ItemTypeUser + ":good morning", ItemTypeAssistant + ":good morning to you"})
}

// TestStopInterruptsAConversationsTurn: a stop ends the turn in flight, which
// would otherwise wait on its paused reply for ever. A stop to a conversation
// that is not loaded has nothing to stop, and loads nothing.
func TestStopInterruptsAConversationsTurn(t *testing.T) {
	const id, idle = "conv-stop", "conv-stop-unloaded"
	store := newHeldStore(t, id, idle)
	storedConversation(t, store, id)
	storedConversation(t, store, idle)
	paused := reply("never finished")
	paused.PauseBeforeReturn = true
	gate := newMockPauseGate(t)
	m := gatedSendManager(t, store, newFakeClock(), gate, paused)

	w := sendTo(t, m, store, id, SendMessageMessage{Text: "take your time"})
	gate.reached(t, w)()
	if !w.isActivelyRunning() {
		t.Fatal("precondition: the turn is not running while its reply is paused")
	}

	if err := m.StopConversation(context.Background(), id); err != nil {
		t.Fatalf("StopConversation: %v", err)
	}
	deadline := time.Now().Add(quiesceTimeout)
	for w.isActivelyRunning() {
		if time.Now().After(deadline) {
			t.Fatal("the turn was still running after the stop")
		}
		time.Sleep(5 * time.Millisecond)
	}

	if err := m.StopConversation(context.Background(), idle); err != nil {
		t.Fatalf("StopConversation of an unloaded conversation: %v", err)
	}
	if m.Get(idle) != nil {
		t.Error("stopping a conversation nobody had loaded loaded it")
	}
}
