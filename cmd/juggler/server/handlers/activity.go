//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"net/http"

	"juggler/cmd/juggler/worker"
)

// ActivityAPI serves GET /api/activity: the project's activity as it stands,
// which a viewer starts from before it follows the activity topic (see the
// server's activity_topic.go).
type ActivityAPI struct {
	manager      *worker.Manager
	pathProvider func() string
}

// NewActivityAPI creates an ActivityAPI. manager may be nil, for a server that
// runs no conversations; pathProvider returns the project path.
func NewActivityAPI(manager *worker.Manager, pathProvider func() string) *ActivityAPI {
	return &ActivityAPI{manager: manager, pathProvider: pathProvider}
}

// HandleGet serves the snapshot: the deltas that rebuild the project's
// activity, with the epoch and revision the topic's frames follow on from and
// the server's clock.
func (api *ActivityAPI) HandleGet(w http.ResponseWriter, r *http.Request) {
	frame := worker.ActivityFrame{Events: []worker.ActivityDelta{}}
	if api.manager != nil {
		frame = api.manager.ActivitySnapshot(api.pathProvider())
	}
	WriteJSON(w, r, 0, frame)
}
