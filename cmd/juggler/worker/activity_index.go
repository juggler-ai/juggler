//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strings"
	"time"
)

// The activity index is every project's activity feed (activity_feed.go), shared
// by the Manager's workers as attentionIndex is. It does two things with each
// batch of deltas a worker publishes:
//
//   - keeps the project's activity as it stands — desks and their parents,
//     phases, token flow, running calls and open waits, each with the time it
//     began — so a listener who arrives late is told the state rather than the
//     history (snapshot). That is always kept, listened to or not: it is a few
//     map writes, and a listener needs it the moment it arrives.
//   - passes the batch on as a frame, but only while someone listens to the
//     project (setListening, driven by the activity topic's subscribers).
//
// Every batch moves the project's revision, heard or not, so a listener can
// put a snapshot and the frames around it in order and spot a frame it missed
// as a gap. The epoch names this index's run of revisions: a listener that
// sees a new one starts again from a snapshot.
//
// Frames go out from a goroutine of their own, never from the publisher's: a
// worker never waits for a listener. If the queue grows past
// activityQueueLimit, the oldest frames are dropped; the listener sees the gap
// and takes a new snapshot.

// activityQueueLimit is how many frames may wait to go out before the oldest
// are dropped.
const activityQueueLimit = 256

// ActivityFrame is a batch of activity deltas, or a snapshot of a project's
// activity as a list of deltas that rebuilds it. Rev is the project's revision
// after the batch (or at the snapshot); Seed marks a batch describing what was
// already going on when a conversation was first looked at, which a listener
// takes up without playing; Now is the server's clock at a snapshot, in Unix
// milliseconds, so a listener can work out how long ago each thing began.
type ActivityFrame struct {
	Epoch  string          `json:"epoch"`
	Rev    uint64          `json:"rev"`
	Now    int64           `json:"now,omitempty"`
	Seed   bool            `json:"seed,omitempty"`
	Events []ActivityDelta `json:"events"`
}

// activityIndex is every project's activity. Safe for concurrent use: its
// state sits in a one-slot channel and is owned by whoever has taken it out
// (with).
type activityIndex struct {
	epoch string
	state chan *activityIndexState
}

type activityIndexState struct {
	projects map[string]*activityProject // by project path
	// convProject is the project each conversation last published to.
	convProject map[string]string
	sink        func(projectPath string, frame ActivityFrame)
	queue       []activityQueued
	pumping     bool
}

type activityQueued struct {
	project string
	frame   ActivityFrame
}

// activityProject is one project's activity. Keys are conversation id and
// thread id (or call id), joined by activityKey.
type activityProject struct {
	rev       uint64
	listening bool
	desks     map[string]*activityDesk
	tools     map[string]ActivityDelta // the call's tool.start
	waits     map[string]ActivityDelta // the wait's waiting
}

// activityDesk is a desk's standing: the deltas that open it, set its phase
// and give its token flow, kept as they came.
type activityDesk struct {
	start *ActivityDelta
	phase *ActivityDelta
	flow  *ActivityDelta
}

func newActivityIndex() *activityIndex {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	x := &activityIndex{epoch: hex.EncodeToString(b), state: make(chan *activityIndexState, 1)}
	x.state <- &activityIndexState{projects: map[string]*activityProject{}, convProject: map[string]string{}}
	return x
}

// with runs fn as the state's only owner.
func (x *activityIndex) with(fn func(s *activityIndexState)) {
	s := <-x.state
	defer func() { x.state <- s }()
	fn(s)
}

func activityKey(conv, id string) string { return conv + "\x00" + id }

func (s *activityIndexState) project(path string) *activityProject {
	p, ok := s.projects[path]
	if !ok {
		p = &activityProject{desks: map[string]*activityDesk{}, tools: map[string]ActivityDelta{}, waits: map[string]ActivityDelta{}}
		s.projects[path] = p
	}
	return p
}

// desk is the desk d belongs to, opened if need be.
func (p *activityProject) desk(d ActivityDelta) *activityDesk {
	key := activityKey(d.Conv, d.Thread)
	k, ok := p.desks[key]
	if !ok {
		k = &activityDesk{}
		p.desks[key] = k
	}
	return k
}

// clear drops a desk's calls and waits; the whole conversation's with all.
func (p *activityProject) clear(conv, thread string, all bool) {
	match := func(_ string, d ActivityDelta) bool { return d.Conv == conv && (all || d.Thread == thread) }
	for _, m := range []map[string]ActivityDelta{p.tools, p.waits} {
		for k, d := range m {
			if match(k, d) {
				delete(m, k)
			}
		}
	}
}

