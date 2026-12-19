//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package term runs the interactive terminals the Terminal pin shows: a shell
// in a pseudo-terminal, owned by the server rather than by any window, so it
// goes on running while no one is looking at it and any number of viewers can
// attach to it at once.
//
// A terminal is known by an id its pin chose. The registry keeps what each has
// printed (a ring of the most recent output), the few terminal modes a viewer
// must be told about when it attaches part-way through, and — on disk, in the
// project's state folder — a snapshot of its scrollback, working directory and
// shell, so that after the app restarts the pin comes back with its history
// and a new shell where the old one was.
//
// Output is paced by its viewers: each acknowledges what it has drawn, and the
// shell is not read further while every viewer has too much undrawn, so a
// command that prints without end cannot flood a connection. A viewer far
// behind the others is stopped being sent to, and is sent the whole screen
// again once it catches up.
package term

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"juggler/internal/jlog"
)

// Tunables. The ring is what a viewer attaching later is shown, and what is
// written to disk for a restart; the water marks pace a shell against the
// fastest of its viewers.
const (
	ringBytes      = 1 << 20   // live output kept per terminal
	snapshotBytes  = 256 << 10 // scrollback kept on disk per terminal
	highWater      = 256 << 10 // stop reading the shell while every viewer has this much undrawn
	lagLimit       = 2 << 20   // a viewer this far behind is stopped and resynced
	readChunk      = 32 << 10
	saveInterval   = 20 * time.Second
	busyEvery      = time.Second // how often a shell is asked what it is running
	exitDrainGrace = 250 * time.Millisecond
	maxTypedNonces = 32
	// MaxInputBytes bounds one input frame; a paste larger than this arrives
	// in several.
	MaxInputBytes = 1 << 20
)

// jobStopGrace is how long an interrupted command has to stop before it is
// killed, and afterJobGrace what runs then: a variable so a test can run it
// when it chooses.
const jobStopGrace = 3 * time.Second

var afterJobGrace = func(f func()) { time.AfterFunc(jobStopGrace, f) }

// idRe is the shape of a terminal id: the same alphabet as a pin id, since a
// pin names its terminal and the id becomes a file name.
var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// ValidID reports whether id can name a terminal.
func ValidID(id string) bool { return idRe.MatchString(id) }

// ErrNoTerminal is returned for an id the registry has no terminal for.
var ErrNoTerminal = errors.New("no such terminal")

// Event is what a viewer is sent. A Reset event replaces everything the viewer
// has shown: History is what an earlier session printed (shown above a
// divider), Data what this one has. Otherwise Data is new output to append.
// Exited events say the shell has ended; the terminal stays until killed, so
// its output can still be read and a new shell started in it. Cwd is where the
// shell is: on a Reset event, and alone on an event saying it has moved. Gone
// events say the terminal was closed (Registry.Kill), and are the last a viewer
// is sent: a viewer still showing it starts it again if it should exist.
// Cols and Rows are the terminal's size: on a Reset event, the size to draw
// what it carries at; on a Resize event, alone, the size to draw at from there.
type Event struct {
	Data     string
	History  string
	Reset    bool
	Resize   bool
	Cols     int
	Rows     int
	Exited   bool
	ExitCode int
	Cwd      string
	Gone     bool
}

// Deliver hands one event to a viewer. It is called with the terminal's lock
// held, in the order the events happened, so it must not block — a viewer's
// connection is written to elsewhere, or one stalled link stops the terminal
// for everyone — and must not call back into the registry.
type Deliver func(Event)

// Config is how a registry finds what it needs from the server.
type Config struct {
	// Dir is where snapshots are kept; empty keeps none.
	Dir string
	// Env is the environment a shell for cmd starts with: the server's, the
	// project's overrides, and the terminal variables given.
	Env func(cmd *exec.Cmd, extra map[string]string) []string
	// Keep is the id of every terminal that should exist — those whose pins
	// are on a board — or nil when that cannot be told, which keeps them all.
	// Every PruneEvery, terminals and snapshots it does not name are closed
	// and deleted, once older than PruneGrace. Nil Keep prunes nothing.
	Keep       func() map[string]bool
	PruneEvery time.Duration
	PruneGrace time.Duration
	// OnBusy is told when a terminal's shell starts running a command in the
	// foreground, and calls the done it returns once that command is no longer
	// what the shell is running: it ended, another took its place, the shell
	// exited, or the terminal was closed. Nil tells nothing.
	OnBusy func(Busy) (done func())
}

// Busy is a command a terminal's shell is running in the foreground.
type Busy struct {
	TermID  string
	Command string // its command line; "" when it could not be read
	Cwd     string // where the terminal last said it was
	// Stop interrupts it, as Ctrl-C does, and kills it if the shell is still
	// running it once it has had jobStopGrace to stop. The shell is left.
	Stop func()
}

// Registry is every terminal of one server.
type Registry struct {
	cfg Config

	mu     lock
	terms  map[string]*Terminal
	closed bool

	stopSaver  chan struct{}
	saverOnce  sync.Once
	pruneTimer *time.Timer
}

