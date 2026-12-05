//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"fmt"
	"io"
	"net/http"

	"juggler/cmd/juggler/server/handlers"
)

// handleHealthRetire is the authenticated conditional shutdown handshake. A 202
// means worker actors are quiesced and admission is irreversibly closed, not
// merely that an earlier activity sample looked idle; 409 means something holds
// the session and every worker has resumed. The decision runs to its end
// whether or not the caller stays: the answer is written before shutdown
// begins, and a caller that has gone learns a commit from this process's exit.
func (s *Server) handleHealthRetire(w http.ResponseWriter, r *http.Request) {
	_, _ = io.Copy(io.Discard, http.MaxBytesReader(w, r.Body, 1<<10))
	// A browser test queued on a test server holds it like a turn: its window
	// may still be loading, and has no viewer to show for it yet.
	if s.testLanesHold() {
		handlers.WriteJSON(w, r, http.StatusConflict, map[string]any{"status": "held"})
		return
	}
	// A running held background task holds the session as a running turn does:
	// retiring would stop it, and nobody would be asked — a session retires
	// because nobody is looking at it. A viewed one does not: it is there for a
	// view, and nobody is looking. Checked before the workers are asked; a task
	// starting after this runs inside a tool call, whose turn holds.
	if len(s.heldBackgroundTasks()) > 0 {
		handlers.WriteJSON(w, r, http.StatusConflict, map[string]any{"status": "held"})
		return
	}
	// The spawner waits on the decision for as long as it goes on reporting
	// progress (lifecycleProgress), and stops a child that goes quiet in it.
	report := s.lifecycleProgress
	if report == nil {
		report = func(string) {}
	}
	report("retiring: deciding")
	accepted := true
	if s.workerManager != nil {
		var err error
		accepted, err = s.workerManager.TryRetire(func(answered, total int) {
			report(fmt.Sprintf("retiring: %d of %d conversations idle", answered, total))
		})
		if err != nil {
			handlers.WriteJSON(w, r, http.StatusServiceUnavailable, map[string]any{"status": "unavailable"})
			return
		}
	}
	if !accepted {
		handlers.WriteJSON(w, r, http.StatusConflict, map[string]any{"status": "held"})
		return
	}
	handlers.WriteJSON(w, r, http.StatusAccepted, map[string]any{"status": "retiring"})
	s.initiateShutdown()
}
