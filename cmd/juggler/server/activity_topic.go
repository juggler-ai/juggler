//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"errors"

	"juggler/cmd/juggler/worker"
)

// The activity topic: what the project's runs are doing, for a viewer's alerts
// (web/js/utils/attention-manager.js) and its ambient activity sounds
// (web/js/services/sonic/). Its one key is "", the project, because it is the
// background conversations — the ones a window has not loaded — that a
// listener most wants to hear, and only the workers know about those.
//
// A viewer starts from a snapshot (GET /api/activity, handlers/activity.go) and puts the topic's
// frames in order against it by revision: it subscribes first, keeps what
// arrives while the snapshot is on its way, and takes only frames newer than
// the snapshot. A frame whose revision is not the next one, or whose epoch is
// not the snapshot's, means it missed something, and it asks for a snapshot
// again. The workers keep the state whether or not anyone listens (see
// worker/activity_index.go); while nobody subscribes no frame is built.
//
// Only viewers may subscribe: the engine plays no sounds.

// activityTopicName is the activity topic's name on the wire.
const activityTopicName = "activity"

// activityEventType is the activity topic's one event.
const activityEventType = "activity"

// activityEvent is one batch of the project's activity deltas.
type activityEvent struct {
	Type string `json:"type"` // "activity"
	worker.ActivityFrame
}

// activityTopic is the activity topic as the hub registers it.
func (s *Server) activityTopic() topic {
	return topic{name: activityTopicName, roles: []ClientRole{ClientRoleViewer}, watch: s.watchActivity}
}

// watchActivity is the activity topic's upstream: the worker manager's frames
// for this server's project, flowing from the first subscriber to the last.
func (s *Server) watchActivity(key string, publish func(event any)) (func(), error) {
	if key != "" {
		return nil, errors.New("the activity topic has only the project's key")
	}
	m := s.workerManager
	if m == nil {
		return nil, errors.New("this server runs no conversations")
	}
	project := s.ProjectPath()
	m.SetActivitySink(func(path string, frame worker.ActivityFrame) {
		if path == project {
			publish(activityEvent{Type: activityEventType, ActivityFrame: frame})
		}
	})
	m.SetActivityListening(project, true)
	return func() {
		m.SetActivityListening(project, false)
		m.SetActivitySink(nil)
	}, nil
}