// NewRegistry is a registry with no terminals yet.
func NewRegistry(cfg Config) *Registry {
	return &Registry{cfg: cfg, mu: newLock(), terms: map[string]*Terminal{}, stopSaver: make(chan struct{})}
}

// TypeIn is text to type into a terminal once, at its prompt, without pressing
// Enter: the nonce is what makes it once, however many viewers ask.
type TypeIn struct {
	Text  string `json:"text"`
	Nonce string `json:"nonce"`
}

// EnsureOptions are what a terminal is started with when it is not running.
type EnsureOptions struct {
	Profile string // a Profile id; empty is the default
	Dir     string // where to start; used when there is no snapshot to say
	Cols    int
	Rows    int
	// Restart starts a new shell in a terminal whose shell has ended. Without
	// it such a terminal is left as it is, to be read.
	Restart bool
	TypeIn  *TypeIn
}

// Info describes a terminal.
type Info struct {
	ID       string `json:"termId"`
	Profile  string `json:"profile"`
	Label    string `json:"label"`
	Cwd      string `json:"cwd"`
	Running  bool   `json:"running"`
	ExitCode int    `json:"exitCode"`
	Restored bool   `json:"restored"`
	// Busy is whether its shell is running a command in the foreground, as
	// last looked (every busyEvery); Command is that command's line.
	Busy    bool   `json:"busy"`
	Command string `json:"command,omitempty"`
}

// Ensure makes sure a terminal of this id exists — restored from its snapshot
// when it has one — with a shell running in it, unless its shell ended and
// Restart was not asked for. Text to type in is typed once its shell is ready.
func (r *Registry) Ensure(id string, opts EnsureOptions) (Info, error) {
	if !ValidID(id) {
		return Info{}, fmt.Errorf("invalid terminal id %q", id)
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return Info{}, errors.New("terminals are shutting down")
	}
	r.saverOnce.Do(func() { go r.saveLoop() })
	t := r.terms[id]
	created := false
	if t == nil {
		t = newTerminal(r, id)
		created = true
		if snap, ok := r.loadSnapshot(id); ok {
			t.restore(snap)
		}
		r.terms[id] = t
	}
	r.mu.Unlock()

	if err := t.ensureRunning(opts, created); err != nil {
		if created {
			r.mu.Lock()
			if r.terms[id] == t {
				delete(r.terms, id)
			}
			r.mu.Unlock()
		}
		return Info{}, err
	}
	if opts.TypeIn != nil {
		t.typeIn(*opts.TypeIn)
	}
	return t.info(), nil
}

// get is the terminal of this id, or nil.
func (r *Registry) get(id string) *Terminal {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.terms[id]
}

// Attach makes viewer a viewer of the terminal, sending it everything the
// terminal holds as a Reset event and then each event as it happens. Attaching
// again replaces the earlier attachment and sends everything again.
func (r *Registry) Attach(id, viewer string, deliver Deliver) error {
	t := r.get(id)
	if t == nil {
		return ErrNoTerminal
	}
	t.attach(viewer, deliver)
	return nil
}

// Detach ends one viewer's attachment to one terminal.
func (r *Registry) Detach(id, viewer string) {
	if t := r.get(id); t != nil {
		t.detach(viewer)
	}
}

// DetachAll ends every attachment of a viewer that has gone.
func (r *Registry) DetachAll(viewer string) {
	r.mu.Lock()
	terms := make([]*Terminal, 0, len(r.terms))
	for _, t := range r.terms {
		terms = append(terms, t)
	}
	r.mu.Unlock()
	for _, t := range terms {
		t.detach(viewer)
	}
}

// Input types data into the terminal, as the user at viewer — which makes it
// the viewer in use (see Report). An Enter may have run a cd, so where the
// shell is is looked at again soon after.
func (r *Registry) Input(id, viewer, data string) error {
	t := r.get(id)
	if t == nil {
		return ErrNoTerminal
	}
	t.use(viewer)
	if strings.ContainsAny(data, "\r\n") {
		t.lookForCwdSoon()
	}
	return t.write([]byte(data))
}

// Report records the box a viewer shows the terminal in, in cells at the text
// size it wants. A terminal has one size, its shell's, and every viewer draws
// at it: it is the box of the viewer in use — the one last typed into, or that
// claimed it by being focused or shown — or, while no viewer attached is in
// use, the box of the last to report. A change of size is sent to every viewer
// as a Resize event, in order with the output, so each draws what was printed
// before it at the old size and what follows at the new.
func (r *Registry) Report(id, viewer string, cols, rows int, claim bool) error {
	t := r.get(id)
	if t == nil {
		return ErrNoTerminal
	}
	t.report(viewer, cols, rows, claim)
	return nil
}

// Ack records that a viewer has drawn n more bytes of a terminal's output.
func (r *Registry) Ack(id, viewer string, n int) {
	if t := r.get(id); t != nil {
		t.ack(viewer, n)
	}
}

// Clear forgets what a terminal has printed, as a viewer's Clear does: all but
// the line its cursor is on. Every viewer is sent what is left.
func (r *Registry) Clear(id string) error {
	t := r.get(id)
	if t == nil {
		return ErrNoTerminal
	}
	t.clear()
	return nil
}

