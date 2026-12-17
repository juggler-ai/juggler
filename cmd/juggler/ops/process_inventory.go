//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"juggler/internal/jlog"
)

// The process inventory is the session's task manager: every process the shell
// tool has running right now, background or foreground, with the conversation,
// thread and tool call that started it, and a way to stop each one.
//
// It indexes rather than owns. A background task's state and kill path stay in
// the shell registry and a foreground command's in the call running it; an entry
// here is a label plus the stop function its spawner handed over, added once the
// process has started and removed when it has exited. So the table holds only
// what is running — it is not a history, and a process that never started is
// never in it.
//
// It is keyed by project, as the registry is: a workspace's processes are listed
// under the project the workspace was made from (PathScope.ProjectRoot), because
// the session the user is looking at is the project's, whichever tree a
// conversation happens to work in.
//
// A tool call is shown running before its process exists — the client marks it
// running, then asks for the start — so a stop can be asked for by the tool call
// (StopOwnedProcess) before there is anything listed to stop. Such a stop is held
// against the call's owner and carried out the moment a process with that owner
// is listed, rather than answered "nothing running" and lost.
//
// A tool call runs one foreground command at a time, so listing one supersedes
// any earlier foreground or python process the same call still has running: the
// earlier one is stopped. Earlier means asked for earlier (WithRunOrder), not
// listed earlier: a start can take long enough on Windows for a re-run to be
// listed before the run it replaces, which is then the one stopped. The engine that executes tool calls holds its
// in-flight set only in memory, and a reloaded engine re-runs the calls the old
// one left running (resetRunningToolsForReattach) while their commands, which
// outlive the engine, carry on. Nothing would read the earlier run's output, and
// two copies of a command must never run side by side. Background tasks are
// exempt: they outlive their call by design.

// Process kinds, as listed.
const (
	ProcessBackground = "background" // startBackground: bash run_in_background, Monitor, extensions
	ProcessForeground = "foreground" // a shell command the caller is waiting on
	ProcessPython     = "python"     // python code run through the execute op
	ProcessTerminal   = "terminal"   // a command running in a Terminal pin's shell (TrackPinProcess)
)

// ProcessOwner says what started a process: the conversation, the thread within
// it, and the tool call. Tool-call ids are only unique within one provider
// conversation — `call_1` recurs in every sub-thread — so the thread is what
// makes the pair findable again.
type ProcessOwner struct {
	ConvID    string
	ThreadID  string
	ToolUseID string
}

// ProcessInfo is one listed process.
type ProcessInfo struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Command   string `json:"command"`
	ConvID    string `json:"convId,omitempty"`
	ThreadID  string `json:"threadId,omitempty"`
	ToolUseID string `json:"toolUseId,omitempty"`
	StartedAt int64  `json:"startedAt"` // Unix milliseconds

	Cwd         string `json:"cwd,omitempty"`         // The directory it runs in
	WorkspaceID string `json:"workspaceId,omitempty"` // The workspace whose tree it runs in, "" for the project's

	Label    string `json:"label,omitempty"`    // What its starter called it, for a person asked about it; "" when it gave no name (Name falls back to the command)
	Lifetime string `json:"lifetime,omitempty"` // LifetimeHeld or LifetimeViewed for a process that outlives the call that started it; "" for one a tool call waits on
	PinID    string `json:"pinId,omitempty"`    // The pin it belongs to, whose removal stops it; "" when no pin's does
}

// Lifetimes, which say what a process that outlives the call that started it
// holds up: a background task (startBackground's "lifetime") or a command
// running in a pin (TrackPinProcess). A process a tool call waits on has none:
// its call is what holds the session.
//
// A held process (a background task's default) holds its session up as a
// running turn does — an unviewed session is not retired under it — and
// anything that would stop it asks first: a quit, or removing the pin it
// belongs to. It is what a person started and expects to finish: a build, a
// dev server, a Monitor, a command typed into a terminal.
//
// A viewed process holds nothing up. It is there for something on screen — a
// pin running the server its view shows — so it runs while its project is
// viewed and goes when the session does: retired once nobody has looked for the
// grace, or at a quit, which does not ask about it. Whatever starts one starts
// it again when it is looked at next.
const (
	LifetimeHeld   = "held"
	LifetimeViewed = "viewed"
)