// apply takes one delta into the project's standing.
func (p *activityProject) apply(d ActivityDelta) {
	key := activityKey(d.Conv, d.Thread)
	switch d.E {
	case "thread.start":
		p.desks[key] = &activityDesk{start: &d}
	case "phase", "retry":
		if d.E == "phase" && d.V == "idle" {
			delete(p.desks, key)
			return
		}
		p.desk(d).phase = &d
	case "flow":
		p.desk(d).flow = &d
	case "tool.start":
		p.tools[activityKey(d.Conv, d.ID)] = d
	case "tool.end":
		delete(p.tools, activityKey(d.Conv, d.ID))
	case "waiting":
		p.waits[activityKey(d.Conv, d.ID)] = d
	case "waiting.clear":
		delete(p.waits, activityKey(d.Conv, d.ID))
	case "turn":
		p.clear(d.Conv, d.Thread, false)
		if d.Thread == "" {
			delete(p.desks, key)
		} else if k, ok := p.desks[key]; ok {
			k.phase, k.flow = nil, nil
		}
	case "thread.end":
		p.clear(d.Conv, d.Thread, false)
		delete(p.desks, key)
	case "conv.end":
		p.clear(d.Conv, "", true)
		prefix := activityKey(d.Conv, "")
		for k := range p.desks {
			if strings.HasPrefix(k, prefix) {
				delete(p.desks, k)
			}
		}
	}
}

// commit moves the project's revision for a batch already applied, and queues
// it as a frame when someone listens.
func (x *activityIndex) commit(s *activityIndexState, path string, p *activityProject, events []ActivityDelta, seed bool) {
	p.rev++
	if !p.listening || s.sink == nil {
		return
	}
	s.queue = append(s.queue, activityQueued{project: path, frame: ActivityFrame{Epoch: x.epoch, Rev: p.rev, Seed: seed, Events: events}})
	if n := len(s.queue); n > activityQueueLimit {
		s.queue = slices.Delete(s.queue, 0, n-activityQueueLimit)
	}
	if !s.pumping {
		s.pumping = true
		go x.pump()
	}
}

// pump sends queued frames until the queue is empty.
func (x *activityIndex) pump() {
	for {
		var next activityQueued
		var sink func(string, ActivityFrame)
		x.with(func(s *activityIndexState) {
			if len(s.queue) == 0 || s.sink == nil {
				s.queue, s.pumping = nil, false
				return
			}
			next, sink = s.queue[0], s.sink
			s.queue = s.queue[1:]
		})
		if sink == nil {
			return
		}
		sink(next.project, next.frame)
	}
}

// publish records a batch of one conversation's deltas, passing it on when
// the project is listened to. seed marks the first look at the conversation.
func (x *activityIndex) publish(projectPath, convID string, deltas []ActivityDelta, seed bool) {
	x.with(func(s *activityIndexState) {
		p := s.project(projectPath)
		s.convProject[convID] = projectPath
		for _, d := range deltas {
			p.apply(d)
		}
		x.commit(s, projectPath, p, deltas, seed)
	})
}

// forget withdraws a removed conversation's activity, telling listeners.
func (x *activityIndex) forget(convID string) {
	x.with(func(s *activityIndexState) {
		path, ok := s.convProject[convID]
		if !ok {
			return
		}
		delete(s.convProject, convID)
		p := s.project(path)
		d := ActivityDelta{T: time.Now().UnixMilli(), Conv: convID, E: "conv.end"}
		p.apply(d)
		x.commit(s, path, p, []ActivityDelta{d}, false)
	})
}

// snapshot is a project's activity as it stands, as the deltas that rebuild
// it: each desk's opening, phase and flow (in desk order, a conversation's
// root first), then the running calls, then the open waits.
func (x *activityIndex) snapshot(projectPath string) ActivityFrame {
	var out ActivityFrame
	x.with(func(s *activityIndexState) {
		p := s.project(projectPath)
		out = ActivityFrame{Epoch: x.epoch, Rev: p.rev, Now: time.Now().UnixMilli(), Events: []ActivityDelta{}}
		for _, key := range sortedKeys(p.desks, nil) {
			k := p.desks[key]
			for _, d := range []*ActivityDelta{k.start, k.phase, k.flow} {
				if d != nil {
					out.Events = append(out.Events, *d)
				}
			}
		}
		for _, m := range []map[string]ActivityDelta{p.tools, p.waits} {
			for _, key := range sortedKeys(m, nil) {
				out.Events = append(out.Events, m[key])
			}
		}
	})
	return out
}

// setSink says where frames go: the server's activity topic.
func (x *activityIndex) setSink(sink func(projectPath string, frame ActivityFrame)) {
	x.with(func(s *activityIndexState) { s.sink = sink })
}

// setListening says whether anyone listens to a project's activity.
func (x *activityIndex) setListening(projectPath string, on bool) {
	x.with(func(s *activityIndexState) { s.project(projectPath).listening = on })
}

// ActivitySnapshot returns projectPath's activity as it stands.
func (m *Manager) ActivitySnapshot(projectPath string) ActivityFrame {
	return m.activity.snapshot(projectPath)
}

// SetActivitySink says where activity frames go. Frames are sent from a
// goroutine of the index's own, one at a time and in order.
func (m *Manager) SetActivitySink(sink func(projectPath string, frame ActivityFrame)) {
	m.activity.setSink(sink)
}

// SetActivityListening says whether anyone listens to projectPath's activity.
func (m *Manager) SetActivityListening(projectPath string, on bool) {
	m.activity.setListening(projectPath, on)
}
