//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

// A user item a slash command sent keeps the command it came from. Its content
// is the expanded prompt, so this marker is the only record that the user ran
// `/name args` — and nothing shows it missing: the message reads the same
// either way.

import (
	"testing"
	"time"

	ycrdt "github.com/skyterra/y-crdt"
)

// userItemCommand is the slash command on the root's only user item, read back
// from the document.
func userItemCommand(t *testing.T, w *ConversationWorker) *SlashCommandRef {
	t.Helper()
	var users []ConversationItem
	for _, it := range w.doc.GetItems() {
		if it.Type == ItemTypeUser {
			users = append(users, it)
		}
	}
	if len(users) != 1 {
		t.Fatalf("got %d user items, want 1", len(users))
	}
	return users[0].SlashCommand
}

func requireCommand(t *testing.T, got *SlashCommandRef, name, args string) {
	t.Helper()
	if got == nil || got.Name != name || got.Args != args {
		t.Fatalf("slashCommand = %+v, want {%s %s}", got, name, args)
	}
}

// TestSlashCommandSendIsMarked: a command's send, delivered at once or held
// and fired later, writes a user item that names the command.
func TestSlashCommandSendIsMarked(t *testing.T) {
	cmd := &SlashCommandRef{Name: "issue", Args: "#231"}

	t.Run("immediate", func(t *testing.T) {
		const id = "conv-slash-now"
		store := newHeldStore(t, id)
		storedConversation(t, store, id)
		m := sendManager(t, store, newFakeClock(), reply("on it"))
		w := sendTo(t, m, store, id, SendMessageMessage{Text: "Investigate #231", SlashCommand: cmd})
		awaitTranscript(t, w, []string{ItemTypeUser + ":Investigate #231", ItemTypeAssistant + ":on it"})
		requireCommand(t, userItemCommand(t, w), "issue", "#231")
	})

	t.Run("held", func(t *testing.T) {
		const id = "conv-slash-held"
		store := newHeldStore(t, id)
		storedConversation(t, store, id)
		fc := newFakeClock()
		m := sendManager(t, store, fc, reply("on it"))
		at := fakeEpoch.Add(time.Hour)
		w := sendTo(t, m, store, id, SendMessageMessage{Text: "Investigate #231", SlashCommand: cmd, NotBefore: at.UnixMilli()})
		fc.fire(fc.awaitArm(t, at))
		awaitTranscript(t, w, []string{ItemTypeUser + ":Investigate #231", ItemTypeAssistant + ":on it"})
		requireCommand(t, userItemCommand(t, w), "issue", "#231")
	})

	t.Run("typed", func(t *testing.T) {
		const id = "conv-slash-typed"
		store := newHeldStore(t, id)
		storedConversation(t, store, id)
		m := sendManager(t, store, newFakeClock(), reply("hi"))
		w := sendTo(t, m, store, id, SendMessageMessage{Text: "hello"})
		awaitTranscript(t, w, []string{ItemTypeUser + ":hello", ItemTypeAssistant + ":hi"})
		if got := userItemCommand(t, w); got != nil {
			t.Fatalf("a typed message carries slashCommand %+v", got)
		}
	})
}

// TestSlashCommandSubthreadIsMarked: a subthread command's createThread
// request carries the command, and the thread's invocation message is stamped
// with it.
func TestSlashCommandSubthreadIsMarked(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	pushRequestedEntry(t, w, "createThread", "r1", func(req *ycrdt.YMap) {
		req.Set("goal", "Review")
		req.Set("prompt", "Review PR 42")
		req.Set("slashCommand", ycrdt.Object{"name": "review", "args": "42"})
	})
	snap := w.snapshotPendingEntries()
	if len(snap) != 1 {
		t.Fatalf("got %d entries, want 1", len(snap))
	}
	requireCommand(t, snap[0].slashCommand, "review", "42")

	msg := invocationMessage(threadSpec{Prompt: "Review PR 42", SlashCommand: snap[0].slashCommand}, toolSpawn{})
	requireCommand(t, msg.SlashCommand, "review", "42")
}