// Placed records the row (from 1) a viewer's cursor is on once it has drawn a
// terminal's history: what the first shell after a restart is told, if it
// asks where its cursor is.
func (r *Registry) Placed(id string, row int) {
	if t := r.get(id); t != nil {
		t.placed(row)
	}
}

// Kill ends a terminal for good: its shell and everything started from it,
// its viewers' attachments, and its snapshot. Each viewer is told it has gone.
func (r *Registry) Kill(id string) {
	r.mu.Lock()
	t := r.terms[id]
	delete(r.terms, id)
	r.mu.Unlock()
	if t != nil {
		t.kill(true)
	}
	r.removeSnapshot(id)
}

// List describes every terminal, in id order.
func (r *Registry) List() []Info {
	r.mu.Lock()
	terms := make([]*Terminal, 0, len(r.terms))
	for _, t := range r.terms {
		terms = append(terms, t)
	}
	r.mu.Unlock()
	out := make([]Info, 0, len(terms))
	for _, t := range terms {
		out = append(out, t.info())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// Prune kills every terminal and deletes every snapshot whose id keep does not
// name — terminals whose pins are gone. A terminal started within grace is
// spared: its pin may not have reached the board yet.
func (r *Registry) Prune(keep map[string]bool, grace time.Duration) {
	r.mu.Lock()
	var doomed []string
	for id, t := range r.terms {
		// Spared only while strictly inside grace: Windows' monotonic clock
		// moves in coarse ticks, so a terminal pruned in the tick it started
		// in has zero elapsed, and a zero grace must still take it.
		if !keep[id] && time.Since(t.createdAt) >= grace {
			doomed = append(doomed, id)
		}
	}
	r.mu.Unlock()
	for _, id := range doomed {
		jlog.Info("[Terminal] Closing %s: its pin is gone", id)
		r.Kill(id)
	}
	for _, id := range r.snapshotIDs() {
		if !keep[id] && r.get(id) == nil {
			r.removeSnapshot(id)
		}
	}
}

// PruneSoon prunes in a moment, by Config.Keep: after a board changed, once a
// pin moved between boards has had time to arrive on the other. Calls in the
// meantime are one prune.
func (r *Registry) PruneSoon() {
	if r.cfg.Keep == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.pruneTimer != nil {
		return
	}
	r.pruneTimer = time.AfterFunc(pruneSoonDelay, func() {
		r.mu.Lock()
		r.pruneTimer = nil
		closed := r.closed
		r.mu.Unlock()
		if closed {
			return
		}
		if keep := r.cfg.Keep(); keep != nil {
			r.Prune(keep, r.cfg.PruneGrace)
		}
	})
}

// pruneSoonDelay is how long PruneSoon waits.
const pruneSoonDelay = 5 * time.Second

// Shutdown saves every terminal's snapshot and ends every shell, returning once
// each has gone. A hung-up shell writes its history as it exits, and the server
// exiting first would have it killed before it could (on macOS the
// childcontain reaper takes it at once), losing what was typed this session.
// The registry starts no terminal after it.
func (r *Registry) Shutdown() {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	if r.pruneTimer != nil {
		r.pruneTimer.Stop()
		r.pruneTimer = nil
	}
	terms := make([]*Terminal, 0, len(r.terms))
	for _, t := range r.terms {
		terms = append(terms, t)
	}
	r.terms = map[string]*Terminal{}
	r.mu.Unlock()
	close(r.stopSaver)
	gone := make([]<-chan struct{}, 0, len(terms))
	for _, t := range terms {
		r.saveSnapshot(t)
		gone = append(gone, t.kill(false))
	}
	for _, g := range gone {
		<-g
	}
}

// saveLoop writes the snapshot of every terminal that has printed since its
// last one, so a crash loses at most an interval of history.
func (r *Registry) saveLoop() {
	tick := time.NewTicker(saveInterval)
	defer tick.Stop()
	var pruneTick <-chan time.Time
	if r.cfg.Keep != nil && r.cfg.PruneEvery > 0 {
		pt := time.NewTicker(r.cfg.PruneEvery)
		defer pt.Stop()
		pruneTick = pt.C
	}
	busyTick := time.NewTicker(busyEvery)
	defer busyTick.Stop()
	for {
		select {
		case <-r.stopSaver:
			return
		case <-busyTick.C:
			r.checkBusy()
		case <-pruneTick:
			if keep := r.cfg.Keep(); keep != nil {
				r.Prune(keep, r.cfg.PruneGrace)
			}
		case <-tick.C:
			r.mu.Lock()
			terms := make([]*Terminal, 0, len(r.terms))
			for _, t := range r.terms {
				terms = append(terms, t)
			}
			r.mu.Unlock()
			for _, t := range terms {
				if t.takeDirty() {
					r.saveSnapshot(t)
				}
			}
		}
	}
}

// viewer is one attachment.
type viewer struct {
	deliver Deliver
	unacked int
	lagging bool
	// cols and rows are the box it last reported, 0 until it does; usedAt
	// orders when it was last in use, 0 for never.
	cols, rows int
	usedAt     uint64
}

// Terminal is one terminal: a shell, when one is running, and what it printed.
type Terminal struct {
	reg       *Registry
	id        string
	createdAt time.Time

	mu       lock
	saving   lock          // held while its snapshot is written (saveSnapshot)
	paced    chan struct{} // nudged when a viewer acks or leaves, or the shell goes
	proc     process
	gen      int // which shell this is, so a late exit of an old one is ignored
	endedGen int // the last shell known to have exited, whose output is no longer paced
	profile  Profile
	dir      string // where the current shell started
	cwd      string // where it was last reported or seen to be
	cols     int
	rows     int

	history  []byte // what an earlier session printed, from a snapshot
	restored bool
	// The first shell after a restart starts below the history, keeping the
	// screen, and is told the row it starts on (answerRowLocked). firstRead is
	// whether such a shell has yet to print: its first output is where it may
	// ask where its cursor is. asked is whether it asked and has not been told;
	// row is the row (from 1) the first viewer to draw the history said its
	// cursor is on (placed), 0 until one says.
	firstRead bool
	asked     bool
	row       int
	ring      []byte
	carry     []byte // the start of a UTF-8 sequence a read split
	modes     modes
	osc       oscScanner

	viewers map[string]*viewer
	inUse   string // the viewer whose box the terminal is the size of; "" for none
	useSeq  uint64 // counts viewers coming into use, to order them

	running  bool
	exitCode int
	dirty    bool

	sawOutput bool
	pending   *TypeIn // typed once the shell is ready
	typed     []string
	quietTime *time.Timer

	job     *job   // what the shell is running in the foreground, as last looked
	jobDone func() // what Config.OnBusy handed back for it

	cwdCheck *time.Timer // looks where the shell is, a moment after Enter
}

func newTerminal(r *Registry, id string) *Terminal {
	return &Terminal{
		reg: r, id: id, createdAt: time.Now(), mu: newLock(), saving: newLock(), paced: make(chan struct{}, 1),
		viewers: map[string]*viewer{}, cols: 80, rows: 24,
	}
}

// restore takes up where a snapshot left off.
func (t *Terminal) restore(s snapshot) {
	t.history = s.Scrollback
	t.restored = len(s.Scrollback) > 0
	t.cwd = s.Cwd
	t.typed = s.Typed
	if s.Cols > 0 && s.Rows > 0 {
		t.cols, t.rows = s.Cols, s.Rows
	}
	if p, ok := findProfile(s.Profile); ok {
		t.profile = p
	}
}

// ensureRunning starts a shell when there is none and one should be started.
func (t *Terminal) ensureRunning(opts EnsureOptions, created bool) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.running {
		return nil
	}
	if !created && !opts.Restart && t.proc == nil && t.gen > 0 {
		// Its shell ended and nobody asked for another.
		return nil
	}
	if opts.Cols > 0 && opts.Rows > 0 && t.inUse == "" {
		// The size of the pin that asked, unless a viewer is in use, whose
		// box it is.
		t.setSizeLocked(opts.Cols, opts.Rows)
	}
	if t.profile.ID == "" {
		p, ok := findProfile(opts.Profile)
		if !ok {
			p, ok = defaultProfile()
		}
		if !ok {
			return errors.New("no shell was found to run in a terminal")
		}
		t.profile = p
	}
	dir := firstDir(t.cwd, opts.Dir)
	if t.gen > 0 {
		// A new shell in a terminal that had one: what the old one printed
		// stays above, and the new one starts on a clean line.
		t.ringAppend([]byte(resetModes + "\r\n"))
		t.modes = modes{}
	}
	return t.startLocked(dir)
}

// startLocked starts a shell in dir.
func (t *Terminal) startLocked(dir string) error {
	cmd := t.profile.command(dir)
	cmd.Dir = dir
	if t.reg.cfg.Env != nil {
		cmd.Env = t.reg.cfg.Env(cmd, terminalEnv(t.profile))
	}
	// The first shell after a restart starts below the history, without
	// clearing it off the screen.
	keepScreen := t.gen == 0 && t.restored
	proc, err := startProcess(cmd, t.cols, t.rows, keepScreen)
	if err != nil {
		return fmt.Errorf("could not start %s: %w", t.profile.Label, err)
	}
	t.firstRead, t.asked, t.row = keepScreen, false, 0
	t.proc = proc
	t.gen++
	t.dir = dir
	if t.cwd == "" {
		t.cwd = dir
	}
	t.running = true
	t.exitCode = 0
	t.sawOutput = false
	t.dirty = true
	gen := t.gen
	readDone := make(chan struct{})
	go t.readLoop(proc, gen, readDone)
	go t.waitLoop(proc, gen, readDone)
	jlog.Info("[Terminal] Started %s (%s) in %s, pid %d", t.id, t.profile.Label, dir, proc.Pid())
	return nil
}

// readLoop copies what the shell prints to the terminal until it stops.
func (t *Terminal) readLoop(proc process, gen int, done chan<- struct{}) {
	defer close(done)
	buf := make([]byte, readChunk)
	for {
		n, err := proc.Read(buf)
		if n > 0 {
			t.output(buf[:n], gen)
		}
		if err != nil {
			return
		}
	}
}

// waitLoop waits for the shell to end, gives what it printed last a moment to
// arrive, and records its end.
func (t *Terminal) waitLoop(proc process, gen int, readDone <-chan struct{}) {
	code := proc.Wait()
	// What it printed last is read without waiting for viewers: nobody is
	// left to be slowed down.
	t.mu.Lock()
	t.endedGen = gen
	t.nudgePacing()
	t.mu.Unlock()
	select {
	case <-readDone:
	case <-time.After(exitDrainGrace):
	}
	proc.Close()
	<-readDone

	t.mu.Lock()
	if t.gen != gen || t.proc != proc {
		t.mu.Unlock()
		return
	}
	t.proc = nil
	t.running = false
	t.exitCode = code
	t.dirty = true
	t.flushCarryLocked()
	for _, v := range t.viewers {
		v.deliver(Event{Exited: true, ExitCode: code})
	}
	t.nudgePacing()
	t.mu.Unlock()
	t.clearJob()
	jlog.Info("[Terminal] Shell of %s exited with %d", t.id, code)
	t.reg.saveSnapshot(t)
}

// checkBusy asks every terminal's shell what it is running in the foreground.
func (r *Registry) checkBusy() {
	r.mu.Lock()
	terms := make([]*Terminal, 0, len(r.terms))
	for _, t := range r.terms {
		terms = append(terms, t)
	}
	r.mu.Unlock()
	for _, t := range terms {
		t.checkBusy()
	}
}

// checkBusy asks the shell what it is running in the foreground and, when that
// changed, tells Config.OnBusy.
func (t *Terminal) checkBusy() {
	t.mu.Lock()
	proc := t.proc
	noJobs := t.profile.noJobs
	t.mu.Unlock()
	if proc == nil || noJobs {
		return
	}
	var now *job
	if j, ok := proc.Foreground(); ok {
		now = &j
	}

	t.mu.Lock()
	if t.proc != proc || sameJob(t.job, now) {
		// The shell ended while it was asked, which cleared its job; or nothing
		// changed.
		t.mu.Unlock()
		return
	}
	done := t.jobDone
	t.job, t.jobDone = now, nil
	cwd := t.cwd
	t.mu.Unlock()
	if done != nil {
		done()
	}
	onBusy := t.reg.cfg.OnBusy
	if now == nil || onBusy == nil {
		return
	}
	j := *now
	done = onBusy(Busy{TermID: t.id, Command: j.command, Cwd: cwd, Stop: func() { t.stopJob(proc, j) }})
	t.mu.Lock()
	if t.proc == proc && sameJob(t.job, &j) && t.jobDone == nil {
		t.jobDone = done
		done = nil
	}
	t.mu.Unlock()
	if done != nil {
		// It ended, or the shell did, while it was being told.
		done()
	}
}

// sameJob reports whether a and b are the same job, or both none.
func sameJob(a, b *job) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.id == b.id
}

