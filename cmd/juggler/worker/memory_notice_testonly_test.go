//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// memoryWorker is a held-send worker whose conversation began with a memory
// block of chars characters, as the memory item records it at seed time.
func memoryWorker(t *testing.T, id string, chars int, replies ...string) *ConversationWorker {
	t.Helper()
	w := heldSendWorker(t, id, newFakeClock(), replies...)
	w.doc.AppendMessage(ConversationItem{
		Type:   "memory",
		ItemID: "mem-1",
		Data:   json.RawMessage(fmt.Sprintf(`{"chars":%d}`, chars)),
	})
	return w
}

// TestLargeMemoryIsNoticedOnceAtTheFirstTurn: a conversation that began with a
// large project memory says so in the transcript, once, behind the message of
// its first turn — never before it, where a notice would make the new
// conversation read as started — with the Memory pin as its one fix.
func TestLargeMemoryIsNoticedOnceAtTheFirstTurn(t *testing.T) {
	w := memoryWorker(t, "conv-memory-notice", 50_000, "first", "second")
	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "one"})
	w.quiesce(t)
	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "two"})
	w.quiesce(t)

	var labels []string
	var notice ConversationItem
	for _, it := range w.doc.GetItems() {
		labels = append(labels, it.Type)
		if it.Type == ItemTypeNotice {
			notice = it
		}
	}
	requireLabels(t, "item types", labels, []string{
		"memory", ItemTypeUser, ItemTypeNotice, ItemTypeAssistant, ItemTypeUser, ItemTypeAssistant,
	})

	summary, content := assertNoticeMessages(t, notice)
	if summary.Params["chars"] != 50_000 && fmt.Sprint(summary.Params["chars"]) != "50000" {
		t.Errorf("summary params = %v, want the memory's 50000 characters", summary.Params)
	}
	if !strings.Contains(notice.Summary, "50,000 characters") {
		t.Errorf("summary %q should state the size", notice.Summary)
	}
	for _, want := range []string{"Memory pin", "agent", "MEMORY.md", "new conversation"} {
		if !strings.Contains(notice.Content, want) {
			t.Errorf("detail should say what can be done (%q): %q", want, notice.Content)
		}
	}
	if content.IsZero() {
		t.Error("the detail rides as a message, for the panel to translate")
	}
	var data struct {
		Pin struct {
			Type string `json:"type"`
		} `json:"pin"`
	}
	if err := json.Unmarshal(notice.Data, &data); err != nil || data.Pin.Type != "memory" {
		t.Errorf("notice data %s should name the Memory pin as its fix", notice.Data)
	}
}

// TestSmallMemoryIsNotNoticed: memory under the threshold, or none at all, is
// not worth a word.
func TestSmallMemoryIsNotNoticed(t *testing.T) {
	w := memoryWorker(t, "conv-memory-small", largeMemoryNoticeChars, "fine")
	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "one"})
	w.quiesce(t)
	for _, it := range w.doc.GetItems() {
		if it.Type == ItemTypeNotice {
			t.Fatalf("memory of %d characters is at the threshold, not past it: %+v", largeMemoryNoticeChars, it)
		}
	}
}

// TestLargeMemoryNoticeIsTheRootsAlone: a sub-thread starts with a copy of its
// parent's memory item, and the conversation has already said its piece; a
// sub-thread's turn says nothing.
func TestLargeMemoryNoticeIsTheRootsAlone(t *testing.T) {
	w := NewConversationWorker("conv-memory-sub", "user:test")
	defer w.doc.Destroy()
	w.doc.AppendMessage(ConversationItem{Type: "memory", ItemID: "mem-1", Data: json.RawMessage(`{"chars":50000}`)})
	r := w.currentRun()
	r.t.thread = threadContext{itemID: "sub-thread"}
	r.announceLargeMemory()
	for _, it := range w.doc.GetItems() {
		if it.Type == ItemTypeNotice {
			t.Fatalf("a sub-thread's turn must not notice the memory: %+v", it)
		}
	}
}
