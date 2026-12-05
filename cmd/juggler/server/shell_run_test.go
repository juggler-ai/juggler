//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"testing"
)

// A finished shell releases its context. The engine's is bounded by the
// server's lifetime, so one left uncancelled holds itself and the goroutine
// watching for shutdown until the server exits — one of each per command the
// agent ever ran.
func TestShellRun_CompletionReleasesItsContext(t *testing.T) {
	for _, role := range []ClientRole{ClientRoleEngine, ClientRoleViewer} {
		t.Run(string(role), func(t *testing.T) {
			s := newTestServerState(t)
			completeHere := make(chan string, 1)

			run, ok := s.startShellRun(role, context.Background(), testWSClient("c1"), "sh1", completeHere)
			if !ok {
				t.Fatal("the shell was refused")
			}
			if run.ctx.Err() != nil {
				t.Fatal("the shell's context was cancelled before it ran")
			}
			run.complete("sh1")
			if run.ctx.Err() == nil {
				t.Error("the finished shell's context is still live")
			}
		})
	}
}

// Completion cancels only the run that finished. A later run given the same
// id — after the first was cancelled and before its completion landed — keeps
// running, so it cannot report itself cancelled.
func TestShellRun_CompletionLeavesALaterRunAlone(t *testing.T) {
	for _, role := range []ClientRole{ClientRoleEngine, ClientRoleViewer} {
		t.Run(string(role), func(t *testing.T) {
			s := newTestServerState(t)
			completeHere := make(chan string, 2)

			first, ok := s.startShellRun(role, context.Background(), testWSClient("c1"), "sh1", completeHere)
			if !ok {
				t.Fatal("the first shell was refused")
			}
			if !s.viewerCancelShell("sh1") {
				t.Fatal("the first shell was not registered")
			}
			second, ok := s.startShellRun(role, context.Background(), testWSClient("c1"), "sh1", completeHere)
			if !ok {
				t.Fatal("the second shell was refused")
			}
			first.complete("sh1")
			if second.ctx.Err() != nil {
				t.Error("the first shell's completion cancelled the second")
			}
			second.complete("sh1")
		})
	}
}
