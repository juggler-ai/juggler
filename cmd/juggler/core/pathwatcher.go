//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"juggler/internal/jlog"

	"github.com/fsnotify/fsnotify"
)

// PathWatcher watches files chosen one at a time, wherever they are: outside
// the project, in a gitignored folder or a dot-directory — every place the
// project's FileWatcher deliberately does not look. It exists for a surface
// showing one file (a pinned log under build/, a file in /tmp) that would
// otherwise never hear that the file changed.
//
// A file is watched by itself rather than through its folder, because on
// macOS watching a folder opens a descriptor for every file in it, and the
// folder a log lives in (/tmp, ~/Library/Logs) can hold thousands. Its
// folder is watched only while the file is missing — not there yet, or
// between a rotation or atomic save taking the old one away and the new one
// arriving — and only until it is back.
//
// Bursts are coalesced per file: the first change of a quiet file is reported
// at once, and the rest no more often than every coalesce period, so a log
// written a thousand times a second costs a handful of reports.
//
// All of its state belongs to one goroutine (loop), which everything else
// reaches through cmds.
type PathWatcher struct {
	watcher  *fsnotify.Watcher
	coalesce time.Duration

	events chan fsnotify.Event // fsnotify's, as pump queued them
	cmds   chan func()
	lost   chan struct{} // fsnotify reported an error; buffered by one

	stopOnce sync.Once
	stop     chan struct{}

	// Owned by loop.
	entries map[string]*watchedPath // by cleaned absolute path
	dirs    map[string]int          // folders watched on missing files' behalf, and how many
	nextID  int
}

// watchedPath is one file and whoever wants to hear of it.
type watchedPath struct {
	path      string
	listeners map[int]func(event string)
	// direct says the file itself is watched; otherwise its folder is, while
	// it is missing.
	direct bool
	// pending is the latest change not yet reported; scheduled says a report
	// of it is on its way.
	pending   string
	scheduled bool
	lastSent  time.Time
}

// pathWatchCoalesce is how often one file's changes are reported at most.
const pathWatchCoalesce = 100 * time.Millisecond

// errNotAFile is why a folder cannot be watched as a file, and
// errPathWatcherStopped why nothing can be watched once the watcher stops.
var (
	errNotAFile           = errors.New("not a file")
	errPathWatcherStopped = errors.New("the watcher has stopped")
)

// NewPathWatcher starts a watcher with no files in it.
func NewPathWatcher() (*PathWatcher, error) {
	fsw, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}
	w := &PathWatcher{
		watcher:  fsw,
		coalesce: pathWatchCoalesce,
		events:   make(chan fsnotify.Event),
		cmds:     make(chan func()),
		lost:     make(chan struct{}, 1),
		stop:     make(chan struct{}),
		entries:  map[string]*watchedPath{},
		dirs:     map[string]int{},
	}
	go w.pump()
	go w.loop()
	return w, nil
}

// do runs fn on loop and waits for it, reporting false once the watcher has
// stopped.
func (w *PathWatcher) do(fn func()) bool {
	done := make(chan struct{})
	select {
	case w.cmds <- func() { fn(); close(done) }:
	case <-w.stop:
		return false
	}
	select {
	case <-done:
		return true
	case <-w.stop:
		return false
	}
}

// Watch calls listener with each change to the file at path — "write",
// "create", "remove" or "rename" — until the returned function is called.
// The file need not exist yet, but its folder must. The listener is called on
// a goroutine of its own, never from within Watch.
func (w *PathWatcher) Watch(path string, listener func(event string)) (func(), error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("not an absolute path")
	}
	path = filepath.Clean(path)
	var (
		entry *watchedPath
		id    int
		err   error
	)
	if !w.do(func() {
		entry = w.entries[path]
		if entry == nil {
			entry = &watchedPath{path: path, listeners: map[int]func(string){}}
			if err = w.arm(entry); err != nil {
				return
			}
			w.entries[path] = entry
		}
		w.nextID++
		id = w.nextID
		entry.listeners[id] = listener
	}) {
		return nil, errPathWatcherStopped
	}
	if err != nil {
		return nil, err
	}
	var once sync.Once
	return func() { once.Do(func() { w.do(func() { w.unwatch(entry, id) }) }) }, nil
}

// Close stops the watcher and every watch in it. Safe to call twice.
func (w *PathWatcher) Close() {
	w.stopOnce.Do(func() {
		close(w.stop)
		_ = w.watcher.Close()
	})
}

// unwatch drops one listener, and the file's watch with its last. On loop.
func (w *PathWatcher) unwatch(entry *watchedPath, id int) {
	delete(entry.listeners, id)
	if len(entry.listeners) > 0 || w.entries[entry.path] != entry {
		return
	}
	delete(w.entries, entry.path)
	w.disarm(entry)
}

// arm watches a file: itself when it is there, its folder when it is not.
// On loop.
func (w *PathWatcher) arm(entry *watchedPath) error {
	info, err := os.Stat(entry.path)
	if err == nil {
		if info.IsDir() {
			return errNotAFile
		}
		if err := w.watcher.Add(entry.path); err == nil {
			entry.direct = true
			return nil
		}
	}
	if err := w.watchFolder(entry); err != nil {
		return err
	}
	// A file that arrived between the stat and the folder's watch made no
	// event that watch could hear.
	w.rewatchIfBack(entry)
	return nil
}