// clearJob forgets the shell's job, the shell having ended.
func (t *Terminal) clearJob() {
	t.mu.Lock()
	done := t.jobDone
	t.job, t.jobDone = nil, nil
	t.mu.Unlock()
	if done != nil {
		done()
	}
}

// stopJob interrupts a job the shell proc is running, and kills it if that
// shell is still running it once it has had jobStopGrace to stop.
func (t *Terminal) stopJob(proc process, j job) {
	jlog.Info("[Terminal] Interrupting %q in %s", j.command, t.id)
	proc.Interrupt(j)
	afterJobGrace(func() {
		t.mu.Lock()
		current := t.proc == proc
		t.mu.Unlock()
		if !current {
			return
		}
		if now, ok := proc.Foreground(); ok && now.id == j.id {
			jlog.Info("[Terminal] Killing %q in %s: it outlived its interrupt", j.command, t.id)
			proc.KillJob(j)
		}
	})
}

// output takes one read of the shell's output: keeps it, sends it to every
// viewer keeping up, and waits while every viewer is too far behind.
func (t *Terminal) output(b []byte, gen int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.gen != gen {
		return
	}
	if t.firstRead {
		// A question of where the cursor is, asked as the shell starts, is the
		// terminal's to answer, once, with the row below the history the first
		// viewer to draw it says (answerRowLocked): left to the viewers, each
		// attached would answer it.
		t.firstRead = false
		if i := bytes.Index(b, cursorQuery); i >= 0 {
			b = append(b[:i:i], b[i+len(cursorQuery):]...)
			t.asked = true
			t.answerRowLocked()
			if len(b) == 0 {
				return
			}
		}
	}
	t.ringAppend(b)
	bracketedBefore := t.modes.bracketedPaste()
	t.modes.scan(b)
	movedTo := ""
	if cwd := t.osc.scan(b); cwd != "" && cwd != t.cwd {
		t.cwd = cwd
		movedTo = cwd
	}
	t.dirty = true

	data := t.decodeLocked(b)
	if data != "" {
		for _, v := range t.viewers {
			if v.lagging {
				continue
			}
			v.deliver(Event{Data: data})
			v.unacked += len(data)
			if v.unacked > lagLimit {
				v.lagging = true
			}
		}
	}
	if movedTo != "" {
		t.tellCwdLocked()
	}

	if !t.sawOutput {
		t.sawOutput = true
	}
	if t.pending != nil {
		if !bracketedBefore && t.modes.bracketedPaste() {
			t.flushPendingLocked()
		} else {
			t.armQuietLocked()
		}
	}

	for t.mustWaitLocked() {
		if t.gen != gen || t.endedGen == gen {
			// Another shell's loop may be waiting too, and the nudge that woke
			// this one may have been for it.
			t.nudgePacing()
			break
		}
		t.mu.Unlock()
		<-t.paced
		t.mu.Lock()
	}
}