// backgroundLifetime is the lifetime a startBackground asked for, LifetimeHeld
// when it named none.
func backgroundLifetime(asked string) (string, error) {
	switch asked {
	case "", LifetimeHeld:
		return LifetimeHeld, nil
	case LifetimeViewed:
		return LifetimeViewed, nil
	}
	return "", fmt.Errorf("lifetime %q is neither %q nor %q", asked, LifetimeHeld, LifetimeViewed)
}

// HoldsSession reports whether the process is held (LifetimeHeld): one a
// retirement must wait for and a quit must ask about, whatever its kind.
func (p ProcessInfo) HoldsSession() bool {
	return p.Lifetime == LifetimeHeld
}

// Name is what a person is shown for the process: its label, or failing that its
// command's first line, capped at maxBytes.
func (p ProcessInfo) Name(maxBytes int) string {
	if label := FirstLine(p.Label, maxBytes); label != "" {
		return label
	}
	return FirstLine(p.Command, maxBytes)
}

type processEntry struct {
	info        ProcessInfo
	projectRoot string
	stop        func()
	// cancel, when set, ends the process as a cancelled tool call rather than
	// a stop by the user: its caller reports that end as cancelled, which is
	// what keeps a late verdict from overwriting the cancel (StopToolCommand).
	// nil for a process whose caller has no way to report one.
	cancel func()
	// order is the run's place in the order runs were asked for (runOrderFrom).
	order uint64
}

// runOrder numbers runs in the order they are asked for; see WithRunOrder.
var runOrder atomic.Uint64

// runOrderKey carries a run's number on its context.
type runOrderKey struct{}

// WithRunOrder numbers the run ctx is for with its place in the order runs were
// asked for. Call it where the request is accepted, in the order requests
// arrive, before anything that can delay the run's start.
func WithRunOrder(ctx context.Context) context.Context {
	return context.WithValue(ctx, runOrderKey{}, runOrder.Add(1))
}

// runOrderFrom returns the number WithRunOrder gave ctx's run, or numbers it
// now, for a run whose caller did not.
func runOrderFrom(ctx context.Context) uint64 {
	if n, ok := ctx.Value(runOrderKey{}).(uint64); ok {
		return n
	}
	return runOrder.Add(1)
}

func (e *processEntry) owner() ProcessOwner {
	return ProcessOwner{ConvID: e.info.ConvID, ThreadID: e.info.ThreadID, ToolUseID: e.info.ToolUseID}
}

// runsInForeground reports whether the entry's caller is waiting on it, so that
// the call can have only one at a time.
func (e *processEntry) runsInForeground() bool {
	return e.info.Kind == ProcessForeground || e.info.Kind == ProcessPython
}

// ownedBy reports whether the tool call owner under projectRoot started the
// entry. An owner without a tool call owns nothing.
func (e *processEntry) ownedBy(owner ProcessOwner, projectRoot string) bool {
	return owner.ToolUseID != "" && e.owner() == owner && sameProject(e.projectRoot, projectRoot)
}

// heldStop is a stop asked for by a tool call whose process is not listed yet.
type heldStop struct {
	owner       ProcessOwner
	projectRoot string
}

// maxHeldStops bounds the held stops. One whose process never starts — the
// command was refused, or had already ended when the stop was asked for — is
// never claimed, so the oldest give way to newer ones.
const maxHeldStops = 64

// processObserver is one OnProcessesChanged subscription. It is compared by
// pointer, so removing one never removes another registered with the same func.
type processObserver struct{ fn func(projectRoot string) }

// inventoryOpKind names the requests the inventory actor acts on — a closed set,
// as the shell registry's is, because every accessor waits for a reply.
type inventoryOpKind int

const (
	invTrack inventoryOpKind = iota
	invUntrack
	invList
	invLookup
	invStopOwned
	invCancellableOwned
	invObserve
	invUnobserve
)

type inventoryOp struct {
	kind        inventoryOpKind
	entry       *processEntry
	id          string
	owner       ProcessOwner
	projectRoot string
	observer    *processObserver
	resp        chan inventoryResp
}

