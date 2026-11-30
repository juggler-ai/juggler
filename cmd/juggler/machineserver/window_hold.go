//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/msg"
)

// A window hold is a desktop window's claim on the project it shows, taken
// through its app's attachment (Client.HoldProject). A session's viewers are
// its page's sockets, and a page's socket goes whenever its timers do: a
// window behind others, minimised or on a sleeping machine has its timers
// starved, its child closes the socket it no longer hears from
// (viewerSilenceWindow), and a session idle for the grace with no viewer is
// retired — under a window that is still open, which wakes to a session gone.
// A hold keeps the project's session from that retirement while the window
// shows it, so its page finds the session there however long it went silent.
//
// A hold is on the project's link key, not on one session of it, so a session
// restarted, or opened afresh after a stop, is held as well. It holds only
// against retirement for want of a viewer (retireUnviewed): a stop still
// stops, and a session that keeps crashing is still given up on. It counts no
// viewer (Session.Viewers is the sockets alone) and no client: the hold rides
// on its attachment, which is the client, and ends with it — so a hold is
// bounded by the app's process being alive, as the attachment is, and never
// by time.

// windowHold is one standing hold: the attachment it was taken on, and the
// project key it holds.
type windowHold struct {
	attachment string
	key        string
}

// takeWindowHold records a hold on key for the attachment named att, and
// returns its id.
func (r *registry) takeWindowHold(att, key string) (id string) {
	id = mintAttachmentID()
	r.do(func(map[string]*sessionEntry) {
		if r.holds == nil {
			r.holds, r.held = map[string]windowHold{}, map[string]int{}
		}
		r.holds[id] = windowHold{attachment: att, key: key}
		r.held[key]++
	})
	return id
}

// releaseWindowHolds lets go of the holds that match, among those standing.
// A project whose last hold goes has its grace start now if it has no viewer
// either, so a session long unviewed is not retired the moment it is let go
// — its window may only have moved to a page of the same project.
func (r *registry) releaseWindowHolds(match func(id string, h windowHold) bool) {
	r.do(func(m map[string]*sessionEntry) {
		for id, h := range r.holds {
			if !match(id, h) {
				continue
			}
			delete(r.holds, id)
			if r.held[h.key]--; r.held[h.key] > 0 {
				continue
			}
			delete(r.held, h.key)
			now := time.Now()
			for _, e := range m {
				if e.key == h.key && e.viewers == 0 && e.State == SessionRunning {
					e.unviewedSince = now
				}
			}
		}
	})
}

// releaseWindowHold lets go of hold id, if attachment att holds it.
func (r *registry) releaseWindowHold(att, id string) {
	r.releaseWindowHolds(func(hid string, h windowHold) bool { return hid == id && h.attachment == att })
}

// releaseHoldsOf lets go of every hold attachment att holds, as it ends.
func (r *registry) releaseHoldsOf(att string) {
	r.releaseWindowHolds(func(_ string, h windowHold) bool { return h.attachment == att })
}

// maxHoldKey bounds a project key a hold names: a key is a folder's name and
// a short hash (projectKey).
const maxHoldKey = 512

// handleTakeHold takes a window hold on a project key for the attachment it
// names. POST /api/server/attach/{id}/holds {"key": "<project link key>"},
// answered {"hold": "<id>"}; 404 when the server holds no such attachment.
// The key need not have a session now: the window holds whichever session
// next serves it.
func (s *Server) handleTakeHold(w http.ResponseWriter, r *http.Request) {
	if s.callerKind(r) != "" {
		http.Error(w, "Forbidden: only local clients may hold a session", http.StatusForbidden)
		return
	}
	var req struct {
		Key string `json:"key"`
	}
	body, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<10))
	if err := json.Unmarshal(body, &req); err != nil {
		writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
		return
	}
	if req.Key == "" || len(req.Key) > maxHoldKey || strings.ContainsAny(req.Key, "/?#") {
		http.Error(w, "not a project key", http.StatusBadRequest)
		return
	}
	att := mux.Vars(r)["id"]
	if _, ok := s.attachments.Load(att); !ok {
		writeMessageError(w, http.StatusNotFound, msg.New("unknown attachment"))
		return
	}
	hold := s.reg.takeWindowHold(att, req.Key)
	// An attachment ending is taken out of the attachments before its holds are
	// released (handleAttach, checkAttachments), so a hold taken as it ended is
	// either among those released or sees it gone here.
	if _, ok := s.attachments.Load(att); !ok {
		s.reg.releaseWindowHold(att, hold)
		writeMessageError(w, http.StatusNotFound, msg.New("unknown attachment"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"hold": hold})
}

// handleReleaseHold lets go of one window hold of the attachment it names:
// 204, whether or not the hold still stood. DELETE
// /api/server/attach/{id}/holds/{hold}.
func (s *Server) handleReleaseHold(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	s.reg.releaseWindowHold(vars["id"], vars["hold"])
	w.WriteHeader(http.StatusNoContent)
}
