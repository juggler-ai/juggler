//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"sort"
	"sync"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
)

// SessionState is the lifecycle state of a session child in the registry.
type SessionState string

const (
	// SessionStarting: reserved in the registry, child spawn in progress.
	SessionStarting SessionState = "starting"
	// SessionRunning: child is up and its address is proxyable.
	SessionRunning SessionState = "running"
	// SessionStopping: a stop was requested; the child is being torn down.
	SessionStopping SessionState = "stopping"
	// SessionError: the child failed to start, or crashed more often than the
	// restart policy allows; Error says why. A stop dismisses it, and the next
	// open for its project replaces it.
	SessionError SessionState = "error"
	// SessionRestarting: the child crashed and a replacement will be spawned
	// at NextRestartAt, under the same ID; Error says how it ended.
	SessionRestarting SessionState = "restarting"
)

// Session is the public registry record for one session child, as served by
// the control API.
type Session struct {
	// ID is the session's handle in the control API (stop, attach) and to its
	// own child. It is minted afresh at every open, so it is no address.
	ID      string `json:"id"`
	Project string `json:"project"`
	// Link is where the session is served, its project's link /p/<key>/
	// (projectlink.go) — an address that outlives the session, and serves the
	// project's next one.
	Link string `json:"link"`
	// ProjectKey is the project's storage key (core.ProjectStorageKey), the
	// name its session's page knows it by (window.__projectKey) — what the
	// sessions page finds a project's window-border colour under.
	ProjectKey string       `json:"projectKey,omitempty"`
	Addr       string       `json:"addr,omitempty"`
	PID        int          `json:"pid,omitempty"`
	State      SessionState `json:"state"`
	Error      string       `json:"error,omitempty"`
	// RelaunchNeeded marks an errored session whose child was another build
	// than the server's (errOtherBuild): one installed at the server's path
	// since it started, which only relaunching the server takes up.
	RelaunchNeeded bool `json:"relaunchNeeded,omitempty"`
	// Message is Error as a page can translate it, where the server has the
	// words for it (errOtherBuild); absent otherwise.
	Message   *msg.Message `json:"message,omitempty"`
	StartedAt time.Time    `json:"startedAt"`
	// Busy and LastActive come from polling the child (see pollActivity), so
	// both trail the child by up to activityPollInterval, and a turn that
	// starts and ends between two polls is never seen.
	//
	// Busy is what the latest successful poll reported: a turn is running,
	// not merely parked on a tool approval.
	Busy bool `json:"busy"`
	// Unanswered marks a running session whose child did not answer the
	// latest activity poll — gone, stuck, or too loaded to answer in time — so
	// what it runs now is not known. Busy and BackgroundTasks keep what the
	// last answer said; a decision that would stop the session's work counts
	// it as running a turn (BusyWork) until the child answers again.
	Unanswered bool `json:"unanswered,omitempty"`
	// BackgroundTasks is how many background tasks (bash run_in_background,
	// Monitor) the latest successful poll found running. A task outlives the
	// turn that started it, so it never makes the session Busy, but stopping the
	// session stops it.
	BackgroundTasks int `json:"backgroundTasks,omitempty"`
	// BackgroundTaskNames is what each of those tasks is called, oldest first:
	// the label it was started with, or its command's first line.
	BackgroundTaskNames []string `json:"backgroundTaskNames,omitempty"`
	// LastActive is the later of the latest poll that found the child busy
	// and the child's own last change of attention — a turn starting or
	// ending, a call coming to wait on the user or being answered; absent
	// when neither has happened.
	LastActive *time.Time `json:"lastActive,omitempty"`
	// Restarts counts the times a crashed child has been respawned for this
	// session since it was opened.
	Restarts int `json:"restarts,omitempty"`
	// NextRestartAt is when a restarting session's next spawn is due; absent
	// in every other state.
	NextRestartAt *time.Time `json:"nextRestartAt,omitempty"`
	// Attention is what the child last reported of its conversations
	// (attention.go); absent until it first has.
	Attention *SessionAttention `json:"attention,omitempty"`
	// Conversations is how many conversations the project has, as the
	// latest activity poll counted them; absent until one has.
	Conversations int `json:"conversations,omitempty"`
	// LastViewed is when a viewer last arrived (holdViewer): the order the
	// switcher lists open sessions in, most recently used first. Absent until
	// one has. It is kept in memory alone, as the sessions are.
	LastViewed *time.Time `json:"lastViewed,omitempty"`
	// Viewers is how many viewers hold the session now — windows, tabs,
	// terminals — which marks it open somewhere other than the page asking.
	Viewers int `json:"viewers,omitempty"`
}

