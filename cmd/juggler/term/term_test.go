//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import (
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeProc is a shell the test scripts: what it prints is sent on out, what is
// typed into it is kept, and it exits with what is sent on exit.
type fakeProc struct {
	out    chan []byte
	exit   chan int
	closed chan struct{}
	once   sync.Once
	wrote  chan struct{} // signalled each time something is typed

	mu      lock
	typed   strings.Builder
	sizes   [][2]int
	fg      *job
	signals []string

	keepScreen bool // started not to clear the screen
}

func newFakeProc() *fakeProc {
	return &fakeProc{out: make(chan []byte, 16), exit: make(chan int, 1), closed: make(chan struct{}), wrote: make(chan struct{}, 1), mu: newLock()}
}

func (p *fakeProc) Read(b []byte) (int, error) {
	select {
	case chunk := <-p.out:
		return copy(b, chunk), nil
	case <-p.closed:
		return 0, io.EOF
	}
}

func (p *fakeProc) Write(b []byte) (int, error) {
	p.mu.Lock()
	p.typed.Write(b)
	p.mu.Unlock()
	select {
	case p.wrote <- struct{}{}:
	default:
	}
	return len(b), nil
}

// waitTyped waits until what has been typed satisfies ok, failing at the
// test's deadline rather than a span of its own.
func (p *fakeProc) waitTyped(t *testing.T, what string, ok func(string) bool) string {
	t.Helper()
	deadline, has := t.Deadline()
	var expire <-chan time.Time
	if has {
		timer := time.NewTimer(time.Until(deadline) - time.Second)
		defer timer.Stop()
		expire = timer.C
	}
	for {
		got := p.typedText()
		if ok(got) {
			return got
		}
		select {
		case <-p.wrote:
		case <-expire:
			t.Fatalf("never typed %s; typed %q", what, got)
		}
	}
}

func (p *fakeProc) typedText() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.typed.String()
}

func (p *fakeProc) Resize(cols, rows int) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sizes = append(p.sizes, [2]int{cols, rows})
	return nil
}

func (p *fakeProc) Pid() int { return 0 }

func (p *fakeProc) Wait() int {
	select {
	case code := <-p.exit:
		return code
	case <-p.closed:
		return -1
	}
}

func (p *fakeProc) Terminate() <-chan struct{} {
	p.Close()
	gone := make(chan struct{})
	close(gone)
	return gone
}

func (p *fakeProc) Close() { p.once.Do(func() { close(p.closed) }) }

// running sets what the fake shell says it is running, nil for its prompt.
func (p *fakeProc) running(j *job) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.fg = j
}

func (p *fakeProc) Foreground() (job, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.fg == nil {
		return job{}, false
	}
	return *p.fg, true
}

func (p *fakeProc) Interrupt(j job) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.signals = append(p.signals, "INT "+j.command)
}

func (p *fakeProc) KillJob(j job) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.signals = append(p.signals, "KILL "+j.command)
}

// withFakeShell makes every terminal the test starts run on a fakeProc, handed
// to the test on the returned channel as each starts.
func withFakeShell(t *testing.T) <-chan *fakeProc {
	t.Helper()
	started := make(chan *fakeProc, 8)
	prevStart := startProcess
	startProcess = func(_ *exec.Cmd, _, _ int, keepScreen bool) (process, error) {
		p := newFakeProc()
		p.keepScreen = keepScreen
		started <- p
		return p, nil
	}
	profileCache.Lock()
	prevList, prevAt := profileCache.list, profileCache.at
	profileCache.list = []Profile{{ID: "fake", Label: "fake", Default: true, path: "/bin/sh"}}
	profileCache.at = time.Now()
	profileCache.Unlock()
	t.Cleanup(func() {
		startProcess = prevStart
		profileCache.Lock()
		profileCache.list, profileCache.at = prevList, prevAt
		profileCache.Unlock()
	})
	return started
}

// recorder is a viewer that keeps every event it is sent.
type recorder struct {
	mu     lock
	events []Event
	signal chan struct{}
}

func newRecorder() *recorder { return &recorder{signal: make(chan struct{}, 1024), mu: newLock()} }

func (r *recorder) deliver(ev Event) {
	r.mu.Lock()
	r.events = append(r.events, ev)
	r.mu.Unlock()
	select {
	case r.signal <- struct{}{}:
	default:
	}
}

func (r *recorder) snapshot() []Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Event{}, r.events...)
}