type inventoryResp struct {
	list      []ProcessInfo
	entry     *processEntry
	owned     []*processEntry    // the processes a stop by owner, or a re-run, ends
	observers []*processObserver // who to tell about a track or untrack
	stopNow   bool               // the tracked process's call asked to stop before it was listed
	stale     bool               // a newer run of the tracked process's call is already listed
}

var (
	inventoryOps   = make(chan inventoryOp, 16)
	inventoryStart sync.Once
)

// inventoryCh is the actor's mailbox, starting the actor on first use (see
// registryCh for why every send goes through here).
func inventoryCh() chan<- inventoryOp {
	inventoryStart.Do(func() { go runProcessInventory() })
	return inventoryOps
}

// runProcessInventory owns the table and the observer list. Observers are
// handed back to the caller rather than called here, so a slow one stalls only
// the spawner that made the change, never every other process's bookkeeping.
func runProcessInventory() {
	entries := make(map[string]*processEntry)
	var observers []*processObserver
	var held []heldStop
	snapshot := func() []*processObserver { return append([]*processObserver(nil), observers...) }
	for op := range inventoryOps {
		switch op.kind {
		case invTrack:
			// Of the call's runs, the one asked for last is the one that goes on:
			// listed after an older run, it supersedes it; listed after a newer
			// one — its start outlasted the re-run's — it is the stale run.
			var superseded []*processEntry
			stale := false
			if op.entry.runsInForeground() {
				for _, entry := range entries {
					if !entry.runsInForeground() || !entry.ownedBy(op.entry.owner(), op.entry.projectRoot) {
						continue
					}
					if entry.order > op.entry.order {
						stale = true
					} else {
						superseded = append(superseded, entry)
					}
				}
			}
			entries[op.entry.info.ID] = op.entry
			stopNow := false
			if op.entry.info.ToolUseID != "" {
				for i, h := range held {
					if h.owner == op.entry.owner() && sameProject(h.projectRoot, op.entry.projectRoot) {
						held = append(held[:i:i], held[i+1:]...)
						stopNow = true
						break
					}
				}
			}
			op.resp <- inventoryResp{observers: snapshot(), stopNow: stopNow, stale: stale, owned: superseded}

		case invUntrack:
			// Only this entry: an id reused by a later process is that process's.
			if entries[op.entry.info.ID] == op.entry {
				delete(entries, op.entry.info.ID)
			}
			op.resp <- inventoryResp{observers: snapshot()}

		case invList:
			list := make([]ProcessInfo, 0, len(entries))
			for _, entry := range entries {
				if sameProject(entry.projectRoot, op.projectRoot) {
					list = append(list, entry.info)
				}
			}
			op.resp <- inventoryResp{list: list}

		case invLookup:
			op.resp <- inventoryResp{entry: entries[op.id]}

		case invStopOwned:
			var found []*processEntry
			for _, entry := range entries {
				if entry.ownedBy(op.owner, op.projectRoot) {
					found = append(found, entry)
				}
			}
			if len(found) == 0 {
				held = append(held, heldStop{owner: op.owner, projectRoot: op.projectRoot})
				if len(held) > maxHeldStops {
					held = append(held[:0:0], held[len(held)-maxHeldStops:]...)
				}
			}
			op.resp <- inventoryResp{owned: found}

		case invCancellableOwned:
			var found []*processEntry
			for _, entry := range entries {
				if entry.cancel != nil && entry.ownedBy(op.owner, op.projectRoot) {
					found = append(found, entry)
				}
			}
			op.resp <- inventoryResp{owned: found}

		case invObserve:
			observers = append(observers, op.observer)
			op.resp <- inventoryResp{}

		case invUnobserve:
			for i, o := range observers {
				if o == op.observer {
					observers = append(observers[:i:i], observers[i+1:]...)
					break
				}
			}
			op.resp <- inventoryResp{}

		default:
			jlog.Error("ops: process inventory received unhandled op kind %d", int(op.kind))
			op.resp <- inventoryResp{}
		}
	}
}

func askInventory(op inventoryOp) inventoryResp {
	op.resp = make(chan inventoryResp, 1)
	inventoryCh() <- op
	return <-op.resp
}

// trackProcess lists a started process, running in cwd in scope's tree, until
// the returned untrack is called. stop must end the process and must be safe to call more than once and after
// the process has gone. untrack is idempotent.
func trackProcess(id, kind, command string, scope PathScope, cwd string, owner ProcessOwner, order uint64, stop func()) (untrack func()) {
	return trackEntry(newProcessEntry(id, kind, command, scope, cwd, owner, order, stop))
}

