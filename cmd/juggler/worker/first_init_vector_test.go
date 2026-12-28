//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"juggler/cmd/juggler/core"
)

// A viewer making its first sync of a large conversation fetches the saved
// document over HTTP in resumable pieces, then inits with that document's state
// vector. The init that loads the conversation into its worker must honour the
// vector the way an attach to a running worker does: only the difference, to
// the viewer alone. Broadcasting full state there sent a phone the whole
// document — tens of megabytes — on every reconnect, and every other client too.

// yjsSyncBytes returns the payload of every yjs-sync among frames.
func yjsSyncBytes(t *testing.T, frames [][]byte) [][]byte {
	t.Helper()
	var out [][]byte
	for _, raw := range frames {
		var msg YjsSyncMessage
		if json.Unmarshal(raw, &msg) == nil && msg.Type == "yjs-sync" {
			out = append(out, msg.Bytes)
		}
	}
	return out
}

func totalLen(parts [][]byte) (n int) {
	for _, p := range parts {
		n += len(p)
	}
	return n
}

func TestFirstInitWithStateVectorAnswersTheRequesterWithADelta(t *testing.T) {
	const convID = "conv-first-vector"
	bulk := strings.Repeat("a long tool result ", 20_000)

	// The saved document, as a previous worker left it.
	saved := NewConversationDocument(convID, "user:earlier")
	saved.AppendMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: "bulk", Content: bulk})
	saved.AppendMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: "tail", Content: attachedContent})
	file := saved.ToState()
	convDir := t.TempDir()
	if err := os.WriteFile(core.ConvDocPath(convDir), file, 0o644); err != nil {
		t.Fatal(err)
	}

	w := NewConversationWorker(convID, "user:test")
	w.SetPathProvider(func(string) (string, bool) { return convDir, true })
	w.currentRun().Start(context.Background())
	t.Cleanup(w.currentRun().Stop)

	engine := newMsgChan()
	w.SetCallback("engine", engine.callback)
	w.SetEngineClientID("engine")
	viewer := newMsgChan()
	w.SetCallback("viewer", viewer.callback)
	bystander := newMsgChan()
	w.SetCallback("bystander", bystander.callback)

	// The viewer already holds the file, fetched over HTTP.
	client := NewConversationDocument(convID, "user:client")
	if err := client.ApplySyncUpdate(file); err != nil {
		t.Fatal(err)
	}
	init, err := json.Marshal(InitMessage{
		Type:         "init",
		Conversation: SerializedConversation{ID: convID, LoadFromDisk: true},
		Config:       WorkerConfig{ProjectPath: convDir},
		StateVector:  client.GetStateVector(),
	})
	if err != nil {
		t.Fatal(err)
	}
	w.SendFromClient("viewer", "init", init)

	viewerFrames := rawFramesUntilBarrier(t, w, viewer)
	sawReady := false
	for _, raw := range viewerFrames {
		if strings.Contains(string(raw), `"type":"ready"`) {
			sawReady = true
		}
	}
	if !sawReady {
		t.Fatal("the init was never answered with ready")
	}
	updates := yjsSyncBytes(t, viewerFrames)
	if got := totalLen(updates); got >= len(file)/10 {
		t.Fatalf("the requester was sent %d bytes of a %d-byte document it already held; its state vector must reduce that to a delta", got, len(file))
	}
	for _, u := range updates {
		if err := client.ApplySyncUpdate(u); err != nil {
			t.Fatalf("applying the delta: %v", err)
		}
	}
	if !reflect.DeepEqual(client.GetItems(), w.Document().GetItems()) {
		t.Fatal("after the delta the viewer's items differ from the worker's")
	}
	for _, key := range []string{keyActivatedStrategyID, keyUndoState} {
		if !reflect.DeepEqual(client.GetMetadata(key), w.Document().GetMetadata(key)) {
			t.Fatalf("after the delta the viewer's %s differs from the worker's: %v vs %v", key, client.GetMetadata(key), w.Document().GetMetadata(key))
		}
	}

	if got := totalLen(yjsSyncBytes(t, rawFramesUntilBarrier(t, w, bystander))); got >= len(file)/10 {
		t.Fatalf("another client was sent %d bytes of the %d-byte document someone else loaded", got, len(file))
	}

	// The engine still ends up holding the whole document.
	engineDoc := NewConversationDocument(convID, "user:engine")
	for _, u := range yjsSyncBytes(t, rawFramesUntilBarrier(t, w, engine)) {
		if err := engineDoc.ApplySyncUpdate(u); err != nil {
			t.Fatalf("applying what the engine was sent: %v", err)
		}
	}
	if !reflect.DeepEqual(engineDoc.GetItems(), w.Document().GetItems()) {
		t.Fatal("the engine was not seeded with the conversation it must execute tools for")
	}
}
