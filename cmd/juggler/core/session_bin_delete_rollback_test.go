//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// rollbackFixture is a manager holding two conversations, the second of them
// active, whose bin or delete a test is about to make fail.
type rollbackFixture struct {
	store        *FileSessionStore
	mgr          *SessionManager
	keep, target string
	order        []string
}

func newRollbackFixture(t *testing.T) rollbackFixture {
	t.Helper()
	store, dir := newStoreForTest(t)
	mgr := startManager(store, dir)
	t.Cleanup(mgr.Shutdown)
	keep, _, err := mgr.CreateConversation("Keep")
	if err != nil {
		t.Fatal(err)
	}
	target, _, err := mgr.CreateConversation("Target")
	if err != nil {
		t.Fatal(err)
	}
	if err := mgr.Update(func(s *Session) error {
		s.ActiveConversationID = target
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return rollbackFixture{store: store, mgr: mgr, keep: keep, target: target,
		order: mgr.GetSession().ConversationOrder}
}

// assertUntouched checks that a failed bin or delete left the conversation
// where it was: in the live session, its folder still listed and saveable, and
// written by the next session save. session.json is read raw, because a load
// re-adopts a folder the order leaves out and would hide the omission.
func (f rollbackFixture) assertUntouched(t *testing.T) {
	t.Helper()
	sess := f.mgr.GetSession()
	if !slices.Equal(sess.ConversationOrder, f.order) {
		t.Fatalf("live order after the failure = %v, want %v", sess.ConversationOrder, f.order)
	}
	if sess.ActiveConversationID != f.target {
		t.Fatalf("active conversation after the failure = %q, want %q", sess.ActiveConversationID, f.target)
	}
	if _, ok := f.mgr.ConvDir(f.target); !ok {
		t.Fatalf("%s left the index although its folder is still in place", f.target)
	}
	if saved, err := f.mgr.SaveConversationBinaryIfOwned(f.target, []byte("doc")); err != nil || !saved {
		t.Fatalf("a save of %s after the failure: saved=%v err=%v, want it written", f.target, saved, err)
	}

	if err := f.mgr.Update(func(*Session) error { return nil }); err != nil {
		t.Fatalf("a later session save: %v", err)
	}
	data, err := os.ReadFile(f.store.sessionGlobalsPath())
	if err != nil {
		t.Fatal(err)
	}
	var onDisk struct {
		ConversationOrder []string `json:"conversationOrder"`
	}
	if err := json.Unmarshal(data, &onDisk); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(onDisk.ConversationOrder, f.order) {
		t.Fatalf("session.json order after a later save = %v, want %v", onDisk.ConversationOrder, f.order)
	}
}

// A bin, or a delete, that fails must leave the session exactly as it was. The
// handler answers it with an error and broadcasts nothing, so a session that
// had already dropped the id would leave a conversation still on disk out of
// every GET /session — and the next save of the session would write that down.
func TestFailedBinOrDeleteKeepsTheConversation(t *testing.T) {
	t.Run("bin whose move fails", func(t *testing.T) {
		f := newRollbackFixture(t)
		dir, _ := f.store.ConvDir(f.target)
		// The folder's place in the bin is taken by a non-empty folder, so the
		// rename into it fails on every platform.
		blocker := filepath.Join(f.store.binDir(), filepath.Base(dir))
		if err := os.MkdirAll(blocker, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(blocker, "x"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := f.mgr.BinConversation(f.target); err == nil {
			t.Fatal("BinConversation succeeded with its place in the bin taken")
		}
		if _, err := os.Stat(dir); err != nil {
			t.Fatalf("the folder moved although the bin failed: %v", err)
		}
		f.assertUntouched(t)
	})

	t.Run("bin whose session save fails", func(t *testing.T) {
		f := newRollbackFixture(t)
		dir, _ := f.store.ConvDir(f.target)
		// session.json turned into a non-empty folder: the save's rename onto it
		// fails, after the conversation's folder has moved.
		globals := f.store.sessionGlobalsPath()
		if err := os.Remove(globals); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(globals, "x"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := f.mgr.BinConversation(f.target); err == nil {
			t.Fatal("BinConversation succeeded with session.json unwritable")
		}
		if _, err := os.Stat(dir); err != nil {
			t.Fatalf("the folder was left in the bin although the bin failed: %v", err)
		}
		if list := f.mgr.ListBinnedConversations(); len(list) != 0 {
			t.Fatalf("the bin lists %v after a bin that failed", list)
		}
		if err := os.RemoveAll(globals); err != nil {
			t.Fatal(err)
		}
		f.assertUntouched(t)
	})

	t.Run("delete whose removal fails", func(t *testing.T) {
		f := newRollbackFixture(t)
		dir, _ := f.store.ConvDir(f.target)
		failing := errors.New("folder held")
		prev := removeConvFolder
		removeConvFolder = func(string, bool) error { return failing }
		t.Cleanup(func() { removeConvFolder = prev })

		if err := f.mgr.DeleteConversation(f.target, false); !errors.Is(err, failing) {
			t.Fatalf("DeleteConversation err = %v, want %v", err, failing)
		}
		removeConvFolder = prev
		if _, err := os.Stat(dir); err != nil {
			t.Fatalf("the folder went although the delete failed: %v", err)
		}
		f.assertUntouched(t)
	})
}

// A session write that fails leaves the live session as it was, whether the
// mutation itself refused, the result failed validation, or the save failed:
// otherwise the change the caller was told failed is written by the next
// unrelated save, and an invalid session refuses every save after it.
func TestFailedSessionWriteLeavesTheSessionAsItWas(t *testing.T) {
	store, dir := newStoreForTest(t)
	mgr := startManager(store, dir)
	t.Cleanup(mgr.Shutdown)
	id, _, err := mgr.CreateConversation("A")
	if err != nil {
		t.Fatal(err)
	}
	want := mgr.GetSession().ConversationOrder

	refused := errors.New("refused")
	if err := mgr.Update(func(s *Session) error {
		s.ConversationOrder = append(s.ConversationOrder, "conv_extra")
		return refused
	}); !errors.Is(err, refused) {
		t.Fatalf("Update err = %v, want %v", err, refused)
	}
	if got := mgr.GetSession().ConversationOrder; !slices.Equal(got, want) {
		t.Fatalf("order after a refused Update = %v, want %v", got, want)
	}

	if err := mgr.Update(func(s *Session) error {
		s.ConversationOrder = nil
		return nil
	}); err == nil {
		t.Fatal("Update accepted a session without a conversation order")
	}
	if got := mgr.GetSession().ConversationOrder; !slices.Equal(got, want) {
		t.Fatalf("order after an invalid Update = %v, want %v", got, want)
	}

	if err := mgr.Update(func(s *Session) error {
		s.ActiveConversationID = ""
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	globals := store.sessionGlobalsPath()
	if err := os.Remove(globals); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(globals, "x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Update(func(s *Session) error {
		s.ActiveConversationID = id
		return nil
	}); err == nil {
		t.Fatal("Update succeeded with session.json unwritable")
	}
	if got := mgr.GetSession().ActiveConversationID; got != "" {
		t.Fatalf("active conversation after a failed save = %q, want it unset", got)
	}
}