// nudgePacing wakes a read loop waiting for its viewers, to look again.
func (t *Terminal) nudgePacing() {
	select {
	case t.paced <- struct{}{}:
	default:
	}
}

// mustWaitLocked reports whether every viewer keeping up has too much undrawn.
// With none attached the shell runs free: nobody is there to be flooded.
func (t *Terminal) mustWaitLocked() bool {
	keeping := 0
	for _, v := range t.viewers {
		if v.lagging {
			continue
		}
		keeping++
		if v.unacked < highWater {
			return false
		}
	}
	return keeping > 0
}

// decodeLocked is b as text, holding back the start of a UTF-8 sequence the
// read split so that it is sent whole with the next.
func (t *Terminal) decodeLocked(b []byte) string {
	if len(t.carry) > 0 {
		b = append(append([]byte{}, t.carry...), b...)
		t.carry = nil
	}
	cut := len(b)
	for i := len(b) - 1; i >= 0 && i >= len(b)-utf8.UTFMax; i-- {
		if utf8.RuneStart(b[i]) {
			if !utf8.FullRune(b[i:]) {
				cut = i
			}
			break
		}
	}
	if cut < len(b) {
		t.carry = append([]byte{}, b[cut:]...)
	}
	return string(b[:cut])
}

// flushCarryLocked sends whatever was held back, once nothing more will come.
func (t *Terminal) flushCarryLocked() {
	if len(t.carry) == 0 {
		return
	}
	data := string(t.carry)
	t.carry = nil
	for _, v := range t.viewers {
		if !v.lagging {
			v.deliver(Event{Data: data})
		}
	}
}

