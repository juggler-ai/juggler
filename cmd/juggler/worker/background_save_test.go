//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	ycrdt "github.com/skyterra/y-crdt"
)

// heldSaves is a persistence callback whose writes can be held open, one at a
// time, the way a slow disk holds them.
type heldSaves struct {
	hold    atomic.Bool
	started chan struct{}
	release chan error
	count   atomic.Int64
	last    atomic.Pointer[[]byte]
}

func newHeldSaves() *heldSaves {
	return &heldSaves{started: make(chan struct{}, 100), release: make(chan error, 100)}
}

func (h *heldSaves) save(_ string, data []byte) error {
	h.count.Add(1)
	if h.hold.Load() {
		h.started <- struct{}{}
		if err := <-h.release; err != nil {
			return err
		}
	}
	h.last.Store(&data)
	return nil
}

// savedText reports whether the last document written holds text.
func (h *heldSaves) savedText(text string) bool {
	data := h.last.Load()
	return data != nil && strings.Contains(string(*data), text)
}

// await fails the test if ch says nothing in time.
func await[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(barrierBudget):
		t.Fatalf("timed out waiting for %s", what)
		panic("unreachable")
	}
}

// onLoop runs fn on the worker's run loop, as a save's next step would be.
func onLoop[T any](t *testing.T, w *ConversationWorker, fn func() T) T {
	t.Helper()
	answer := make(chan T, 1)
	w.saver.stepQueue <- func() { answer <- fn() }
	return await(t, answer, "the run loop")
}

// saveAsked reports whether the worker has asked for a save since this was last
// called, once it has dealt with everything it has been sent or has written. It
// reads the request and not the save, which the debounce of startCommandWorker
// never lets happen: so the answer does not depend on how long anything takes.
func saveAsked(t *testing.T, w *ConversationWorker) bool {
	t.Helper()
	for {
		// Handled behind every earlier message, and flushes the sync batcher.
		if err := w.SendAndWait(context.Background(), "ping", json.RawMessage("{}")); err != nil {
			t.Fatal(err)
		}
		var quiet bool
		asked := onLoop(t, w, func() bool {
			quiet = len(w.docChangeChan) == 0 && len(w.doc.updateSignal) == 0
			select {
			case <-w.saver.rearmQueue:
				return true
			default:
				return w.saver.debounceTimer != nil && w.saver.debounceTimer.Stop()
			}
		})
		if asked || quiet {
			return asked
		}
	}
}

