//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"testing"
	"time"
)

// A hold of one conversation's document — a /compact fold on a long history
// holds it for as long as the copy takes — must not stop another conversation
// writing its own: a streaming turn there would stall for the whole fold. The
// write to b is made, and waited for, while a's lock is held.
func TestOneDocumentsHoldDoesNotBlockAnother(t *testing.T) {
	a := NewConversationDocument("conv-a", "user:test")
	defer a.Destroy()
	b := NewConversationDocument("conv-b", "user:test")
	defer b.Destroy()

	wrote := make(chan struct{})
	a.withYDoc(func() {
		go func() {
			b.SetMetadata("streamed", "token")
			close(wrote)
		}()
		select {
		case <-wrote:
		case <-time.After(30 * time.Second):
			t.Error("a write to one document waited on another document's lock")
		}
	})
	<-wrote
	if got, _ := b.GetMetadata("streamed").(string); got != "token" {
		t.Fatalf("b's metadata = %q, want the write that was made during a's hold", got)
	}
}
