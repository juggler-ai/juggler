//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"juggler/internal/basepath"
)

// The machine topic: what a project's page knows of the machine's other
// sessions — every session's attention, and the recent projects, as the
// sessions page shows them — pushed over the page's own socket.
//
// The machine server streams them (GET /api/server/events) to a caller with
// the control token, which can stop sessions and which the page never holds.
// The child follows that stream with the token it holds, naming its session,
// and passes on each snapshot as a topic event. It follows one stream per key,
// however many viewers subscribe to it, and only while one does.
//
// The stream is not read by the page itself because a page that holds a
// request open for as long as it lives holds one of the few connections its
// browser makes to a host over plain HTTP — six in WebKit and Chromium — and
// every window of the desktop app reaches every project through the one host
// of the machine server. Each window's stream held one for good, and the
// requests of a user's action queued behind them for whatever was left.
//
// The key is the path the viewer reached the machine server under ("" for
// none, which is every desktop window): the machine server addresses each
// project's link under it, so viewers behind different proxies follow
// different streams. Like basepath.MachineHeader, which the page cannot see,
// it is no credential — a forged one can only mis-address the links the forger
// is sent.
//
// Each event is the whole state, so the topic is a latest one: a viewer
// subscribing is sent the current snapshot at once. A session with no machine
// server follows nothing and sends nothing.
//
// Only viewers may subscribe: the engine shows no sessions.

// machineTopicName is the machine topic's name on the wire.
const machineTopicName = "machine"

// The machine topic's events.
const (
	// machineEventSnapshot carries a snapshot of the machine's sessions.
	machineEventSnapshot = "machine-snapshot"
	// machineEventDown says the machine server's stream has gone: what the last
	// snapshot said is no longer kept up to date until the next arrives.
	machineEventDown = "machine-down"
)

// machineEvent is one event of the machine topic.
type machineEvent struct {
	Type string `json:"type"` // "machine-snapshot" or "machine-down"
	// Snapshot is the machine server's sessions event as it sent it: its
	// sessions, recents and installedBuild (machineserver.eventsPayload).
	// Absent from machine-down.
	Snapshot json.RawMessage `json:"snapshot,omitempty"`
}

// The wait before the machine server's stream is followed again after it ended
// or failed, doubling with each failure from the first to the second, and back
// to the first once a snapshot arrives. A stream the server ended to relaunch
// is followed again after the first, as the server is coming back.
const (
	machineFeedRetryMin = time.Second
	machineFeedRetryMax = 30 * time.Second
)

// machineTopic is the machine topic as the hub registers it.
func (s *Server) machineTopic() topic {
	return topic{name: machineTopicName, roles: []ClientRole{ClientRoleViewer}, watch: s.watchMachine, latest: true}
}

// watchMachine is the machine topic's upstream: the machine server's events
// stream, as a viewer that reached it under base would follow it.
func (s *Server) watchMachine(base string, publish func(event any)) (func(), error) {
	if base != "" && !basepath.Valid(base) {
		return nil, fmt.Errorf("%q is not a path", base)
	}
	if s.supervisor.Addr == "" {
		return func() {}, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	go s.followMachine(ctx, base, publish)
	return cancel, nil
}

// followMachine follows the machine server's events stream until ctx ends,
// publishing each snapshot, and machine-down when a stream that had sent one
// goes; then it follows it again.
func (s *Server) followMachine(ctx context.Context, base string, publish func(event any)) {
	wait := machineFeedRetryMin
	up := false
	for {
		relaunching := s.readMachineEvents(ctx, base, func(snapshot json.RawMessage) {
			up = true
			wait = machineFeedRetryMin
			publish(machineEvent{Type: machineEventSnapshot, Snapshot: snapshot})
		})
		if ctx.Err() != nil {
			return
		}
		if up {
			up = false
			publish(machineEvent{Type: machineEventDown})
		}
		if relaunching {
			wait = machineFeedRetryMin
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		if !relaunching {
			wait = min(wait*2, machineFeedRetryMax)
		}
	}
}

// readMachineEvents follows the machine server's events stream once, handing
// onSnapshot each sessions event's data, until the stream ends, fails or
// cannot be opened, or ctx ends. It reports whether the server ended it to
// relaunch.
func (s *Server) readMachineEvents(ctx context.Context, base string, onSnapshot func(json.RawMessage)) (relaunching bool) {
	target := url.URL{Scheme: "http", Host: s.supervisor.Addr, Path: "/api/server/events"}
	if s.supervisor.Session != "" {
		target.RawQuery = url.Values{"session": {s.supervisor.Session}}.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return false
	}
	req.Header.Set("X-Juggler-Token", s.supervisor.Token)
	req.Header.Set("Accept", "text/event-stream")
	withMachineBase(req, base)
	resp, err := http.DefaultClient.Do(req) //nolint:gosec // loopback machine server named by our spawner
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	readServerSentEvents(resp.Body, func(name string, data []byte) {
		switch name {
		case "relaunching":
			relaunching = true
		case "sessions":
			if json.Valid(data) {
				onSnapshot(json.RawMessage(data))
			}
		}
	})
	return relaunching
}

// readServerSentEvents reads server-sent events from r until it ends or fails,
// handing onEvent each event's name and data (its data lines joined by "\n").
// Comments, and events with no data, are skipped.
func readServerSentEvents(r io.Reader, onEvent func(name string, data []byte)) {
	br := bufio.NewReader(r)
	var name string
	var data []string
	for {
		line, err := br.ReadString('\n')
		line = strings.TrimRight(line, "\r\n")
		switch {
		case line == "" && err == nil:
			if len(data) > 0 {
				onEvent(name, []byte(strings.Join(data, "\n")))
			}
			name, data = "", nil
		case strings.HasPrefix(line, "event:"):
			name = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			data = append(data, strings.TrimPrefix(strings.TrimPrefix(line, "data:"), " "))
		}
		if err != nil {
			return
		}
	}
}
