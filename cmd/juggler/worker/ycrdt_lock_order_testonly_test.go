//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

import (
	"strings"
	"testing"
)

// A goroutine holding one document's lock that takes another's, or its own
// again, is a violation (checkYcrdtLockOrder); one holding none is not, and a
// lock released by a goroutine other than the one that took it leaves the
// taker holding none.
func TestYcrdtLockOrderViolations(t *testing.T) {
	a := NewConversationDocument("conv-a", "user:test")
	defer a.Destroy()
	b := NewConversationDocument("conv-b", "user:test")
	defer b.Destroy()
	g := currentGoroutineID()

	if v := ycrdtLockOrderViolation(&b.ycrdtMu, g); v != "" {
		t.Fatalf("a goroutine holding no document lock was reported: %s", v)
	}

	a.ycrdtMu.Lock()
	second := ycrdtLockOrderViolation(&b.ycrdtMu, g)
	again := ycrdtLockOrderViolation(&a.ycrdtMu, g)
	a.ycrdtMu.Unlock()
	if !strings.Contains(second, "while holding another document's") {
		t.Errorf("taking b's lock while holding a's was reported as %q, want a second-document violation", second)
	}
	if !strings.Contains(again, "already holds") {
		t.Errorf("taking a's lock again while holding it was reported as %q, want a reentry violation", again)
	}
	if v := ycrdtLockOrderViolation(&b.ycrdtMu, g); v != "" {
		t.Errorf("a released lock still counts as held: %s", v)
	}

	a.ycrdtMu.Lock()
	released := make(chan struct{})
	go func() {
		a.ycrdtMu.Unlock()
		close(released)
	}()
	<-released
	if v := ycrdtLockOrderViolation(&b.ycrdtMu, g); v != "" {
		t.Errorf("a lock released on another goroutine still counts as held by its taker: %s", v)
	}
}