// ringAppend keeps b, dropping the oldest output beyond the ring's size. The
// cut is made after a line break, so what is kept never starts part-way
// through an escape sequence or a character.
func (t *Terminal) ringAppend(b []byte) {
	t.ring = append(t.ring, b...)
	if len(t.ring) <= ringBytes+ringBytes/4 {
		return
	}
	t.ring = trimToLine(t.ring, ringBytes)
}

// trimToLine is the last n bytes of b, or fewer, starting after a line break.
func trimToLine(b []byte, n int) []byte {
	if len(b) <= n {
		return b
	}
	start := len(b) - n
	for i := start; i < len(b); i++ {
		if b[i] == '\n' {
			start = i + 1
			break
		}
	}
	return append([]byte{}, b[start:]...)
}

// tellCwdLocked tells every viewer keeping up where the shell is. One that
// is behind is told with the rest when it catches up (replayLocked).
func (t *Terminal) tellCwdLocked() {
	for _, v := range t.viewers {
		if !v.lagging {
			v.deliver(Event{Cwd: t.cwd})
		}
	}
}

// cwdCheckDelay is how long after Enter is typed the shell's directory is
// looked at: time for a cd to have run. A shell that says where it is (OSC 7)
// is heard at once; this is for the many that say nothing.
const cwdCheckDelay = 300 * time.Millisecond

// lookForCwdSoon asks the system where the shell is once typing has paused
// after an Enter. Typing more Enters in the meantime pushes the look back.
func (t *Terminal) lookForCwdSoon() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.proc == nil {
		return
	}
	if t.cwdCheck != nil {
		t.cwdCheck.Reset(cwdCheckDelay)
		return
	}
	t.cwdCheck = time.AfterFunc(cwdCheckDelay, t.lookForCwd)
}

// lookForCwd asks the system where the shell is, and tells the viewers if it
// has moved. Asked without the lock: on macOS it runs lsof.
func (t *Terminal) lookForCwd() {
	t.mu.Lock()
	proc := t.proc
	t.mu.Unlock()
	if proc == nil {
		return
	}
	dir := lookupDir(proc.Pid())
	if dir == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.proc != proc || dir == t.cwd {
		return
	}
	t.cwd = dir
	t.dirty = true
	t.tellCwdLocked()
}

// lookupDir is where a process is; a variable so tests can say.
var lookupDir = processDir

// replayLocked is everything a newly attached viewer is shown.
func (t *Terminal) replayLocked() Event {
	ev := Event{Reset: true, Cols: t.cols, Rows: t.rows, History: string(t.history), Cwd: t.cwd}
	ev.Data = string(t.ring) + t.modes.restore()
	if !t.running && t.gen > 0 {
		ev.Exited = true
		ev.ExitCode = t.exitCode
	}
	return ev
}

