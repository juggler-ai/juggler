//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"juggler/internal/jlog"
)

// follower reads one file the way a pin following it does, holding the
// cursor each answer gives it.
type follower struct {
	t             *testing.T
	ops           *FileOperations
	path          string
	cursor        string
	userInitiated bool
}

func newFollower(t *testing.T, content string) *follower {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "app.log")
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return &follower{t: t, ops: NewFileOperations(NewPathScope(dir, nil)), path: path}
}

// read answers the next read, keeping its cursor.
func (f *follower) read() map[string]any {
	f.t.Helper()
	res, err := f.ops.Execute(context.Background(), "followFile", map[string]any{"path": f.path, "cursor": f.cursor, "userInitiated": f.userInitiated})
	if err != nil {
		f.t.Fatalf("followFile: %v", err)
	}
	m := res.(map[string]any)
	if c, ok := m["cursor"].(string); ok {
		f.cursor = c
	} else {
		f.cursor = ""
	}
	return m
}

func (f *follower) write(content string) {
	f.t.Helper()
	if err := os.WriteFile(f.path, []byte(content), 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func (f *follower) append(text string) {
	f.t.Helper()
	file, err := os.OpenFile(f.path, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		f.t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteString(text); err != nil {
		f.t.Fatal(err)
	}
}

func wantMode(t *testing.T, m map[string]any, mode string) {
	t.Helper()
	if m["mode"] != mode {
		t.Fatalf("mode = %v, want %s (answer %v)", m["mode"], mode, m)
	}
}

// TestFollowFile_AppendSendsOnlyWhatIsNew: a follower that has the file is
// sent what was added to it, and nothing at all when nothing was.
func TestFollowFile_AppendSendsOnlyWhatIsNew(t *testing.T) {
	f := newFollower(t, "one\ntwo\n")
	first := f.read()
	wantMode(t, first, "reset")
	if first["content"] != "one\ntwo\n" || first["lineOffset"] != 1 || first["totalLines"] != 3 {
		t.Fatalf("first read = %v", first)
	}

	f.append("three\r\nfour")
	next := f.read()
	wantMode(t, next, "append")
	if next["text"] != "three\nfour" {
		t.Errorf("append sent %q, want only the new text with LF endings", next["text"])
	}

	wantMode(t, f.read(), "same")
}

// TestFollowFile_RewriteIsAReset: a change anywhere but the end — even one
// that leaves the file the same length, or makes it longer — sends the file
// whole, so a follower never shows half of each version.
func TestFollowFile_RewriteIsAReset(t *testing.T) {
	cases := map[string]string{
		"same length, other bytes":  "ONE\ntwo\n",
		"longer, edited at the top": "zero\none\ntwo\nthree\n",
		"truncated":                 "on",
		"rotated to nothing":        "",
	}
	for name, rewrite := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFollower(t, "one\ntwo\n")
			f.read()
			f.write(rewrite)
			got := f.read()
			wantMode(t, got, "reset")
			if got["content"] != rewrite {
				t.Errorf("reset sent %q, want %q", got["content"], rewrite)
			}
		})
	}
}

// TestFollowFile_HoldsBackAnUnfinishedCharacter: an append that ends partway
// through a UTF-8 character, or between a CR and its LF, keeps that part for
// the next one rather than sending something that is not text yet.
func TestFollowFile_HoldsBackAnUnfinishedCharacter(t *testing.T) {
	f := newFollower(t, "a\n")
	f.read()

	euro := "€" // three bytes
	f.append("b" + euro[:2])
	got := f.read()
	wantMode(t, got, "append")
	if got["text"] != "b" {
		t.Fatalf("append sent %q, want the finished part alone", got["text"])
	}
	f.append(euro[2:] + "\r")
	got = f.read()
	wantMode(t, got, "append")
	if got["text"] != euro {
		t.Fatalf("append sent %q, want the character finished and the CR held back", got["text"])
	}
	f.append("\nc")
	got = f.read()
	if got["text"] != "\nc" {
		t.Fatalf("append sent %q, want the CR LF as one LF", got["text"])
	}
}

