//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"juggler/internal/basepath"
)

// streamingSupervisor is a stand-in machine server whose events stream sends
// one sessions frame and then holds the stream open until its caller goes, or,
// with endAfterFrame, ends it there. It reports each call it received, and on
// gone each call whose stream has ended.
type streamingSupervisor struct {
	addr  string
	calls chan supervisorCall
	gone  chan struct{}
}

// The snapshot the stand-in sends.
const standInSnapshot = `{"sessions":[],"recents":{"paths":[]}}`

func newStreamingSupervisor(t *testing.T, endAfterFrame bool) *streamingSupervisor {
	t.Helper()
	sup := &streamingSupervisor{calls: make(chan supervisorCall, 16), gone: make(chan struct{}, 16)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { sup.gone <- struct{}{} }()
		sup.calls <- supervisorCall{method: r.Method, path: r.URL.Path, query: r.URL.RawQuery, token: r.Header.Get("X-Juggler-Token"), prefix: r.Header.Get(basepath.Header)}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(": keep-alive\n\nevent: sessions\ndata: " + standInSnapshot + "\n\n"))
		w.(http.Flusher).Flush()
		if !endAfterFrame {
			<-r.Context().Done()
		}
	}))
	t.Cleanup(srv.Close)
	sup.addr = strings.TrimPrefix(srv.URL, "http://")
	return sup
}

// machineTopicHub is a hub of s's machine topic alone, whose frames arrive on
// the channel returned.
func machineTopicHub(t *testing.T, s *Server) (*topicHub, <-chan sentFrame) {
	t.Helper()
	frames := make(chan sentFrame, 16)
	h := newTopicHub(func(clientID string, frame any) {
		frames <- sentFrame{to: clientID, frame: frame.(topicEventFrame)}
	}, s.machineTopic())
	t.Cleanup(h.stop)
	return h, frames
}

// nextMachineEvent is the next frame sent, as the machine event it carries.
func nextMachineEvent(t *testing.T, frames <-chan sentFrame) (string, machineEvent) {
	t.Helper()
	select {
	case f := <-frames:
		ev, ok := f.frame.Event.(machineEvent)
		if !ok || f.frame.Topic != machineTopicName {
			t.Fatalf("sent %+v, want a machine event", f)
		}
		return f.to, ev
	case <-time.After(10 * time.Second):
		t.Fatal("no machine event was sent")
	}
	return "", machineEvent{}
}

func nextCall(t *testing.T, sup *streamingSupervisor) supervisorCall {
	t.Helper()
	select {
	case call := <-sup.calls:
		return call
	case <-time.After(10 * time.Second):
		t.Fatal("the machine server was never asked for its events")
	}
	return supervisorCall{}
}

// TestMachineTopicFollowsTheMachineServersEvents: a project page follows what
// the sessions page shows — every session's attention, and the recents —
// without holding the control token, which can stop sessions, and without
// holding a request of its own open: its child follows the machine server's
// events stream with the token it holds, naming its session, and passes each
// snapshot on over the page's socket. Viewers on one key share one stream,
// which ends with the last of them; a viewer arriving later is sent the
// latest snapshot at once.
func TestMachineTopicFollowsTheMachineServersEvents(t *testing.T) {
	sup := newStreamingSupervisor(t, false)
	h, frames := machineTopicHub(t, connectivityServer(t, sup.addr))

	mustSubscribeAs(t, h, "a", "")
	want := supervisorCall{method: http.MethodGet, path: "/api/server/events", query: "session=sess-1", token: "control-token"}
	if call := nextCall(t, sup); call != want {
		t.Fatalf("machine server got %+v, want %+v", call, want)
	}
	to, ev := nextMachineEvent(t, frames)
	if to != "a" || ev.Type != machineEventSnapshot || string(ev.Snapshot) != standInSnapshot {
		t.Fatalf("sent %s %+v (snapshot %s), want a the stream's snapshot as sent", to, ev, ev.Snapshot)
	}

	mustSubscribeAs(t, h, "b", "")
	if to, ev := nextMachineEvent(t, frames); to != "b" || string(ev.Snapshot) != standInSnapshot {
		t.Fatalf("a later viewer was sent %s %+v, want the latest snapshot", to, ev)
	}
	select {
	case call := <-sup.calls:
		t.Fatalf("a second viewer opened a second stream: %+v", call)
	default:
	}

	h.drop("a")
	h.drop("b")
	select {
	case <-sup.gone:
	case <-time.After(10 * time.Second):
		t.Fatal("the machine server's stream outlived the last viewer")
	}
}

// TestMachineTopicSaysWhenTheStreamGoes: a stream that ends after a snapshot
// is reported down, so the page stops trusting what it last heard, and is
// followed again.
func TestMachineTopicSaysWhenTheStreamGoes(t *testing.T) {
	sup := newStreamingSupervisor(t, true)
	h, frames := machineTopicHub(t, connectivityServer(t, sup.addr))
	mustSubscribeAs(t, h, "a", "")
	if _, ev := nextMachineEvent(t, frames); ev.Type != machineEventSnapshot {
		t.Fatalf("first event %+v, want a snapshot", ev)
	}
	if _, ev := nextMachineEvent(t, frames); ev.Type != machineEventDown {
		t.Fatalf("event after the stream ended %+v, want %s", ev, machineEventDown)
	}
	nextCall(t, sup)
	nextCall(t, sup)
}

// TestMachineTopicKeyIsTheMachinesPrefix: the key is the path the viewer
// reached the machine server under, named to it as X-Forwarded-Prefix so the
// links it answers with are addressed as that viewer reaches them. A key that
// is no path follows nothing, and a session with no machine server has
// nothing to follow.
func TestMachineTopicKeyIsTheMachinesPrefix(t *testing.T) {
	sup := newStreamingSupervisor(t, false)
	h, frames := machineTopicHub(t, connectivityServer(t, sup.addr))
	mustSubscribeAs(t, h, "bad", "/a b")
	mustSubscribeAs(t, h, "a", "/juggler")
	if call := nextCall(t, sup); call.prefix != "/juggler" {
		t.Errorf("the events stream was asked for with the prefix %q, want %q", call.prefix, "/juggler")
	}
	if to, _ := nextMachineEvent(t, frames); to != "a" {
		t.Errorf("a snapshot went to %s, want a", to)
	}

	alone, aloneFrames := machineTopicHub(t, connectivityServer(t, ""))
	mustSubscribeAs(t, alone, "a", "")
	alone.do(func() {})
	select {
	case f := <-aloneFrames:
		t.Errorf("a session with no machine server sent %+v", f)
	default:
	}
	h.do(func() {})
	select {
	case call := <-sup.calls:
		t.Errorf("a key that is no path was followed: %+v", call)
	default:
	}
}

func mustSubscribeAs(t *testing.T, h *topicHub, clientID, key string) {
	t.Helper()
	if err := h.subscribe(clientID, ClientRoleViewer, machineTopicName, []string{key}); err != nil {
		t.Fatalf("%s subscribing to %q: %v", clientID, key, err)
	}
}