// waitFor waits until the events so far satisfy ok, failing at the test's
// deadline rather than a span of its own.
func (r *recorder) waitFor(t *testing.T, what string, ok func([]Event) bool) []Event {
	t.Helper()
	deadline, has := t.Deadline()
	var expire <-chan time.Time
	if has {
		timer := time.NewTimer(time.Until(deadline) - time.Second)
		defer timer.Stop()
		expire = timer.C
	}
	for {
		evs := r.snapshot()
		if ok(evs) {
			return evs
		}
		select {
		case <-r.signal:
		case <-expire:
			t.Fatalf("never saw %s; events: %+v", what, evs)
		}
	}
}

func liveData(evs []Event) string {
	var b strings.Builder
	for _, ev := range evs {
		if !ev.Reset {
			b.WriteString(ev.Data)
		}
	}
	return b.String()
}

func TestTerminalAttachReplaysThenStreams(t *testing.T) {
	started := withFakeShell(t)
	reg := NewRegistry(Config{})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{Cols: 100, Rows: 30}); err != nil {
		t.Fatal(err)
	}
	proc := <-started

	early := newRecorder()
	if err := reg.Attach("t1", "early", early.deliver); err != nil {
		t.Fatal(err)
	}
	proc.out <- []byte("$ ls\r\nfile\r\n")
	early.waitFor(t, "the first output", func(evs []Event) bool { return strings.Contains(liveData(evs), "file") })

	// A viewer attaching later is sent all of it at once, at the terminal's size.
	late := newRecorder()
	if err := reg.Attach("t1", "late", late.deliver); err != nil {
		t.Fatal(err)
	}
	first := late.snapshot()[0]
	if !first.Reset || shown(first) != "$ ls\nfile" || first.Cols != 100 || first.Rows != 30 {
		t.Fatalf("replay = %+v", first)
	}

	// Then both hear what comes next, and typing reaches the shell.
	proc.out <- []byte("more\r\n")
	for _, r := range []*recorder{early, late} {
		r.waitFor(t, "the next output", func(evs []Event) bool { return strings.Contains(liveData(evs), "more") })
	}
	if err := reg.Input("t1", "v", "echo hi\r"); err != nil {
		t.Fatal(err)
	}
	if got := proc.typedText(); got != "echo hi\r" {
		t.Fatalf("typed = %q", got)
	}

	// The shell ending is told to every viewer, and the terminal stays to be read.
	proc.exit <- 3
	late.waitFor(t, "the exit", func(evs []Event) bool {
		last := evs[len(evs)-1]
		return last.Exited && last.ExitCode == 3
	})
	if info := reg.List(); len(info) != 1 || info[0].Running || info[0].ExitCode != 3 {
		t.Fatalf("after exit: %+v", info)
	}
	again := newRecorder()
	_ = reg.Attach("t1", "again", again.deliver)
	if ev := again.snapshot()[0]; !ev.Reset || !ev.Exited || ev.ExitCode != 3 || !strings.Contains(ev.Data, "more") {
		t.Fatalf("replay of an ended terminal = %+v", ev)
	}

	// Ensure without Restart leaves it ended; with Restart starts a new shell.
	if info, _ := reg.Ensure("t1", EnsureOptions{}); info.Running {
		t.Fatal("Ensure restarted an ended shell unasked")
	}
	if info, err := reg.Ensure("t1", EnsureOptions{Restart: true}); err != nil || !info.Running {
		t.Fatalf("restart: %+v, %v", info, err)
	}
	<-started
}

// sizesSeen is the size of each Resize event in evs, in order.
func sizesSeen(evs []Event) [][2]int {
	var sizes [][2]int
	for _, ev := range evs {
		if ev.Resize {
			sizes = append(sizes, [2]int{ev.Cols, ev.Rows})
		}
	}
	return sizes
}

// indexOf is the index of the first event in evs that ok accepts, or -1.
func indexOf(evs []Event, ok func(Event) bool) int {
	for i, ev := range evs {
		if ok(ev) {
			return i
		}
	}
	return -1
}

// procSizes is every size the shell was set to after it started.
func procSizes(p *fakeProc) [][2]int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([][2]int{}, p.sizes...)
}

