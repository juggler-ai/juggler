//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"strings"
	"testing"
	"time"
)

// Writing a conversation's document holds up nothing else in the project,
// however slow the disk — except what would move the folder being written to,
// and Shutdown, after which nothing may write.
func TestASlowDocumentWriteHoldsUpOnlyItsOwnFolder(t *testing.T) {
	started, release := make(chan struct{}, 2), make(chan struct{})
	previous := convDocWriter
	convDocWriter = func(dir string, data []byte) error {
		started <- struct{}{}
		<-release
		return previous(dir, data)
	}
	t.Cleanup(func() { convDocWriter = previous })

	mgr, err := NewSessionManagerForPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	id, _, err := mgr.CreateConversation("Slow")
	if err != nil {
		t.Fatal(err)
	}

	// background runs fn, and returns a channel closed when it has returned.
	background := func(fn func()) <-chan struct{} {
		done := make(chan struct{})
		go func() { defer close(done); fn() }()
		return done
	}
	finishes := func(done <-chan struct{}, what string) {
		t.Helper()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatalf("%s never finished:\n%s", what, stillRunning())
		}
	}
	// waits returns once the call behind done is blocked in frame, read off its
	// goroutine's stack, and fails the test if the call returns instead.
	waits := func(done <-chan struct{}, what, frame string) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
			select {
			case <-done:
				t.Fatalf("%s did not wait for the write under way", what)
			default:
			}
			stacks := stillRunning()
			for _, stack := range strings.Split(stacks, "\n\n") {
				if strings.Contains(stack, t.Name()) && strings.Contains(stack, frame) {
					return
				}
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s neither returned nor waited in %s:\n%s", what, frame, stacks)
			}
		}
	}
	// startSave begins a save of id, and returns with its write under way.
	startSave := func(id string) <-chan struct{} {
		saving := background(func() {
			if saved, err := mgr.SaveConversationBinaryIfOwned(id, []byte("doc")); err != nil || !saved {
				t.Errorf("save = %v, %v; want it written", saved, err)
			}
		})
		<-started
		return saving
	}

	saving := startSave(id)
	finishes(background(func() {
		mgr.ConvDir(id)
		if _, _, err := mgr.CreateConversation("Other"); err != nil {
			t.Error(err)
		}
	}), "a read and a create during the write")
	release <- struct{}{}
	finishes(saving, "the save")

	ephemeral, _, err := mgr.CreateEphemeralConversation("Run", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, mover := range []struct {
		what, id string
		move     func() error
		gone     bool
	}{
		{"renaming", id, func() error { _, err := mgr.RenameConversation(id, "Renamed"); return err }, false},
		{"binning", id, func() error { return mgr.BinConversation(id) }, true},
		{"deleting", id, func() error { return mgr.DeleteConversation(id, true) }, true},
		{"deleting an ephemeral", ephemeral, func() error { return mgr.DeleteEphemeralConversation(ephemeral) }, true},
	} {
		saving := startSave(mover.id)
		moving := background(func() {
			if err := mover.move(); err != nil {
				t.Errorf("%s: %v", mover.what, err)
			}
		})
		waits(moving, mover.what, "holdConvFolder")
		release <- struct{}{}
		finishes(saving, "the save")
		finishes(moving, mover.what)
		if !mover.gone {
			continue
		}
		// A save arriving once the folder has gone writes nothing.
		if saved, err := mgr.SaveConversationBinaryIfOwned(mover.id, []byte("late")); err != nil || saved {
			t.Fatalf("a save after %s = %v, %v; want it refused", mover.what, saved, err)
		}
		if mover.what == "binning" {
			if err := mgr.RestoreConversation(id); err != nil {
				t.Fatal(err)
			}
		}
	}

	last, _, err := mgr.CreateConversation("Last")
	if err != nil {
		t.Fatal(err)
	}
	saving = startSave(last)
	stopping := background(mgr.Shutdown)
	waits(stopping, "Shutdown", "sync.(*WaitGroup).Wait")
	release <- struct{}{}
	finishes(saving, "the save")
	finishes(stopping, "Shutdown")
}