// rewatchIfBack watches a missing file by itself again if it is back,
// releasing its folder. On loop.
func (w *PathWatcher) rewatchIfBack(entry *watchedPath) {
	if info, err := os.Stat(entry.path); err == nil && !info.IsDir() && w.watcher.Add(entry.path) == nil {
		entry.direct = true
		w.releaseFolder(filepath.Dir(entry.path))
	}
}

// disarm takes away whatever arm watched. On loop.
func (w *PathWatcher) disarm(entry *watchedPath) {
	if entry.direct {
		_ = w.watcher.Remove(entry.path)
		entry.direct = false
		return
	}
	w.releaseFolder(filepath.Dir(entry.path))
}

// watchFolder watches a missing file's folder, shared with any other missing
// file in it. On loop.
func (w *PathWatcher) watchFolder(entry *watchedPath) error {
	dir := filepath.Dir(entry.path)
	if w.dirs[dir] == 0 {
		if err := w.watcher.Add(dir); err != nil {
			return err
		}
	}
	w.dirs[dir]++
	entry.direct = false
	return nil
}

// releaseFolder drops one missing file's hold on its folder. On loop.
func (w *PathWatcher) releaseFolder(dir string) {
	if w.dirs[dir] == 0 {
		return
	}
	w.dirs[dir]--
	if w.dirs[dir] == 0 {
		delete(w.dirs, dir)
		_ = w.watcher.Remove(dir)
	}
}

// pump takes every event fsnotify delivers the moment it is delivered, and
// queues it for loop. Without it, an Add made by loop itself (watching a file
// that came back) could wait on Windows for a reader that is waiting for that
// Add: the same reason FileWatcher.pumpEvents exists. An error means changes
// may have gone unheard, so loop is asked to tell every file it may have
// changed — without waiting for it, for the same reason.
func (w *PathWatcher) pump() {
	var queue []fsnotify.Event
	in, errs := w.watcher.Events, w.watcher.Errors
	for in != nil || errs != nil {
		var out chan fsnotify.Event
		var next fsnotify.Event
		if len(queue) > 0 {
			out, next = w.events, queue[0]
		}
		select {
		case event, ok := <-in:
			if !ok {
				in = nil
			} else {
				queue = append(queue, event)
			}
		case err, ok := <-errs:
			if !ok {
				errs = nil
			} else {
				jlog.Error("[PathWatcher] Error: %v", err)
				select {
				case w.lost <- struct{}{}:
				default:
				}
			}
		case out <- next:
			queue[0] = fsnotify.Event{}
			queue = queue[1:]
		case <-w.stop:
			return
		}
	}
}

// loop owns the watcher's state, until it stops.
func (w *PathWatcher) loop() {
	for {
		select {
		case event := <-w.events:
			w.handle(event)
		case fn := <-w.cmds:
			fn()
		case <-w.lost:
			for _, entry := range w.entries {
				w.report(entry, "write")
			}
		case <-w.stop:
			return
		}
	}
}

// handle takes one event: a change to a watched file is reported, and a file
// that went away or came back is watched the way that suits it now. On loop.
func (w *PathWatcher) handle(event fsnotify.Event) {
	kind := eventKind(event)
	if kind == "" {
		return
	}
	entry := w.entries[filepath.Clean(event.Name)]
	if entry == nil {
		return
	}
	switch {
	case entry.direct && (kind == "remove" || kind == "rename"):
		// The watch went with the file it was on. Watch for the file coming
		// back — or find it already has, as an atomic save's rename leaves it.
		_ = w.watcher.Remove(entry.path)
		entry.direct = false
		if err := w.arm(entry); err != nil {
			jlog.Info("[PathWatcher] Not watching %s: %v", entry.path, err)
		}
	case !entry.direct && (kind == "create" || kind == "write"):
		w.rewatchIfBack(entry)
	}
	w.report(entry, kind)
}

// report hands a change to the file's listeners: at once when the file has
// been quiet for a coalesce period, else as the latest change once it has.
// On loop.
func (w *PathWatcher) report(entry *watchedPath, kind string) {
	entry.pending = kind
	if entry.scheduled {
		return
	}
	entry.scheduled = true
	wait := max(w.coalesce-time.Since(entry.lastSent), 0)
	time.AfterFunc(wait, func() {
		select {
		case w.cmds <- func() { w.flush(entry) }:
		case <-w.stop:
		}
	})
}

// flush calls a file's listeners with its latest change, each on a goroutine
// of its own: a listener may wait on whoever is calling Watch. On loop.
func (w *PathWatcher) flush(entry *watchedPath) {
	entry.scheduled = false
	kind := entry.pending
	entry.pending = ""
	if w.entries[entry.path] != entry || kind == "" {
		return
	}
	entry.lastSent = time.Now()
	for _, listener := range entry.listeners {
		go listener(kind)
	}
}