// TestFollowFile_TailOfAFileTooBigToReadWhole: a log past MaxFileSize is not
// refused; its end is sent, from a whole line, numbered where that line is.
func TestFollowFile_TailOfAFileTooBigToReadWhole(t *testing.T) {
	line := strings.Repeat("x", 99) + "\n" // 100 bytes
	count := MaxFileSize/len(line) + 1000
	var b strings.Builder
	for range count {
		b.WriteString(line)
	}
	f := newFollower(t, b.String())

	got := f.read()
	wantMode(t, got, "reset")
	if got["tail"] != true {
		t.Fatalf("a file over MaxFileSize was not sent as a tail: %v", got["readMode"])
	}
	content := got["content"].(string)
	if len(content) > followTailBytes || !strings.HasPrefix(content, strings.Repeat("x", 99)+"\n") {
		t.Fatalf("tail is %d bytes and starts %q, want at most %d from a whole line", len(content), content[:min(len(content), 20)], followTailBytes)
	}
	shown := got["lineCount"].(int)
	if got["totalLines"] != count+1 || got["lineOffset"] != count+1-shown+1 {
		t.Errorf("lineOffset %v of totalLines %v with %d shown, want the tail numbered from line %d of %d",
			got["lineOffset"], got["totalLines"], shown, count+1-shown+1, count+1)
	}

	f.append("last\n")
	next := f.read()
	wantMode(t, next, "append")
	if next["text"] != "last\n" {
		t.Errorf("append to a big file sent %q", next["text"])
	}
	// The cursor an append to a big file gives is one the next read accepts,
	// or every later append would send the tail again.
	f.append("after\n")
	if again := f.read(); again["mode"] != "append" || again["text"] != "after\n" {
		t.Errorf("the next append to a big file answered %v %q, want append of the new line", again["mode"], again["text"])
	}
	wantMode(t, f.read(), "same")
}

// TestFollowFile_FollowingTheServerLogWritesNothingToIt: a pin following the
// server's own log, outside the project, reads it without writing to it once
// it has it. A read that wrote a line there would be a change to the file the
// pin is watching, which reads it again, for ever.
func TestFollowFile_FollowingTheServerLogWritesNothingToIt(t *testing.T) {
	jlog.Close()
	prevOut, prevFlags := log.Writer(), log.Flags()
	logPath := filepath.Join(t.TempDir(), "server.log")
	jlog.Init(jlog.Options{LogFilePath: logPath, Component: "test"})
	log.SetOutput(io.Discard)
	t.Cleanup(func() {
		jlog.Close()
		jlog.Init(jlog.Options{})
		log.SetOutput(prevOut)
		log.SetFlags(prevFlags)
	})

	f := &follower{t: t, ops: NewFileOperations(NewPathScope(t.TempDir(), nil)), path: logPath, userInitiated: true}
	wantMode(t, f.read(), "reset")
	for range 3 {
		if m := f.read(); m["mode"] != "same" {
			t.Fatalf("a read of the log it follows wrote to it: %v", m)
		}
	}
}

// TestFollowFile_WhatItCannotFollowIsReadWhole: nothing there, a folder and a
// binary are answered as loadFile answers them, with no cursor to follow.
func TestFollowFile_WhatItCannotFollowIsReadWhole(t *testing.T) {
	dir := t.TempDir()
	ops := NewFileOperations(NewPathScope(dir, nil))
	bin := filepath.Join(dir, "blob.bin")
	if err := os.WriteFile(bin, []byte{0, 1, 2, 0, 3}, 0o644); err != nil {
		t.Fatal(err)
	}
	for name, path := range map[string]string{"missing": filepath.Join(dir, "nope.log"), "folder": dir, "binary": bin} {
		res, err := ops.Execute(context.Background(), "followFile", map[string]any{"path": path})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		m := res.(map[string]any)
		if _, has := m["cursor"]; has {
			t.Errorf("%s: answered with a cursor: %v", name, m)
		}
		if m["mode"] != "reset" {
			t.Errorf("%s: mode %v, want reset", name, m["mode"])
		}
	}
}