// sessionEntry pairs the public record with the live child handle.
type sessionEntry struct {
	Session
	// key is the project's key (projectKey), which the proxy routes by.
	key   string
	child *child
	// cancel ends the session's context (claim.ctx), and done is the claim's
	// channel, closed once its spawner or supervisor has let the session go.
	// Both are nil only for an entry no claim was made for.
	cancel context.CancelFunc
	done   chan struct{}
	// started is open while the session is starting, and closes as it leaves
	// that state or the registry (see setState) — what an open that waits for a
	// spawn in flight blocks on.
	started chan struct{}
	// viewers belongs to the registry actor (Session.Viewers is its public
	// copy); unviewedSince is when the last viewer left, or an open renewed
	// the session's grace.
	viewers       int
	unviewedSince time.Time
	// opener is the attachment of the client that opened the session for a
	// window still to make its first request, closed as it ends; nil once that
	// request or a viewer has arrived, or with no such opener
	// (awaitFirstRequest). While it is open the grace does not run.
	opener <-chan struct{}
	// leave is told the project as the entry leaves the registry (end), on
	// the actor, so it must neither block nor ask the registry; nil when
	// nothing listens (registry.left).
	leave func(project string)
	// stopped closes only after teardown has finished and the entry leaves.
	stopped chan struct{}
	// retiring is open while the child is asked whether to retire, and closes
	// once it has answered or exited (see retireUnviewed).
	retiring chan struct{}
	// retireTaken marks a decision an explicit stop has taken over
	// (takeRetirement): whatever the child answers, the stop removes the
	// session.
	retireTaken bool
}

// setState moves the entry to st, opening started as it enters starting and
// closing it as it leaves. Every state change goes through here.
func (e *sessionEntry) setState(st SessionState) {
	if st == SessionStarting && e.started == nil {
		e.started = make(chan struct{})
	}
	if st == SessionStopping && e.stopped == nil {
		e.stopped = make(chan struct{})
	}
	e.State = st
	if st != SessionStarting {
		e.closeStarted()
	}
}

// closeStarted wakes whatever waits on the session's spawn.
func (e *sessionEntry) closeStarted() {
	if e.started != nil {
		close(e.started)
		e.started = nil
	}
}

// claim is a spawner's hold on the session it opened (registry.open): the
// session's context, which a stop of a session with no live child, or
// shutdown, cancels; and release, which the spawner — or the supervisor it
// hands the session to — calls once it is done with the session. A stop
// waits for that, and shutdown waits for every claim through work.
type claim struct {
	ctx  context.Context
	done chan struct{}
	work *sync.WaitGroup
}

// release lets the session go: the count in work drops first, so whatever
// done wakes sees it dropped.
func (cl *claim) release() {
	cl.work.Done()
	close(cl.done)
}

// errShuttingDown is open's answer once the server's lifetime has ended.
var errShuttingDown = errors.New("the machine server is shutting down")

// end cancels the entry's context, and wakes whatever waits on its spawn, as
// it leaves the registry.
func (e *sessionEntry) end() {
	if e.leave != nil {
		e.leave(e.Project)
		e.leave = nil
	}
	if e.cancel != nil {
		e.cancel()
	}
	e.closeStarted()
	e.closeRetiring()
	if e.stopped != nil {
		close(e.stopped)
		e.stopped = nil
	}
}

// registry is the actor owning the session table. All access is serialized
// through the ops channel — no locks. It lives for the process lifetime.
type registry struct {
	ops chan func(map[string]*sessionEntry)
	// watch is the change broadcast changes hands out; nil while nobody
	// waits on one. Owned by the actor, like the table.
	watch *registryWatch
	// left is handed to every entry opened (sessionEntry.leave). Owned by
	// the actor.
	left func(project string)
	// holds are the window holds standing (window_hold.go), by hold id, and
	// held how many of them are on each project key. Owned by the actor.
	holds map[string]windowHold
	held  map[string]int
}