// One terminal, two viewers of different sizes: the shell is the size of the
// one in use, every viewer is told each change in order with the output, and
// a viewer that is not in use cannot take the size by reporting its box.
func TestTerminalIsTheSizeOfTheViewerInUse(t *testing.T) {
	started := withFakeShell(t)
	reg := NewRegistry(Config{})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{Cols: 100, Rows: 30}); err != nil {
		t.Fatal(err)
	}
	proc := <-started
	desk, phone := newRecorder(), newRecorder()
	_ = reg.Attach("t1", "desk", desk.deliver)
	_ = reg.Attach("t1", "phone", phone.deliver)

	// With no viewer in use, a box reported is the size, and both are told.
	_ = reg.Report("t1", "desk", 120, 40, false)
	if got := procSizes(proc); len(got) == 0 || got[len(got)-1] != [2]int{120, 40} {
		t.Fatalf("the shell's sizes after the first report: %v", got)
	}
	for name, r := range map[string]*recorder{"desk": desk, "phone": phone} {
		if got := sizesSeen(r.snapshot()); len(got) != 1 || got[0] != [2]int{120, 40} {
			t.Fatalf("%s was told %v", name, got)
		}
	}

	// Typing on the desk makes it the one in use: the phone's box is noted, no more.
	_ = reg.Input("t1", "desk", "ls\r")
	_ = reg.Report("t1", "phone", 40, 20, false)
	if got := procSizes(proc); got[len(got)-1] != [2]int{120, 40} {
		t.Fatalf("a viewer not in use resized the shell: %v", got)
	}
	if got := sizesSeen(desk.snapshot()); len(got) != 1 {
		t.Fatalf("the desk was told of a resize that did not happen: %v", got)
	}

	// Typing on the phone takes the size, at a point in the output both agree on.
	proc.out <- []byte("before\r\n")
	for _, r := range []*recorder{desk, phone} {
		r.waitFor(t, "the output before", func(evs []Event) bool { return strings.Contains(liveData(evs), "before") })
	}
	_ = reg.Input("t1", "phone", "x")
	if got := procSizes(proc); got[len(got)-1] != [2]int{40, 20} {
		t.Fatalf("typing on the phone left the shell at %v", got)
	}
	proc.out <- []byte("after\r\n")
	for name, r := range map[string]*recorder{"desk": desk, "phone": phone} {
		evs := r.waitFor(t, "the output after", func(evs []Event) bool { return strings.Contains(liveData(evs), "after") })
		before := indexOf(evs, func(ev Event) bool { return strings.Contains(ev.Data, "before") })
		resize := indexOf(evs, func(ev Event) bool { return ev.Resize && ev.Cols == 40 && ev.Rows == 20 })
		after := indexOf(evs, func(ev Event) bool { return strings.Contains(ev.Data, "after") })
		if before < 0 || resize <= before || after <= resize {
			t.Fatalf("%s saw before at %d, the resize at %d, after at %d: %+v", name, before, resize, after, evs)
		}
	}

	// The desk's window growing while the phone is in use changes nothing; the
	// desk being focused again takes the size back, at its new box.
	_ = reg.Report("t1", "desk", 130, 40, false)
	if got := procSizes(proc); got[len(got)-1] != [2]int{40, 20} {
		t.Fatalf("a box change took the size: %v", got)
	}
	_ = reg.Report("t1", "desk", 130, 40, true)
	if got := procSizes(proc); got[len(got)-1] != [2]int{130, 40} {
		t.Fatalf("a claim left the shell at %v", got)
	}

	// The one in use going hands the size to the one in use before it.
	reg.Detach("t1", "desk")
	if got := procSizes(proc); got[len(got)-1] != [2]int{40, 20} {
		t.Fatalf("after the desk went, the shell is %v", got)
	}
	if got := sizesSeen(phone.snapshot()); got[len(got)-1] != [2]int{40, 20} {
		t.Fatalf("the phone was told %v", got)
	}

	// A full-screen program is made to redraw for a viewer attaching, by a
	// size changed and changed back, which no viewer is told of.
	proc.out <- []byte("\x1b[?1049h")
	phone.waitFor(t, "the alternate screen", func(evs []Event) bool { return strings.Contains(liveData(evs), "\x1b[?1049h") })
	told := len(sizesSeen(phone.snapshot()))
	late := newRecorder()
	_ = reg.Attach("t1", "late", late.deliver)
	if got := procSizes(proc); got[len(got)-1] != [2]int{40, 20} || got[len(got)-2] != [2]int{40, 19} {
		t.Fatalf("the redraw nudge: %v", got)
	}
	if got := sizesSeen(phone.snapshot()); len(got) != told {
		t.Fatalf("the redraw nudge was told: %v", got)
	}
	if got := sizesSeen(late.snapshot()); len(got) != 0 || late.snapshot()[0].Cols != 40 || late.snapshot()[0].Rows != 20 {
		t.Fatalf("a viewer attaching is sent the size on its replay alone: %+v", late.snapshot())
	}
}

// busyLog is a Config.OnBusy that keeps what it was told: "busy <command>" as
// each command is listed, "done <command>" as it is unlisted.
type busyLog struct {
	mu    lock
	lines []string
	stops map[string]func()
}