// settle saves what the worker has written so far, until it writes no more.
func settle(t *testing.T, w *ConversationWorker) {
	t.Helper()
	for saveAsked(t, w) {
	}
	if err := w.FlushPersistence(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// flushing forces a save from a goroutine of its own, and returns its answer.
func flushing(w *ConversationWorker) <-chan error {
	answer := make(chan error, 1)
	go func() { answer <- w.FlushPersistence(context.Background()) }()
	return answer
}

// startCommandWorker returns a running worker whose document holds one running
// command, saving through saves only when forced to or when it stops, and the
// engine's copy of the document.
func startCommandWorker(t *testing.T, saves *heldSaves) (*ConversationWorker, *ConversationDocument) {
	t.Helper()
	w := NewConversationWorker("conv-save", "user:test")
	w.saver.debounce, w.saver.maxWait = time.Hour, time.Hour
	w.SetSaveBinary(saves.save)
	w.currentRun().Start(context.Background())
	t.Cleanup(func() {
		saves.hold.Store(false)
		select {
		case saves.release <- nil:
		default:
		}
		w.currentRun().Stop()
	})
	payload, err := json.Marshal(InitMessage{
		Type:         msgInit,
		Conversation: SerializedConversation{ID: "conv-save"},
		Config:       WorkerConfig{ProjectPath: t.TempDir()},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := w.SendAndWait(context.Background(), msgInit, payload); err != nil {
		t.Fatal(err)
	}
	w.doc.AppendMessage(ConversationItem{
		Type: ItemTypeToolAction, ItemID: "ta", ToolUseID: "tu", ToolName: "bash", State: StateRunning,
	})
	engine := NewConversationDocument("conv-save", "engine")
	if err := engine.ApplySyncUpdate(w.doc.ToState()); err != nil {
		t.Fatal(err)
	}
	settle(t, w)
	return w, engine
}

// engineWrites sets fields on the command's tool-action in the engine's copy and
// sends the change to the worker as the engine does.
func engineWrites(w *ConversationWorker, engine *ConversationDocument, fields map[string]any) {
	before := engine.GetStateVector()
	engine.UpdateToolActionFieldsRecursive("tu", fields)
	w.SendFromClient("engine", msgYjsSync, marshalYjsSync(engine.GetStateUpdate(before), true))
}

// A save's disk write holds up nothing in its conversation: the engine's word
// that a command has finished reaches the viewers while the write is still
// under way. Waiting for it left the panel timing a command that had ended.
func TestAToolResultIsNotHeldUpByASave(t *testing.T) {
	saves := newHeldSaves()
	w, engine := startCommandWorker(t, saves)
	viewer := newMsgChan()
	w.SetCallback("viewer", viewer.callback)
	quiesce(t, w, viewer)

	saves.hold.Store(true)
	flushing(w)
	await(t, saves.started, "a save to begin")
	quiesce(t, w, viewer)

	engineWrites(w, engine, map[string]any{keyState: StateCompleted, keyResult: map[string]any{"content": "the result"}})
	if got := waitForYjsSync(t, viewer); len(got) == 0 {
		t.Fatal("the viewer was sent an empty sync")
	}
}

// What a running command prints is not by itself worth a save, which rewrites
// the whole conversation: a chatty command would have it rewritten for as long
// as it ran. The output still counts as unsaved, so the next save and the one at
// shutdown carry it.
func TestLiveOutputAloneIsNotSaved(t *testing.T) {
	saves := newHeldSaves()
	w, engine := startCommandWorker(t, saves)

	// The browser writes the preview as a nested Y.Map, and a plain object is
	// the same preview.
	nested := ycrdt.NewYMap(nil)
	nested.Set(keyOutput, "one")
	for _, preview := range []any{nested, map[string]any{keyOutput: "one two"}} {
		engineWrites(w, engine, map[string]any{keyDisplayData: preview})
		if saveAsked(t, w) {
			t.Fatalf("a command's live output, sent as a %T, asked for a save", preview)
		}
	}
	w.currentRun().Stop()
	if !saves.savedText("one two") {
		t.Fatal("the save at shutdown lacks the command's latest output")
	}
}

// Anything else the engine derives is state: the claim that says a command is
// running is sent the same way its output is, and is saved without being asked.
func TestAnEngineDerivedStateChangeIsSaved(t *testing.T) {
	w, engine := startCommandWorker(t, newHeldSaves())
	engineWrites(w, engine, map[string]any{keyExecutor: "an engine"})
	if !saveAsked(t, w) {
		t.Fatal("the engine's state change did not ask for a save")
	}
}

// A sync that arrives before one it depends on changes nothing yet, and the
// document holds it until the other comes. It is an edit all the same, and must
// be saved. A sync the document already has is nothing to save.
func TestASyncHeldForAnEarlierOneIsSaved(t *testing.T) {
	for _, engineDerived := range []bool{true, false} {
		saves := newHeldSaves()
		w, client := startCommandWorker(t, saves)
		w.SendFromClient("client", msgYjsSync, marshalYjsSync(client.ToState(), engineDerived))
		if saveAsked(t, w) || w.saver.isUnsaved() {
			t.Fatal("a sync the document already had left it unsaved")
		}

		client.SetMetadata("note", "lost on the way")
		before := client.GetStateVector()
		client.SetMetadata("note", "arrived early")
		early := marshalYjsSync(client.GetStateUpdate(before), engineDerived)
		w.SendFromClient("client", msgYjsSync, early)
		if !saveAsked(t, w) {
			t.Fatalf("a sync held for an earlier one did not ask for a save (engineDerived=%v)", engineDerived)
		}
		settle(t, w)
		w.SendFromClient("client", msgYjsSync, early)
		if saveAsked(t, w) {
			t.Fatal("a held sync sent again asked for another save")
		}
		if !saves.savedText("arrived early") {
			t.Fatal("the save lacks the held sync")
		}
	}
}

// A background task's output is live output too, though the worker writes it;
// the task ending is not.
func TestABackgroundTasksOutputAloneIsNotSaved(t *testing.T) {
	w, _ := startCommandWorker(t, newHeldSaves())
	record := func(status, output string) {
		t.Helper()
		payload, err := json.Marshal(map[string]any{"taskId": "bg", "toolUseId": "tu", "status": status, "output": output})
		if err != nil {
			t.Fatal(err)
		}
		if err := w.SendAndWait(context.Background(), msgBackgroundTaskSnapshot, payload); err != nil {
			t.Fatal(err)
		}
	}
	record("running", "")
	settle(t, w)

	record("running", "listening")
	if saveAsked(t, w) {
		t.Fatal("a background task's output asked for a save")
	}
	if !w.saver.isUnsaved() {
		t.Fatal("a background task's output does not count as unsaved")
	}
	record("completed", "listening")
	if !saveAsked(t, w) {
		t.Fatal("the task's end did not ask for a save")
	}
}

// A change made while a save is being written is not in it, so it gets a save of
// its own afterwards. A forced save asked for meanwhile answers with the outcome
// of its own write, not of the one it found under way; and a write that failed
// leaves the document unsaved, for the stop to write.
func TestAChangeDuringASaveIsSavedAfterIt(t *testing.T) {
	saves := newHeldSaves()
	w, _ := startCommandWorker(t, saves)
	saves.hold.Store(true)
	first := flushing(w)
	await(t, saves.started, "a save to begin")

	w.doc.SetMetadata("note", "made during the write")
	second := flushing(w)
	for deadline := time.Now().Add(barrierBudget); onLoop(t, w, func() int { return len(w.saver.nextSaveWaiters) }) == 0; {
		if time.Now().After(deadline) {
			t.Fatal("a save forced during a write was not put behind it")
		}
	}
	if len(second) != 0 || len(saves.started) != 0 {
		t.Fatal("a save forced during a write did not wait for it")
	}
	saves.release <- nil
	if err := await(t, first, "the first save's answer"); err != nil {
		t.Fatal(err)
	}
	await(t, saves.started, "the forced save's own write")
	failure := errors.New("disk full")
	saves.hold.Store(false)
	saves.release <- failure
	if err := await(t, second, "the forced save's answer"); !errors.Is(err, failure) {
		t.Fatalf("the forced save answered %v, want its write's error", err)
	}
	w.currentRun().Stop()
	if !saves.savedText("made during the write") {
		t.Fatal("the save at shutdown lacks the change made during an earlier write")
	}
}

// The flush-persistence message is the quit handshake's barrier: its ack tells
// the client the state is on disk. A write that failed answers with the failure,
// or a window closing on a full disk would go believing its drafts saved.
func TestAFailedFlushIsAnsweredAsAFailure(t *testing.T) {
	saves := newHeldSaves()
	w, _ := startCommandWorker(t, saves)
	viewer := newMsgChan()
	w.SetCallback("viewer", viewer.callback)
	quiesce(t, w, viewer)

	saves.hold.Store(true)
	w.SendFromClient("viewer", msgFlushPersistence, json.RawMessage(`{"ackId":"quit-flush"}`))
	await(t, saves.started, "the flush's write to begin")
	saves.hold.Store(false)
	saves.release <- errors.New("disk full")

	for {
		ack := viewer.waitForType(t, string(msgAck))
		if ack["ackId"] != "quit-flush" {
			continue
		}
		if reason, _ := ack["error"].(string); !strings.Contains(reason, "disk full") {
			t.Fatalf("a flush whose write failed was answered %v, want an error naming the failure", ack)
		}
		return
	}
}

// A forced save answers with its own outcome even when the worker begins to stop
// during its write: a caller about to read the file must not read an old one.
func TestAForcedSaveOutlastsTheStartOfAStop(t *testing.T) {
	saves := newHeldSaves()
	w, _ := startCommandWorker(t, saves)
	saves.hold.Store(true)
	flushed := flushing(w)
	await(t, saves.started, "the forced save to begin")
	w.beginStop()
	failure := errors.New("disk full")
	saves.hold.Store(false)
	saves.release <- failure
	if err := await(t, flushed, "the forced save's answer"); !errors.Is(err, failure) {
		t.Fatalf("the forced save answered %v, want its write's error", err)
	}
}