// registryWatch closes ch once the public table differs from seen, its
// encoding when the watch was handed out.
type registryWatch struct {
	ch   chan struct{}
	seen string
}

func newRegistry() *registry {
	r := &registry{ops: make(chan func(map[string]*sessionEntry))}
	go func() {
		m := make(map[string]*sessionEntry)
		for fn := range r.ops {
			fn(m)
			// What changes a session's record is spread over every op, and
			// over setState, which has no registry to tell; comparing the
			// table after each op misses none of them. It costs an encoding
			// of the few records per op, and only while something watches.
			if w := r.watch; w != nil && publicTable(m) != w.seen {
				close(w.ch)
				r.watch = nil
			}
		}
	}()
	return r
}

// orderedSessions returns a copy of every session in m, oldest first. Sessions
// started within one tick of the clock — coarse on Windows — are ordered by
// id, so the order is the same from one call to the next. Actor only.
func orderedSessions(m map[string]*sessionEntry) []Session {
	out := make([]Session, 0, len(m))
	for _, e := range m {
		out = append(out, e.Session)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].StartedAt.Equal(out[j].StartedAt) {
			return out[i].StartedAt.Before(out[j].StartedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// publicTable is m's records as the control API serves them, encoded for
// comparison. Actor only.
func publicTable(m map[string]*sessionEntry) string {
	data, err := json.Marshal(orderedSessions(m))
	if err != nil {
		return ""
	}
	return string(data)
}

// changes returns a channel that closes once any session's record has
// changed from what it is now, or touch is called.
func (r *registry) changes() <-chan struct{} {
	var ch chan struct{}
	r.do(func(m map[string]*sessionEntry) {
		if r.watch == nil {
			r.watch = &registryWatch{ch: make(chan struct{}), seen: publicTable(m)}
		}
		ch = r.watch.ch
	})
	return ch
}

// onLeave has fn told the project of every session opened from now on, once,
// as it leaves the registry — stopped, retired, dismissed or replaced. fn runs
// on the actor: it must neither block nor ask the registry.
func (r *registry) onLeave(fn func(project string)) {
	r.do(func(map[string]*sessionEntry) { r.left = fn })
}

// touch wakes whatever waits on changes, for a change to something served
// beside the sessions that the registry does not hold (the recents).
func (r *registry) touch() {
	r.do(func(map[string]*sessionEntry) {
		if r.watch != nil {
			close(r.watch.ch)
			r.watch = nil
		}
	})
}

// do runs fn inside the actor and returns after it completes.
func (r *registry) do(fn func(map[string]*sessionEntry)) {
	done := make(chan struct{})
	r.ops <- func(m map[string]*sessionEntry) {
		fn(m)
		close(done)
	}
	<-done
}

// snapshot returns a copy of every session, oldest first (orderedSessions).
func (r *registry) snapshot() []Session {
	var out []Session
	r.do(func(m map[string]*sessionEntry) { out = orderedSessions(m) })
	return out
}

// runningChildren returns the live child of each running session, by ID.
func (r *registry) runningChildren() map[string]*child {
	out := map[string]*child{}
	r.do(func(m map[string]*sessionEntry) {
		for id, e := range m {
			if e.State == SessionRunning && e.child != nil {
				out[id] = e.child
			}
		}
	})
	return out
}

// busyWork counts the work the sessions run, as the latest polls found it
// (Session.Busy, Session.BackgroundTasks), a session whose child did not answer
// the latest (Session.Unanswered) counted as running a turn, oldest session
// first. Call it on the actor.
func busyWork(m map[string]*sessionEntry) BusyWork {
	entries := slices.SortedFunc(maps.Values(m), func(x, y *sessionEntry) int { return x.StartedAt.Compare(y.StartedAt) })
	var b BusyWork
	for _, e := range entries {
		b.add(e.Session)
	}
	return b
}

// get returns the public record for id.
func (r *registry) get(id string) (Session, bool) {
	var s Session
	var ok bool
	r.do(func(m map[string]*sessionEntry) {
		if e, found := m[id]; found {
			s, ok = e.Session, true
		}
	})
	return s, ok
}

// routeKey returns the record of the session of the project whose key is key,
// together with its live child's ingress secret ("" with no live child) — what
// the proxy needs to forward a request of the project's link. The secret stays
// out of Session so it can never be served. It reads the registry alone: a
// project has at most one session at a time (open), so the key names at most
// one entry, and the live sessions are few enough that a scan costs no more
// than the actor's round trip.
func (r *registry) routeKey(key string) (s Session, secret string, ok bool) {
	r.do(func(m map[string]*sessionEntry) {
		for _, e := range m {
			if key == "" || e.key != key {
				continue
			}
			s, ok = e.Session, true
			if e.child != nil {
				secret = e.child.ingressSecret
			}
			return
		}
	})
	return s, secret, ok
}

// whenStarted returns the channel that closes once session id is no longer
// starting — running, errored, stopped or gone — or nil when it is not
// starting now.
func (r *registry) whenStarted(id string) <-chan struct{} {
	var ch chan struct{}
	r.do(func(m map[string]*sessionEntry) {
		if e, found := m[id]; found && e.State == SessionStarting {
			ch = e.started
		}
	})
	return ch
}

// open returns the live session for project when one exists (any state but
// error — an errored entry is replaced), with a nil claim. Otherwise it
// inserts a starting entry with a fresh ID and returns the claim on it: the
// caller now owns the spawn, and holds the claim — counted in work — until it
// releases it. The session's context derives from parent; once parent is done
// nothing is opened and the error is errShuttingDown. The count is taken
// inside the actor, so a shutdown that cancels parent and then makes any
// registry call before waiting on work never misses a claim.
func (r *registry) open(parent context.Context, project string, work *sync.WaitGroup) (s Session, cl *claim, err error) {
	id := newSessionID()
	r.do(func(m map[string]*sessionEntry) {
		if parent.Err() != nil {
			err = errShuttingDown
			return
		}
		for key, e := range m {
			if e.Project != project {
				continue
			}
			if e.State == SessionError {
				e.end()
				delete(m, key)
				continue
			}
			if e.viewers == 0 {
				e.unviewedSince = time.Now()
			}
			s = e.Session
			return
		}
		ctx, cancel := context.WithCancel(parent)
		e := &sessionEntry{Session: Session{
			ID:         id,
			Project:    project,
			Link:       projectLink(project),
			ProjectKey: core.ProjectStorageKey(project),
			StartedAt:  time.Now(),
		}, key: projectKey(project), cancel: cancel, done: make(chan struct{}), unviewedSince: time.Now(), leave: r.left}
		e.setState(SessionStarting)
		m[id] = e
		work.Add(1)
		s, cl = e.Session, &claim{ctx: ctx, done: e.done, work: work}
	})
	return s, cl, err
}

// setRunning records a successful spawn: address, pid, and the child handle.
// Returns false when the session is no longer starting — removed, or claimed
// by a stop while the child was in its handshake — and the caller then owns
// stopping the just-spawned child rather than leaking it unsupervised.
func (r *registry) setRunning(id string, c *child, pid int) bool {
	var ok bool
	r.do(func(m map[string]*sessionEntry) {
		e, found := m[id]
		if !found || e.State != SessionStarting {
			return
		}
		e.setState(SessionRunning)
		e.Error = ""
		e.Addr = c.addr
		e.PID = pid
		e.child = c
		if e.viewers == 0 {
			e.unviewedSince = time.Now()
		}
		ok = true
	})
	return ok
}

// setError records a failed spawn (or supervisor-observed failure).
func (r *registry) setError(id, msg string) {
	r.do(func(m map[string]*sessionEntry) {
		if e, ok := m[id]; ok {
			e.setState(SessionError)
			e.Error = msg
			e.clearChild()
		}
	})
}

// beginStop marks the session stopping and hands the caller the child to tear
// down. ok is false when the session doesn't exist or has no live child.
func (r *registry) beginStop(id string) (*child, bool) {
	var c *child
	r.do(func(m map[string]*sessionEntry) {
		if e, ok := m[id]; ok && e.child != nil && e.State == SessionRunning {
			e.setState(SessionStopping)
			c = e.child
		}
	})
	return c, c != nil
}

// cancelPending claims a session with no live child yet — starting, or
// restarting — for a stop. It turns stopping, which setRunning and
// beginRestart refuse, and its context is cancelled, which ends a backoff or a
// spawn's handshake at once. It returns the channel that closes once the
// session's spawner or supervisor has let it go; ok is false in any other
// state, or for an entry no claim was made for.
func (r *registry) cancelPending(id string) (done <-chan struct{}, ok bool) {
	r.do(func(m map[string]*sessionEntry) {
		e, found := m[id]
		if !found || e.done == nil || (e.State != SessionStarting && e.State != SessionRestarting) {
			return
		}
		e.setState(SessionStopping)
		e.NextRestartAt = nil
		if e.cancel != nil {
			e.cancel()
		}
		done, ok = e.done, true
	})
	return done, ok
}

// remove drops the session from the registry.
func (r *registry) remove(id string) {
	r.do(func(m map[string]*sessionEntry) {
		if e, found := m[id]; found {
			e.end()
			delete(m, id)
		}
	})
}

// owned reports whether e is still c's to supervise: its child is c (nil for a
// supervisor between children, whose restart spawn failed) and no stop has
// claimed it. A stopping entry belongs to its stopper, which removes it.
func (e *sessionEntry) owned(c *child) bool {
	return e.child == c && e.State != SessionStopping
}

// clearChild drops the live child from the record.
func (e *sessionEntry) clearChild() {
	e.Addr = ""
	e.PID = 0
	e.Busy = false
	e.Unanswered = false
	e.BackgroundTasks = 0
	e.BackgroundTaskNames = nil
	e.Attention = e.Attention.durable()
	e.child = nil
}

// removeOwned drops the session after its child c exited cleanly, unless the
// session has moved on (stopped, replaced). Reports whether it was removed.
func (r *registry) removeOwned(id string, c *child) bool {
	var ok bool
	r.do(func(m map[string]*sessionEntry) {
		if e, found := m[id]; found && e.owned(c) {
			e.end()
			delete(m, id)
			ok = true
		}
	})
	return ok
}

// setRestarting records that the session's child c crashed (reason) and a
// replacement will be spawned at next. Reports false when the session has
// moved on, and the supervisor must then stop supervising it.
func (r *registry) setRestarting(id string, c *child, reason string, next time.Time) bool {
	var ok bool
	r.do(func(m map[string]*sessionEntry) {
		e, found := m[id]
		if !found || !e.owned(c) {
			return
		}
		e.setState(SessionRestarting)
		e.Error = reason
		e.NextRestartAt = &next
		e.clearChild()
		ok = true
	})
	return ok
}

// beginRestart claims a restarting session for its respawn: it turns to
// starting, which a stop cancels (see cancelPending), and the restart is
// counted. It returns the project to spawn for; ok is false when the session
// was stopped during the backoff.
func (r *registry) beginRestart(id string) (project string, ok bool) {
	r.do(func(m map[string]*sessionEntry) {
		e, found := m[id]
		if !found || e.State != SessionRestarting {
			return
		}
		e.setState(SessionStarting)
		e.NextRestartAt = nil
		e.Restarts++
		project, ok = e.Project, true
	})
	return project, ok
}

// failOwned gives the session up: it turns to error with msg, unless it has
// moved on.
func (r *registry) failOwned(id string, c *child, msg string) {
	r.do(func(m map[string]*sessionEntry) {
		if e, found := m[id]; found && e.owned(c) {
			e.setState(SessionError)
			e.Error = msg
			e.NextRestartAt = nil
			e.clearChild()
		}
	})
}

// failForBuild gives the session up as failOwned does, for a child of another
// build (errOtherBuild), which only relaunching the server can open:
// RelaunchNeeded says so.
func (r *registry) failForBuild(id string, c *child) {
	r.do(func(m map[string]*sessionEntry) {
		if e, found := m[id]; found && e.owned(c) {
			e.setState(SessionError)
			e.Error = errOtherBuild.Error()
			e.Message = &errOtherBuild.Message
			e.RelaunchNeeded = true
			e.NextRestartAt = nil
			e.clearChild()
		}
	})
}

// newSessionID returns a short random hex ID for a session.
func newSessionID() string {
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		panic("newSessionID: crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}