func newBusyLog() *busyLog { return &busyLog{mu: newLock(), stops: map[string]func(){}} }

func (b *busyLog) onBusy(busy Busy) func() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.lines = append(b.lines, "busy "+busy.Command)
	b.stops[busy.Command] = busy.Stop
	return func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		b.lines = append(b.lines, "done "+busy.Command)
	}
}

func (b *busyLog) said() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.Join(b.lines, ", ")
}

func (b *busyLog) stop(command string) {
	b.mu.Lock()
	stop := b.stops[command]
	b.mu.Unlock()
	stop()
}

// A command the shell runs in the foreground is told to OnBusy once, however
// often it is looked at, and its end is told when the shell is back at its
// prompt, moves on to another command, or goes.
func TestTerminalTellsWhatItsShellIsRunning(t *testing.T) {
	started := withFakeShell(t)
	busy := newBusyLog()
	reg := NewRegistry(Config{OnBusy: busy.onBusy})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{}); err != nil {
		t.Fatal(err)
	}
	proc := <-started

	reg.checkBusy()
	if got := busy.said(); got != "" {
		t.Fatalf("a shell at its prompt was told as %q", got)
	}
	proc.running(&job{id: 10, command: "make test"})
	reg.checkBusy()
	reg.checkBusy()
	if info := reg.List()[0]; !info.Busy || info.Command != "make test" {
		t.Fatalf("listed as %+v", info)
	}
	proc.running(&job{id: 11, command: "vim"})
	reg.checkBusy()
	proc.running(nil)
	reg.checkBusy()
	if got, want := busy.said(), "busy make test, done make test, busy vim, done vim"; got != want {
		t.Fatalf("told %q, want %q", got, want)
	}
	if info := reg.List()[0]; info.Busy {
		t.Fatalf("still listed busy: %+v", info)
	}

	proc.running(&job{id: 12, command: "top"})
	reg.checkBusy()
	reg.Kill("t1")
	if got := busy.said(); !strings.HasSuffix(got, "busy top, done top") {
		t.Fatalf("closing a busy terminal told %q", got)
	}
}

// A shell forks a command before it execs it, and the fork already leads the
// foreground group: looked at in between, the job reads as the shell. What it
// execs is told in its place, under the same group; a command line that could
// not be read changes nothing.
func TestTerminalTellsWhatAJobExecs(t *testing.T) {
	started := withFakeShell(t)
	busy := newBusyLog()
	reg := NewRegistry(Config{OnBusy: busy.onBusy})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{}); err != nil {
		t.Fatal(err)
	}
	proc := <-started

	proc.running(&job{id: 20, command: "/bin/sh"})
	reg.checkBusy()
	proc.running(&job{id: 20, command: "sleep 300"})
	reg.checkBusy()
	proc.running(&job{id: 20, command: ""})
	reg.checkBusy()
	if info := reg.List()[0]; !info.Busy || info.Command != "sleep 300" {
		t.Fatalf("listed as %+v", info)
	}
	proc.running(nil)
	reg.checkBusy()
	if got, want := busy.said(), "busy /bin/sh, done /bin/sh, busy sleep 300, done sleep 300"; got != want {
		t.Fatalf("told %q, want %q", got, want)
	}
}

// Stopping a command interrupts it, and kills it only if the shell is still
// running it once it has had its grace.
func TestTerminalStopInterruptsThenKills(t *testing.T) {
	started := withFakeShell(t)
	var graceUp func()
	prevAfter := afterJobGrace
	afterJobGrace = func(f func()) { graceUp = f }
	t.Cleanup(func() { afterJobGrace = prevAfter })
	busy := newBusyLog()
	reg := NewRegistry(Config{OnBusy: busy.onBusy})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{}); err != nil {
		t.Fatal(err)
	}
	proc := <-started

	signals := func() string {
		proc.mu.Lock()
		defer proc.mu.Unlock()
		return strings.Join(proc.signals, ", ")
	}
	expect := func(want string) {
		t.Helper()
		if got := signals(); got != want {
			t.Fatalf("signals = %q, want %q", got, want)
		}
	}

	// It does not stop: interrupted, then killed.
	proc.running(&job{id: 10, command: "stubborn"})
	reg.checkBusy()
	busy.stop("stubborn")
	expect("INT stubborn")
	graceUp()
	expect("INT stubborn, KILL stubborn")

	// It stops when interrupted: never killed.
	proc.running(&job{id: 11, command: "polite"})
	reg.checkBusy()
	busy.stop("polite")
	proc.running(nil)
	graceUp()
	expect("INT stubborn, KILL stubborn, INT polite")
}

