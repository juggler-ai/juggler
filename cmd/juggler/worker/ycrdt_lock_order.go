//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// The document-lock order check as test builds run it. Production builds
// compile ycrdt_lock_order_production.go instead, where it is a no-op.

//go:build !production

package worker

import (
	"fmt"
	"os"
	"runtime/debug"
	"sync"

	"juggler/internal/jlog"
)

// ycrdtHeldBy is the document lock each goroutine holds, by goroutine id.
var ycrdtHeldBy sync.Map

// checkYcrdtLockOrder ends the process when the calling goroutine already
// holds a document lock, and returns its goroutine id for noteYcrdtLockTaken.
//
// A goroutine holds one document's ycrdtMu at a time (ConversationDocument).
// Nothing orders the documents' locks, so two paths that each took a second
// one in the opposite order would deadlock both conversations, and only on the
// interleaving that brings them together; taking the same one again deadlocks
// at once. Either is reported here, on every path a test runs, rather than
// waited for. TestNoYcrdtHoldNamesAnotherDocument checks the same in the source,
// on paths no test runs, where it can see them.
//
// It exits rather than panicking because every goroutine that takes the lock
// recovers panics (a turn, a handler, a reducer pass), and a recovered
// violation is a test that passes.
func checkYcrdtLockOrder(m *watchedMutex) int64 {
	g := currentGoroutineID()
	if violation := ycrdtLockOrderViolation(m, g); violation != "" {
		jlog.Error("%s", violation)
		fmt.Fprintln(os.Stderr, violation)
		os.Exit(2)
	}
	return g
}

// ycrdtLockOrderViolation describes goroutine g taking m while it holds a
// document lock already, or is "" when it holds none.
func ycrdtLockOrderViolation(m *watchedMutex, g int64) string {
	held, ok := ycrdtHeldBy.Load(g)
	if !ok {
		return ""
	}
	if held == m {
		return fmt.Sprintf("[ycrdt lock order] goroutine %d took a document's ycrdtMu that it already holds; the lock is not reentrant, so it would wait for itself for ever\n%s",
			g, debug.Stack())
	}
	return fmt.Sprintf("[ycrdt lock order] goroutine %d took a document's ycrdtMu while holding another document's; nothing orders the two, so a path taking them the other way round would deadlock both conversations\n%s",
		g, debug.Stack())
}

// noteYcrdtLockTaken records that goroutine g holds m.
func noteYcrdtLockTaken(m *watchedMutex, g int64) {
	m.holder.Store(g)
	ycrdtHeldBy.Store(g, m)
}

// noteYcrdtLockReleased forgets m's holder. It reads the holder from m, not
// from the caller, because a lock may be released by a goroutine other than
// the one that took it.
func noteYcrdtLockReleased(m *watchedMutex) {
	if g := m.holder.Swap(0); g != 0 {
		ycrdtHeldBy.CompareAndDelete(g, m)
	}
}