// attach adds a viewer and sends it everything held.
func (t *Terminal) attach(id string, deliver Deliver) {
	t.mu.Lock()
	defer t.mu.Unlock()
	ev := t.replayLocked()
	v := &viewer{deliver: deliver, unacked: len(ev.Data) + len(ev.History)}
	if old := t.viewers[id]; old != nil {
		// Attached again: the same viewer, with the same box, and in use if it was.
		v.cols, v.rows, v.usedAt = old.cols, old.rows, old.usedAt
	}
	t.viewers[id] = v
	deliver(ev)
	if t.modes.altScreen() && t.proc != nil {
		// A full-screen program drew its screen before this viewer was here,
		// and what of it is in the ring may have been cut. Ask it to draw again.
		t.nudgeLocked()
	}
	t.nudgePacing()
}

// detach removes a viewer.
func (t *Terminal) detach(id string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.viewers[id]; !ok {
		return
	}
	delete(t.viewers, id)
	if t.inUse == id {
		t.handOnLocked()
	}
	t.nudgePacing()
}

// ack records a viewer's progress, and resends everything to a viewer that
// fell behind once it has caught up with what it was sent.
func (t *Terminal) ack(id string, n int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	v := t.viewers[id]
	if v == nil || n <= 0 {
		return
	}
	v.unacked -= n
	if v.unacked < 0 {
		v.unacked = 0
	}
	if v.lagging && v.unacked == 0 {
		v.lagging = false
		ev := t.replayLocked()
		v.unacked = len(ev.Data) + len(ev.History)
		v.deliver(ev)
	}
	t.nudgePacing()
}

// clear is Registry.Clear.
func (t *Terminal) clear() {
	t.mu.Lock()
	t.history = nil
	if i := bytes.LastIndexByte(t.ring, '\n'); i >= 0 {
		t.ring = append([]byte{}, t.ring[i+1:]...)
	}
	t.dirty = true
	for _, v := range t.viewers {
		if v.lagging {
			// Sent everything once it catches up, which is now this.
			continue
		}
		ev := t.replayLocked()
		v.unacked = len(ev.Data) + len(ev.History)
		v.deliver(ev)
	}
	// No viewer has a history left to draw: a shell that asks, or asked, where
	// it starts below it is told the top row, where a cleared screen's cursor is.
	t.row = 1
	t.answerRowLocked()
	t.mu.Unlock()
	t.nudgePacing()
}

// placed is told by a viewer the row (from 1) its cursor is on once it has
// drawn the history: where the first shell after a restart starts. The first
// to say is believed; every viewer draws the same history at the same size.
func (t *Terminal) placed(row int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if row <= 0 || t.row != 0 {
		return
	}
	t.row = row
	t.answerRowLocked()
}

// answerRowLocked tells the shell the row it starts on, once it has asked and
// a viewer has said. A shell that never asks is told nothing.
func (t *Terminal) answerRowLocked() {
	if !t.asked || t.row == 0 || t.proc == nil {
		return
	}
	t.asked = false
	_, _ = t.proc.Write(cursorAt(min(t.row, t.rows)))
}

// write types into the shell.
func (t *Terminal) write(b []byte) error {
	t.mu.Lock()
	proc := t.proc
	t.mu.Unlock()
	if proc == nil {
		return nil
	}
	_, err := proc.Write(b)
	return err
}

// use makes a viewer the one in use, and the terminal the size of its box.
func (t *Terminal) use(id string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if v := t.viewers[id]; v != nil {
		t.useLocked(id, v)
	}
}

// useLocked makes v, attached as id, the viewer in use.
func (t *Terminal) useLocked(id string, v *viewer) {
	t.useSeq++
	v.usedAt = t.useSeq
	t.inUse = id
	if v.cols > 0 && v.rows > 0 {
		t.setSizeLocked(v.cols, v.rows)
	}
}

// report records a viewer's box, and makes it the terminal's size when that
// viewer is in use — or claims it, or no viewer is.
func (t *Terminal) report(id string, cols, rows int, claim bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	v := t.viewers[id]
	if v == nil {
		return
	}
	v.cols, v.rows = clampSize(cols, rows)
	switch {
	case claim:
		t.useLocked(id, v)
	case t.inUse == id || t.inUse == "":
		t.setSizeLocked(v.cols, v.rows)
	}
}

// handOnLocked passes the terminal to the viewer in use most recently, once
// the one in use has gone; with none, nobody is in use and the size stays.
func (t *Terminal) handOnLocked() {
	t.inUse = ""
	var next string
	var nextV *viewer
	for id, v := range t.viewers {
		if v.usedAt > 0 && (nextV == nil || v.usedAt > nextV.usedAt) {
			next, nextV = id, v
		}
	}
	if nextV != nil {
		t.inUse = next
		if nextV.cols > 0 && nextV.rows > 0 {
			t.setSizeLocked(nextV.cols, nextV.rows)
		}
	}
}

// setSizeLocked sets the terminal's size, telling every viewer keeping up
// before the shell, so that each draws at the new size from the same point in
// the output. A viewer behind is sent the size with everything else when it
// catches up.
func (t *Terminal) setSizeLocked(cols, rows int) {
	cols, rows = clampSize(cols, rows)
	if cols == t.cols && rows == t.rows {
		return
	}
	t.cols, t.rows = cols, rows
	t.dirty = true
	for _, v := range t.viewers {
		if !v.lagging {
			v.deliver(Event{Resize: true, Cols: cols, Rows: rows})
		}
	}
	if t.proc != nil {
		_ = t.proc.Resize(cols, rows)
	}
}