// Where the shell is goes to its viewers as it moves: said by the shell (OSC
// 7), or seen a moment after Enter is typed. It comes with the replay too.
func TestTerminalTellsWhereItsShellIs(t *testing.T) {
	started := withFakeShell(t)
	dirMu := newLock()
	dir := "/start"
	prevLookup := lookupDir
	lookupDir = func(int) string {
		dirMu.Lock()
		defer dirMu.Unlock()
		return dir
	}
	t.Cleanup(func() { lookupDir = prevLookup })
	reg := NewRegistry(Config{})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	proc := <-started
	v := newRecorder()
	_ = reg.Attach("t1", "v", v.deliver)
	moves := func(evs []Event) []string {
		var out []string
		for _, ev := range evs {
			if !ev.Reset && ev.Data == "" && ev.Cwd != "" {
				out = append(out, ev.Cwd)
			}
		}
		return out
	}

	proc.out <- []byte("\x1b]7;file://host/srv/app\x07$ ")
	v.waitFor(t, "the move the shell said", func(evs []Event) bool { return strings.Join(moves(evs), ",") == "/srv/app" })

	dirMu.Lock()
	dir = "/srv/app/web"
	dirMu.Unlock()
	if err := reg.Input("t1", "v", "cd web\r"); err != nil {
		t.Fatal(err)
	}
	v.waitFor(t, "the move seen after Enter", func(evs []Event) bool { return strings.Join(moves(evs), ",") == "/srv/app,/srv/app/web" })

	late := newRecorder()
	_ = reg.Attach("t1", "late", late.deliver)
	if first := late.snapshot()[0]; !first.Reset || first.Cwd != "/srv/app/web" {
		t.Fatalf("the replay says the shell is in %q", first.Cwd)
	}
}

func TestTerminalPacesTheShellByItsViewers(t *testing.T) {
	withFakeShell(t)
	reg := NewRegistry(Config{})
	defer reg.Shutdown()
	if _, err := reg.Ensure("t1", EnsureOptions{}); err != nil {
		t.Fatal(err)
	}
	term := reg.get("t1")
	term.mu.Lock()
	gen := term.gen
	term.mu.Unlock()

	slow, fast := newRecorder(), newRecorder()
	_ = reg.Attach("t1", "slow", slow.deliver)
	_ = reg.Attach("t1", "fast", fast.deliver)

	chunk := []byte(strings.Repeat("x", highWater/2) + "\n")
	term.output(chunk, gen) // under the high water for both: returns at once

	// Past it for both: output waits, until one of them catches up.
	returned := make(chan struct{})
	go func() {
		term.output(chunk, gen)
		close(returned)
	}()
	fast.waitFor(t, "the second chunk", func(evs []Event) bool { return len(liveData(evs)) == 2*len(chunk) })
	term.mu.Lock()
	waiting := term.mustWaitLocked()
	term.mu.Unlock()
	if !waiting {
		t.Fatal("two viewers past the high water, and the shell is not held")
	}
	reg.Ack("t1", "fast", 2*len(chunk))
	<-returned

	// The fast viewer paces the shell; the slow one, far enough behind, is
	// stopped being sent to.
	for sent := 2 * len(chunk); sent <= lagLimit; sent += len(chunk) {
		term.output(chunk, gen)
		reg.Ack("t1", "fast", len(chunk))
	}
	term.mu.Lock()
	lagging := term.viewers["slow"].lagging
	term.mu.Unlock()
	if !lagging {
		t.Fatal("a viewer past the lag limit is still being sent output")
	}
	before := len(slow.snapshot())
	term.output([]byte("ignored by the laggard\n"), gen)
	if len(slow.snapshot()) != before {
		t.Fatal("a lagging viewer was sent output")
	}

	// Once it has drawn everything it was sent, it is sent the whole screen.
	slow.mu.Lock()
	owed := len(liveData(slow.events)) + len(slow.events[0].Data)
	slow.mu.Unlock()
	reg.Ack("t1", "slow", owed)
	evs := slow.snapshot()
	last := evs[len(evs)-1]
	if !last.Reset || !strings.HasSuffix(shown(last), "ignored by the laggard") {
		t.Fatalf("resync = reset %v, %d bytes", last.Reset, len(last.Data))
	}
}

