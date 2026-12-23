//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"juggler/cmd/juggler/server/handlers"
	"juggler/cmd/juggler/worker"
)

// The activity topic is a viewer's, and only for the project itself: the
// engine plays no sounds, and there is no other key to ask for.
func TestActivityTopic_ViewersOnlyAndOnlyTheProject(t *testing.T) {
	s := newTestServerState(t)
	s.workerManager = worker.NewManager()
	t.Cleanup(s.workerManager.Shutdown)
	h := s.topicHub()
	if err := h.subscribe("v", ClientRoleViewer, activityTopicName, []string{""}); err != nil {
		t.Errorf("a viewer subscribing to activity: %v, want it taken", err)
	}
	if err := h.subscribe("e", ClientRoleEngine, activityTopicName, []string{""}); !errors.Is(err, errTopicRefused) {
		t.Errorf("the engine subscribing to activity: %v, want %v", err, errTopicRefused)
	}
	if _, err := s.watchActivity("ws_other", func(any) {}); err == nil {
		t.Error("watching activity under a key other than the project's: want it refused")
	}
}

// The snapshot a viewer starts from carries the epoch and revision it puts the
// topic's frames in order against, and the server's clock.
func TestActivitySnapshotRoute(t *testing.T) {
	s := newTestServerState(t)
	s.workerManager = worker.NewManager()
	t.Cleanup(s.workerManager.Shutdown)
	rec := httptest.NewRecorder()
	handlers.NewActivityAPI(s.workerManager, s.ProjectPath).HandleGet(rec, httptest.NewRequest(http.MethodGet, "/api/activity", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var got struct {
		Epoch  string            `json:"epoch"`
		Rev    *uint64           `json:"rev"`
		Now    int64             `json:"now"`
		Events []json.RawMessage `json:"events"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Epoch == "" || got.Rev == nil || got.Now == 0 || got.Events == nil {
		t.Fatalf("snapshot = %s, want an epoch, a rev, the time and a (possibly empty) list of events", rec.Body)
	}
}
