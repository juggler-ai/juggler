//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// pathWatchWait bounds how long a test waits for the kernel to report a change
// it has certainly made: a ceiling for a wedged watcher, not a timing claim.
const pathWatchWait = 10 * time.Second

// watchedFile is one file a test watches, and the changes it has heard.
type watchedFile struct {
	w     *PathWatcher
	path  string
	heard chan string
}

// watchFile starts a PathWatcher on path, stopped when the test ends.
func watchFile(t *testing.T, path string) *watchedFile {
	t.Helper()
	w, err := NewPathWatcher()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(w.Close)
	heard := make(chan string, 256)
	if _, err := w.Watch(path, func(event string) { heard <- event }); err != nil {
		t.Fatal(err)
	}
	return &watchedFile{w: w, path: filepath.Clean(path), heard: heard}
}

// expectChange waits for the next change reported, failing if none comes.
func (f *watchedFile) expectChange(t *testing.T, what string) string {
	t.Helper()
	select {
	case event := <-f.heard:
		return event
	case <-time.After(pathWatchWait):
		t.Fatalf("no change reported after %s", what)
		return ""
	}
}

// drain forgets every change heard so far.
func (f *watchedFile) drain() {
	for {
		select {
		case <-f.heard:
		default:
			return
		}
	}
}

// pathWatchState is what a test can ask of a PathWatcher's state.
type pathWatchState struct {
	watched bool // the path has a watch
	direct  bool // the file itself is watched
	files   int  // files watched
	folders int  // folders watched for missing files
}

// stateOf reports the watcher's state as it concerns path, read on its loop.
func stateOf(w *PathWatcher, path string) pathWatchState {
	var s pathWatchState
	w.do(func() {
		entry := w.entries[filepath.Clean(path)]
		s = pathWatchState{watched: entry != nil, direct: entry != nil && entry.direct, files: len(w.entries), folders: len(w.dirs)}
	})
	return s
}

// awaitDirect waits until the file itself is watched again, as it must be
// once it is back, so that the next change proves that watch rather than a
// report still in flight from before.
func (f *watchedFile) awaitDirect(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(pathWatchWait)
	for {
		s := stateOf(f.w, f.path)
		if s.direct && s.folders == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the file was not watched directly again (direct=%v, folders watched=%d)", s.direct, s.folders)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func appendTo(t *testing.T, path, text string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(text); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

// TestPathWatcher_HearsAppendOutsideAnyProject: a file no project watcher
// covers — a log in a gitignored folder or in /tmp is just a file in some
// folder — is reported when it grows.
func TestPathWatcher_HearsAppendOutsideAnyProject(t *testing.T) {
	path := filepath.Join(t.TempDir(), "build", "server.log")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	appendTo(t, path, "one\n")
	f := watchFile(t, path)
	appendTo(t, path, "two\n")
	if got := f.expectChange(t, "an append"); got != "write" {
		t.Errorf("an append was reported as %q, want write", got)
	}
}

// TestPathWatcher_SurvivesAtomicSave: an editor's save writes a new file and
// renames it over the old one, taking the old file's watch with it; the file
// is watched again, so the change after it is heard too.
func TestPathWatcher_SurvivesAtomicSave(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "notes.txt")
	appendTo(t, path, "v1\n")
	f := watchFile(t, path)

	tmp := filepath.Join(dir, ".notes.txt.tmp")
	if err := os.WriteFile(tmp, []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, path); err != nil {
		t.Fatal(err)
	}
	f.expectChange(t, "an atomic save")
	f.awaitDirect(t)
	f.drain()

	appendTo(t, path, "v3\n")
	f.expectChange(t, "an append after the save")
}

// TestPathWatcher_FollowsRotation: a rotated log is renamed away and a new one
// started under the same name; the new one is what is watched afterwards.
func TestPathWatcher_FollowsRotation(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "app.log")
	appendTo(t, path, "old\n")
	f := watchFile(t, path)

	if err := os.Rename(path, filepath.Join(dir, "app.log.1")); err != nil {
		t.Fatal(err)
	}
	f.expectChange(t, "the log being rotated away")
	appendTo(t, path, "new\n")
	f.awaitDirect(t)
	f.drain()

	appendTo(t, path, "more\n")
	f.expectChange(t, "an append to the new log")
}

// TestPathWatcher_HearsFileArrive: a file that is not there yet is watched
// for through its folder, reported when it appears, and watched by itself
// from then on.
func TestPathWatcher_HearsFileArrive(t *testing.T) {
	path := filepath.Join(t.TempDir(), "later.log")
	f := watchFile(t, path)

	appendTo(t, path, "here\n")
	f.expectChange(t, "the file being created")
	f.awaitDirect(t)
	f.drain()

	appendTo(t, path, "again\n")
	f.expectChange(t, "an append after it arrived")
}

// TestPathWatcher_UnwatchReleasesEverything: the last listener going takes
// the file's watch — and a missing file's hold on its folder — with it, and
// a listener going while another stays takes nothing.
func TestPathWatcher_UnwatchReleasesEverything(t *testing.T) {
	dir := t.TempDir()
	present := filepath.Join(dir, "present.log")
	appendTo(t, present, "x\n")
	missing := filepath.Join(dir, "missing.log")

	w, err := NewPathWatcher()
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	stopA, err := w.Watch(present, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	stopB, err := w.Watch(present, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	stopC, err := w.Watch(missing, func(string) {})
	if err != nil {
		t.Fatal(err)
	}

	stopA()
	stopA()
	if !stateOf(w, present).watched {
		t.Fatal("a file still listened to lost its watch")
	}

	stopB()
	stopC()
	if s := stateOf(w, present); s.files != 0 || s.folders != 0 {
		t.Errorf("watches left after the last listener went: %d files, %d folders", s.files, s.folders)
	}
	if list := w.watcher.WatchList(); len(list) != 0 {
		t.Errorf("fsnotify still watches %v", list)
	}
}

// TestPathWatcher_RefusesWhatItCannotWatch: a relative path, a folder, and a
// file whose folder does not exist are refused rather than watched for ever
// in silence.
func TestPathWatcher_RefusesWhatItCannotWatch(t *testing.T) {
	w, err := NewPathWatcher()
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	dir := t.TempDir()
	for _, path := range []string{"relative.log", dir, filepath.Join(dir, "nowhere", "x.log")} {
		if _, err := w.Watch(path, func(string) {}); err == nil {
			t.Errorf("watching %q was not refused", path)
		}
	}
}