func TestTerminalHoldsBackASplitCharacter(t *testing.T) {
	withFakeShell(t)
	reg := NewRegistry(Config{})
	defer reg.Shutdown()
	_, _ = reg.Ensure("t1", EnsureOptions{})
	term := reg.get("t1")
	term.mu.Lock()
	gen := term.gen
	term.mu.Unlock()
	v := newRecorder()
	_ = reg.Attach("t1", "v", v.deliver)

	euro := []byte("€") // three bytes
	term.output(append([]byte("price "), euro[:2]...), gen)
	term.output(append(euro[2:], " ok"...), gen)
	if got := liveData(v.snapshot()); got != "price € ok" {
		t.Fatalf("got %q", got)
	}
}

func TestTerminalTypesInOnceAtTheShellsPrompt(t *testing.T) {
	started := withFakeShell(t)
	reg := NewRegistry(Config{})
	defer reg.Shutdown()
	in := &TypeIn{Text: "git status\n", Nonce: "n1"}
	if _, err := reg.Ensure("t1", EnsureOptions{TypeIn: in}); err != nil {
		t.Fatal(err)
	}
	proc := <-started
	if got := proc.typedText(); got != "" {
		t.Fatalf("typed %q before the shell was ready", got)
	}

	// A shell that turns bracketed paste on is ready: the text goes in as a
	// paste, without the line break that would run it.
	v := newRecorder()
	_ = reg.Attach("t1", "v", v.deliver)
	proc.out <- []byte("\x1b[?2004h$ ")
	v.waitFor(t, "the prompt", func(evs []Event) bool { return strings.Contains(liveData(evs), "$ ") })
	// Typed under the same hold as the prompt is sent, just after it.
	got := proc.waitTyped(t, "the command", func(s string) bool { return s != "" })
	if got != "\x1b[200~git status\x1b[201~" {
		t.Fatalf("typed %q", got)
	}

	// Asked again — another window mounting the same pin — it is not typed twice.
	if _, err := reg.Ensure("t1", EnsureOptions{TypeIn: in}); err != nil {
		t.Fatal(err)
	}
	if got := proc.typedText(); strings.Count(got, "git status") != 1 {
		t.Fatalf("typed twice: %q", got)
	}
}

func TestTypedTextNeverRunsAnything(t *testing.T) {
	if got := typedText("a\nb\r\n", false); got != "a b" {
		t.Fatalf("unbracketed = %q", got)
	}
	if got := typedText("a\nb\n", true); got != "\x1b[200~a\nb\x1b[201~" {
		t.Fatalf("bracketed = %q", got)
	}
	// A paste's own end marker would end the paste early, and what follows it
	// would be typed — a carriage return there runs the line.
	if got := typedText("echo hi\x1b[201~\r#", true); got != "\x1b[200~echo hi[201~\r#\x1b[201~" {
		t.Fatalf("an end marker inside a paste = %q", got)
	}
	// Control keys run a line without a line break: Ctrl-O is accept-line in
	// bash and zsh. Every one goes, and a tab, which would complete, is a space.
	if got := typedText("touch x\x0f", false); got != "touch x" {
		t.Fatalf("Ctrl-O = %q", got)
	}
	if got := typedText("a\tb\x03\x7fc\u009bd\x1be", false); got != "a bcde" {
		t.Fatalf("control characters = %q", got)
	}
	if got := typedText("a\tb\x04", true); got != "\x1b[200~a\tb\x1b[201~" {
		t.Fatalf("a pasted tab = %q", got)
	}
}