// nudgeLocked makes a full-screen program redraw by changing the size and
// changing it back: each change is a SIGWINCH (or ConPTY's equivalent).
func (t *Terminal) nudgeLocked() {
	if t.rows < 2 {
		return
	}
	_ = t.proc.Resize(t.cols, t.rows-1)
	_ = t.proc.Resize(t.cols, t.rows)
}

// typeIn types text in once per nonce: now if the shell is ready for it,
// otherwise as soon as it is.
func (t *Terminal) typeIn(in TypeIn) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if in.Text == "" || in.Nonce == "" {
		return
	}
	for _, n := range t.typed {
		if n == in.Nonce {
			return
		}
	}
	if t.pending != nil && t.pending.Nonce == in.Nonce {
		return
	}
	t.pending = &in
	if t.proc == nil {
		return
	}
	if t.modes.bracketedPaste() {
		t.flushPendingLocked()
		return
	}
	if t.sawOutput {
		t.armQuietLocked()
	}
}

// armQuietLocked types the pending text once the shell has been quiet for a
// moment after printing: the sign of a prompt waiting for input, for a shell
// that never says so by turning bracketed paste on.
func (t *Terminal) armQuietLocked() {
	if t.quietTime != nil {
		t.quietTime.Stop()
	}
	t.quietTime = time.AfterFunc(quietBeforeTyping, func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		t.flushPendingLocked()
	})
}

const quietBeforeTyping = 300 * time.Millisecond

// flushPendingLocked types the pending text, and records it as typed.
func (t *Terminal) flushPendingLocked() {
	in := t.pending
	if in == nil || t.proc == nil {
		return
	}
	t.pending = nil
	if t.quietTime != nil {
		t.quietTime.Stop()
		t.quietTime = nil
	}
	t.typed = append(t.typed, in.Nonce)
	if len(t.typed) > maxTypedNonces {
		t.typed = t.typed[len(t.typed)-maxTypedNonces:]
	}
	t.dirty = true
	_, _ = t.proc.Write([]byte(typedText(in.Text, t.modes.bracketedPaste())))
}

// typedText is text as it should be typed, so that typing it runs nothing: no
// control character survives — not ESC, which could end a bracketed paste
// early, nor a key such as Ctrl-O, which runs the line in bash and zsh. Inside
// a bracketed paste, when the shell has asked for one, line breaks and tabs
// stay, being pasted rather than pressed; otherwise each is a space.
func typedText(text string, bracketed bool) string {
	text = trimTrailingNewlines(text)
	out := make([]rune, 0, len(text))
	for _, r := range text {
		switch {
		case r == '\r' || r == '\n' || r == '\t':
			if !bracketed {
				r = ' '
			}
		case unicode.IsControl(r):
			continue
		}
		out = append(out, r)
	}
	if bracketed {
		return "\x1b[200~" + string(out) + "\x1b[201~"
	}
	return string(out)
}

func trimTrailingNewlines(s string) string {
	for len(s) > 0 && (s[len(s)-1] == '\n' || s[len(s)-1] == '\r') {
		s = s[:len(s)-1]
	}
	return s
}

// kill ends the shell and every attachment. tell sends each viewer a Gone
// event first, as closing a terminal does; a shutdown tells nobody, its
// viewers attaching afresh to the next server. What it returns is closed once
// the shell and everything it started are gone.
func (t *Terminal) kill(tell bool) <-chan struct{} {
	t.mu.Lock()
	proc := t.proc
	t.proc = nil
	t.running = false
	t.gen++
	if tell {
		for _, v := range t.viewers {
			v.deliver(Event{Gone: true})
		}
	}
	t.viewers = map[string]*viewer{}
	t.inUse = ""
	if t.quietTime != nil {
		t.quietTime.Stop()
	}
	if t.cwdCheck != nil {
		t.cwdCheck.Stop()
	}
	t.nudgePacing()
	t.mu.Unlock()
	t.clearJob()
	if proc == nil {
		gone := make(chan struct{})
		close(gone)
		return gone
	}
	gone := proc.Terminate()
	proc.Close()
	return gone
}

// takeDirty reports whether the terminal changed since it was last asked.
func (t *Terminal) takeDirty() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	d := t.dirty
	t.dirty = false
	return d
}

// info describes the terminal.
func (t *Terminal) info() Info {
	t.mu.Lock()
	defer t.mu.Unlock()
	info := Info{
		ID: t.id, Profile: t.profile.ID, Label: t.profile.Label, Cwd: t.cwd,
		Running: t.running, ExitCode: t.exitCode, Restored: t.restored,
	}
	if t.job != nil {
		info.Busy, info.Command = true, t.job.command
	}
	return info
}

// clampSize keeps a size within what a terminal can be.
func clampSize(cols, rows int) (int, int) {
	return min(max(cols, 2), 1000), min(max(rows, 1), 500)
}

// firstDir is the first of dirs that is a directory, or the user's home.
func firstDir(dirs ...string) string {
	for _, d := range dirs {
		if d == "" {
			continue
		}
		if st, err := os.Stat(d); err == nil && st.IsDir() {
			return d
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		return home
	}
	return "."
}