// trackCancellableProcess is trackProcess for a command whose caller reports a
// cancel as one, so StopToolCommand can end it through cancel. cancel must be
// safe to call more than once and after the process has gone.
func trackCancellableProcess(id, kind, command string, scope PathScope, cwd string, owner ProcessOwner, order uint64, stop, cancel func()) (untrack func()) {
	entry := newProcessEntry(id, kind, command, scope, cwd, owner, order, stop)
	entry.cancel = cancel
	return trackEntry(entry)
}

// trackBackgroundProcess is trackProcess for a background task, which also
// carries its label and lifetime. Unnumbered: a background task is never
// superseded, so its order is never asked.
func trackBackgroundProcess(id, command, label, lifetime, pinID string, scope PathScope, cwd string, owner ProcessOwner, stop func()) (untrack func()) {
	entry := newProcessEntry(id, ProcessBackground, command, scope, cwd, owner, 0, stop)
	entry.info.Label, entry.info.Lifetime, entry.info.PinID = label, lifetime, pinID
	return trackEntry(entry)
}

// PinProcess is a process something other than the shell tool runs on a
// pin's behalf — a command typed into a Terminal pin — as TrackPinProcess
// lists it.
type PinProcess struct {
	ID          string // unique among the inventory's ids
	Kind        string // what runs it, e.g. ProcessTerminal
	Command     string
	Label       string
	ProjectRoot string // the project it is listed under
	Cwd         string
	PinID       string // the pin it belongs to; "" for none
	Lifetime    string // LifetimeHeld or LifetimeViewed
	// Stop ends it. It must be safe to call more than once and after the
	// process has gone.
	Stop func()
}

// TrackPinProcess lists p until the returned untrack is called. It belongs to
// no conversation, so it is never anyone's tool call to supersede or cancel;
// what it holds up is its lifetime's to say. untrack is idempotent.
func TrackPinProcess(p PinProcess) (untrack func()) {
	return trackEntry(&processEntry{
		info: ProcessInfo{
			ID: p.ID, Kind: p.Kind, Command: p.Command, Label: p.Label,
			StartedAt: time.Now().UnixMilli(), Cwd: p.Cwd,
			Lifetime: p.Lifetime, PinID: p.PinID,
		},
		projectRoot: p.ProjectRoot,
		stop:        p.Stop,
	})
}

func newProcessEntry(id, kind, command string, scope PathScope, cwd string, owner ProcessOwner, order uint64, stop func()) *processEntry {
	return &processEntry{
		info: ProcessInfo{
			ID: id, Kind: kind, Command: command,
			ConvID: owner.ConvID, ThreadID: owner.ThreadID, ToolUseID: owner.ToolUseID,
			StartedAt: time.Now().UnixMilli(),
			Cwd:       cwd, WorkspaceID: scope.Workspace(),
		},
		projectRoot: scope.ProjectRoot(),
		stop:        stop,
		order:       order,
	}
}

func trackEntry(entry *processEntry) (untrack func()) {
	projectRoot, owner, id, stop := entry.projectRoot, entry.owner(), entry.info.ID, entry.stop
	tracked := askInventory(inventoryOp{kind: invTrack, entry: entry})
	announceProcessesChanged(tracked.observers, projectRoot)
	if tracked.stopNow {
		stop()
	}
	if tracked.stale {
		jlog.Info("ops: %s is an earlier run of tool call %s (conv=%s thread=%s), listed after its re-run; stopping it",
			id, owner.ToolUseID, owner.ConvID, owner.ThreadID)
		stop()
	}
	for _, earlier := range tracked.owned {
		jlog.Info("ops: %s re-runs tool call %s (conv=%s thread=%s); stopping its earlier run %s",
			id, owner.ToolUseID, owner.ConvID, owner.ThreadID, earlier.info.ID)
		earlier.stop()
	}

	var once sync.Once
	return func() {
		once.Do(func() {
			announceProcessesChanged(askInventory(inventoryOp{kind: invUntrack, entry: entry}).observers, projectRoot)
		})
	}
}

