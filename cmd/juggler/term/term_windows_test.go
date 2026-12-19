//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package term

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// A shell on a ConPTY started to keep the screen starts once told where its
// cursor is, without clearing the screen.
func TestShellToldItsRowKeepsTheScreen(t *testing.T) {
	cmd := exec.Command(os.Getenv("ComSpec"))
	cmd.Dir = t.TempDir()
	proc, err := startPlatformProcess(cmd, 80, 24, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := proc.Write(cursorAt(5)); err != nil {
		t.Fatal(err)
	}
	defer proc.Close()
	defer proc.Terminate()
	chunks := make(chan string, 64)
	go func() {
		defer close(chunks)
		buf := make([]byte, readChunk)
		for {
			n, err := proc.Read(buf)
			if n > 0 {
				chunks <- string(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	var expire <-chan time.Time
	if deadline, has := t.Deadline(); has {
		timer := time.NewTimer(time.Until(deadline) - time.Second)
		defer timer.Stop()
		expire = timer.C
	}
	var out strings.Builder
	for !strings.Contains(out.String(), ">") {
		select {
		case chunk, ok := <-chunks:
			if !ok {
				t.Fatalf("the shell ended before its prompt; it printed %q", out.String())
			}
			out.WriteString(chunk)
		case <-expire:
			t.Fatalf("never saw the shell's prompt; it printed %q", out.String())
		}
	}
	if got := out.String(); strings.Contains(got, "\x1b[2J") {
		t.Fatalf("the shell's start cleared the screen: %q", got)
	}
}