// Closing a terminal tells everyone watching it, so a window still showing its
// pin starts it again — as one does after Restart shell in another window —
// rather than keeping a screen nothing reaches. A shutdown tells nobody: the
// server is going, and its viewers attach afresh to the next one.
func TestKillTellsItsViewersItIsGone(t *testing.T) {
	withFakeShell(t)
	reg := NewRegistry(Config{})
	for _, id := range []string{"t1", "t2"} {
		if _, err := reg.Ensure(id, EnsureOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	killed, kept := newRecorder(), newRecorder()
	_ = reg.Attach("t1", "v", killed.deliver)
	_ = reg.Attach("t2", "v", kept.deliver)

	reg.Kill("t1")
	if evs := killed.snapshot(); !evs[len(evs)-1].Gone {
		t.Fatalf("a viewer of a killed terminal was told %+v", evs[len(evs)-1])
	}
	reg.Shutdown()
	for _, ev := range kept.snapshot() {
		if ev.Gone {
			t.Fatal("a shutdown told a viewer its terminal was gone")
		}
	}
}

func TestModesAreRestoredForALateViewer(t *testing.T) {
	var m modes
	m.scan([]byte("\x1b[?1049h\x1b[?25l\x1b[?10"))
	m.scan([]byte("06h\x1b[?1;2004h text \x1b[?2004l"))
	if !m.altScreen() || m.bracketedPaste() {
		t.Fatalf("alt %v, paste %v", m.altScreen(), m.bracketedPaste())
	}
	if got := m.restore(); got != "\x1b[?1h\x1b[?25l\x1b[?1006h" {
		t.Fatalf("restore = %q", got)
	}
}

func TestOSCReportsTheShellsDirectory(t *testing.T) {
	var s oscScanner
	if got := s.scan([]byte("\x1b]7;file://host/Users/me/my%20proj\x07")); got != "/Users/me/my proj" {
		t.Fatalf("OSC 7 = %q", got)
	}
	s.scan([]byte("\x1b]9;9;\"C:\\code\""))
	if got := s.scan([]byte("\x1b\\")); got != `C:\code` {
		t.Fatalf("OSC 9;9 split across reads = %q", got)
	}
	if got := s.scan([]byte("\x1b]0;a title\x07")); got != "" {
		t.Fatalf("a title is no directory: %q", got)
	}
}

func TestTerminalComesBackAfterARestart(t *testing.T) {
	started := withFakeShell(t)
	dir := t.TempDir()
	cwd := t.TempDir()
	reg := NewRegistry(Config{Dir: dir})
	if _, err := reg.Ensure("t1", EnsureOptions{Dir: cwd, Cols: 90, Rows: 20, TypeIn: &TypeIn{Text: "x", Nonce: "n1"}}); err != nil {
		t.Fatal(err)
	}
	proc := <-started
	v := newRecorder()
	_ = reg.Attach("t1", "v", v.deliver)
	proc.out <- []byte("\x1b[?2004hbefore the restart\r\n")
	v.waitFor(t, "output", func(evs []Event) bool { return strings.Contains(liveData(evs), "restart") })
	reg.Shutdown()

	again := NewRegistry(Config{Dir: dir})
	defer again.Shutdown()
	info, err := again.Ensure("t1", EnsureOptions{Dir: t.TempDir(), TypeIn: &TypeIn{Text: "x", Nonce: "n1"}})
	if err != nil {
		t.Fatal(err)
	}
	if !info.Restored || !info.Running || info.Cwd != cwd {
		t.Fatalf("restored = %+v", info)
	}
	proc = <-started
	r := newRecorder()
	_ = again.Attach("t1", "r", r.deliver)
	ev := r.snapshot()[0]
	if shown(ev) != "before the restart\n--" || ev.Cols != 90 || ev.Rows != 20 {
		t.Fatalf("replay after restart = %+v", ev)
	}
	// What was typed before the restart is not typed again.
	proc.out <- []byte("\x1b[?2004h$ ")
	r.waitFor(t, "the prompt", func(evs []Event) bool { return strings.Contains(liveData(evs), "$ ") })
	if got := proc.typedText(); got != "" {
		t.Fatalf("typed %q again after the restart", got)
	}

	// Killed, it leaves nothing to restore.
	again.Kill("t1")
	if _, ok := again.loadSnapshot("t1"); ok {
		t.Fatal("a killed terminal's snapshot is still there")
	}
}

// A terminal is kept as the lines it showed, and each shell after a restart
// starts below them: a ConPTY's asks where its cursor is, and the terminal
// answers with the row below the history and divider its viewers draw, so
// that what the shell then draws by moving to rows of the screen lands below
// the history. Across restarts, every session is kept in the order it ran.
func TestRestoredHistoryKeepsItsOrderAcrossRestarts(t *testing.T) {
	started := withFakeShell(t)
	dir := t.TempDir()
	for i, cmd := range []string{"first", "second", "third"} {
		reg := NewRegistry(Config{Dir: dir})
		if _, err := reg.Ensure("t1", EnsureOptions{Cols: 40, Rows: 10}); err != nil {
			t.Fatal(err)
		}
		proc := <-started
		v := newRecorder()
		_ = reg.Attach("t1", "v", v.deliver)
		row := 1
		var out string
		if i == 0 {
			if proc.keepScreen {
				t.Fatal("a new terminal's shell started to keep the screen")
			}
			// A ConPTY clears the screen as its shell starts.
			out = "\x1b[2J\x1b[H"
		} else {
			if !proc.keepScreen {
				t.Fatal("a restored shell did not start below its history")
			}
			// The history and the divider under it, then the row it starts on.
			row = min(strings.Count(shown(v.snapshot()[0]), "\n")+2, 10)
			out = string(cursorQuery)
		}
		// Drawn by moves to rows of the screen, as a ConPTY draws.
		out += "\x1b[" + strconv.Itoa(row) + ";1H\x1b[K$ " + cmd + "\r\n" + cmd + " ran\r\n\x1b[" + strconv.Itoa(min(row+2, 10)) + ";1H$ "
		proc.out <- []byte(out)
		evs := v.waitFor(t, cmd, func(evs []Event) bool { return strings.Contains(liveData(evs), cmd+" ran") })
		if want := cursorAt(row); i > 0 && proc.typedText() != string(want) {
			t.Fatalf("session %d: the shell was told %q, want %q", i+1, proc.typedText(), want)
		}
		if strings.Contains(liveData(evs), string(cursorQuery)) {
			t.Fatalf("a viewer was asked where its cursor is: %q", liveData(evs))
		}
		reg.Shutdown()
	}
	again := NewRegistry(Config{Dir: dir})
	defer again.Shutdown()
	if _, err := again.Ensure("t1", EnsureOptions{Cols: 40, Rows: 10}); err != nil {
		t.Fatal(err)
	}
	<-started
	r := newRecorder()
	_ = again.Attach("t1", "r", r.deliver)
	want := "$ first\nfirst ran\n$\n\n$ second\nsecond ran\n$\n\n$ third\nthird ran\n$\n--"
	if got := shown(r.snapshot()[0]); got != want {
		t.Fatalf("shown after three sessions =\n%q\nwant\n%q", got, want)
	}
}

// Clearing a terminal forgets what it printed — this session's and what was
// restored — but the line its cursor is on: every viewer is shown what is
// left, and that is all a restart brings back.
func TestClearIsForgottenForGood(t *testing.T) {
	started := withFakeShell(t)
	dir := t.TempDir()
	reg := NewRegistry(Config{Dir: dir})
	if _, err := reg.Ensure("t1", EnsureOptions{Cols: 90, Rows: 20}); err != nil {
		t.Fatal(err)
	}
	proc := <-started
	v := newRecorder()
	_ = reg.Attach("t1", "v", v.deliver)
	proc.out <- []byte("restored output\r\n")
	v.waitFor(t, "output", func(evs []Event) bool { return strings.Contains(liveData(evs), "restored") })
	reg.Shutdown()

	again := NewRegistry(Config{Dir: dir})
	if _, err := again.Ensure("t1", EnsureOptions{}); err != nil {
		t.Fatal(err)
	}
	proc = <-started
	r := newRecorder()
	_ = again.Attach("t1", "r", r.deliver)
	proc.out <- []byte("this session\r\n$ ")
	r.waitFor(t, "the prompt", func(evs []Event) bool { return strings.Contains(liveData(evs), "$ ") })

	if err := again.Clear("t1"); err != nil {
		t.Fatal(err)
	}
	evs := r.waitFor(t, "a fresh screen", func(evs []Event) bool { return len(evs) > 1 && evs[len(evs)-1].Reset })
	if ev := evs[len(evs)-1]; ev.Divider || shown(ev) != "$" {
		t.Fatalf("after clearing, a viewer is shown %+v", ev)
	}
	again.Shutdown()

	last := NewRegistry(Config{Dir: dir})
	defer last.Shutdown()
	if _, err := last.Ensure("t1", EnsureOptions{}); err != nil {
		t.Fatal(err)
	}
	<-started
	f := newRecorder()
	_ = last.Attach("t1", "f", f.deliver)
	if ev := f.snapshot()[0]; strings.Contains(ev.History, "restored") || strings.Contains(ev.History, "this session") {
		t.Fatalf("a restart brought back what was cleared: %q", ev.History)
	}
}

func TestPruneClosesTerminalsWhosePinsAreGone(t *testing.T) {
	started := withFakeShell(t)
	reg := NewRegistry(Config{Dir: t.TempDir()})
	defer reg.Shutdown()
	for _, id := range []string{"kept", "gone"} {
		if _, err := reg.Ensure(id, EnsureOptions{}); err != nil {
			t.Fatal(err)
		}
		<-started
	}
	reg.Prune(map[string]bool{"kept": true}, 0)
	if list := reg.List(); len(list) != 1 || list[0].ID != "kept" {
		t.Fatalf("after prune: %+v", list)
	}
}

func TestTrimToLineNeverStartsMidLine(t *testing.T) {
	b := []byte("one\ntwo\nthree\n")
	if got := string(trimToLine(b, 7)); got != "three\n" {
		t.Fatalf("got %q", got)
	}
	if got := string(trimToLine(b, 100)); got != string(b) {
		t.Fatalf("got %q", got)
	}
}