// ListProcesses returns every process running under projectRoot, oldest first.
func ListProcesses(projectRoot string) []ProcessInfo {
	list := askInventory(inventoryOp{kind: invList, projectRoot: projectRoot}).list
	sort.Slice(list, func(i, j int) bool {
		if list[i].StartedAt != list[j].StartedAt {
			return list[i].StartedAt < list[j].StartedAt
		}
		return list[i].ID < list[j].ID
	})
	return list
}

// StopProcess stops the process with this id if it is running under projectRoot,
// and reports whether there was one. The entry leaves the table when the process
// has exited, not here.
func StopProcess(projectRoot, id string) bool {
	entry := askInventory(inventoryOp{kind: invLookup, id: id}).entry
	if entry == nil || !sameProject(entry.projectRoot, projectRoot) {
		return false
	}
	entry.stop()
	return true
}

// StopOwnedProcess stops every process the tool call owner started under
// projectRoot. When none is listed it holds the stop, and the next process listed
// for that owner there is stopped as it is listed: stopped reports a process was
// stopped now, held that the stop waits for one. An owner without a tool call
// names no process and does neither.
func StopOwnedProcess(projectRoot string, owner ProcessOwner) (stopped, held bool) {
	if owner.ToolUseID == "" {
		return false, false
	}
	owned := askInventory(inventoryOp{kind: invStopOwned, owner: owner, projectRoot: projectRoot}).owned
	if len(owned) == 0 {
		return false, true
	}
	for _, entry := range owned {
		entry.stop()
	}
	return true, false
}

// StopToolCommand ends the streaming command the tool call owner has running
// under projectRoot, as a cancel, and reports whether there was one. It is how
// the server ends a cancelled call's command itself, whatever state the engine
// that started it is in — a starved or detached engine would otherwise leave it
// running. The command's done chunk says it was cancelled, so the engine
// settles the call as cancelled and writes no verdict over the cancel, in
// whichever order that chunk and the engine's own cancel-tool reach it.
//
// Unlike StopOwnedProcess it holds nothing when none is listed: it is asked of
// every cancelled call, most of which never start a process, and a held stop
// would wait for a later call that happens to reuse the id. Background tasks
// and one-shot runs are left alone — the first outlive their call by design,
// and the second answer over a request whose cancel the engine owns.
func StopToolCommand(projectRoot string, owner ProcessOwner) bool {
	if owner.ToolUseID == "" {
		return false
	}
	owned := askInventory(inventoryOp{kind: invCancellableOwned, owner: owner, projectRoot: projectRoot}).owned
	for _, entry := range owned {
		entry.cancel()
	}
	return len(owned) > 0
}

// OnProcessesChanged calls fn with the project root whenever a process starts or
// exits there, until the returned remove is called. fn runs on the goroutine
// that made the change — a spawner — so it must return promptly; coalesce and
// read ListProcesses elsewhere.
func OnProcessesChanged(fn func(projectRoot string)) (remove func()) {
	observer := &processObserver{fn: fn}
	askInventory(inventoryOp{kind: invObserve, observer: observer})
	return func() { askInventory(inventoryOp{kind: invUnobserve, observer: observer}) }
}

func announceProcessesChanged(observers []*processObserver, projectRoot string) {
	for _, o := range observers {
		o.fn(projectRoot)
	}
}

// userStop is the stop half of a foreground command's entry: it records that
// the user asked, then cancels the command's context, so the call can say why
// it ended in the same words a killed background task does.
type userStop struct {
	once    sync.Once
	stopped chan struct{}
	cancel  func()
}

func newUserStop(cancel func()) *userStop {
	return &userStop{stopped: make(chan struct{}), cancel: cancel}
}

func (s *userStop) stop() {
	s.once.Do(func() { close(s.stopped) })
	s.cancel()
}

func (s *userStop) requested() bool {
	select {
	case <-s.stopped:
		return true
	default:
		return false
	}
}

// killedByUser is the verdict of a foreground command stopped from the
// inventory — the same text the registry records for a killed background task.
// errKilledByUser is the same verdict as an error, for the calls that return one.
const killedByUser = "Killed by user"

var errKilledByUser = errors.New(killedByUser) //nolint:staticcheck // a verdict the user reads whole, not a clause in a wrapped chain
