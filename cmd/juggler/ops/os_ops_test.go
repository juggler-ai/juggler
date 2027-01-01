//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestOSResolvePath covers the resolve+exist gate the open/reveal commands run
// before launching anything.
func TestOSResolvePath(t *testing.T) {
	dir := t.TempDir()
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatalf("EvalSymlinks(%q): %v", dir, err)
	}
	fileName := "note.txt"
	abs := filepath.Join(realDir, fileName)
	if err := os.WriteFile(abs, []byte("hi"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	o := NewOSOperations(NewPathScope(realDir, nil))

	t.Run("relative path resolves against workingDir", func(t *testing.T) {
		got, err := o.resolvePath(map[string]any{"path": fileName})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got != abs {
			t.Fatalf("got %q, want %q", got, abs)
		}
	})

	t.Run("absolute path passes through", func(t *testing.T) {
		got, err := o.resolvePath(map[string]any{"path": abs})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got != abs {
			t.Fatalf("got %q, want %q", got, abs)
		}
	})

	t.Run("missing path param errors", func(t *testing.T) {
		if _, err := o.resolvePath(map[string]any{}); err == nil {
			t.Fatal("expected error for missing path")
		}
	})

	t.Run("nonexistent path errors", func(t *testing.T) {
		if _, err := o.resolvePath(map[string]any{"path": "does-not-exist.txt"}); err == nil {
			t.Fatal("expected error for nonexistent path")
		}
	})

	t.Run("unknown operation errors", func(t *testing.T) {
		if _, err := o.Execute(context.Background(), "frobnicate", map[string]any{"path": abs}); err == nil {
			t.Fatal("expected error for unknown operation")
		}
	})
}

// The whole point of waiting for the launcher: a refusal has to come back as an
// error. Without this the op answers success however the launch went, the
// client has nothing to report, and a user whose file type has no handler sees
// a button that does nothing at all.
func TestSettleLaunchReportsARefusal(t *testing.T) {
	l := launcher{cmd: posixShellCommand(t, "echo 'no application knows how' >&2; exit 3"), exit: exitsOnHandoff}
	_, err := settleLaunch(context.Background(), l, time.Hour)
	if err == nil {
		t.Fatal("a launcher that exited non-zero must be reported, not swallowed")
	}
	// The launcher's own words are the only account of why it refused, so they
	// have to survive into the message the user is shown.
	if !strings.Contains(err.Error(), "no application knows how") {
		t.Fatalf("the launcher's stderr must survive: %v", err)
	}
}

// A launcher that returns once it has handed the path off is believed whenever
// it answers: a refusal that takes longer than usual — a slow machine, a cold
// LaunchServices — is still a refusal, not a success. No clock applies to it,
// so the linger wait given here is one it must ignore.
func TestSettleLaunchReportsALateRefusal(t *testing.T) {
	l := launcher{cmd: posixShellCommand(t, "sleep 0.2; echo 'refused, slowly' >&2; exit 3"), exit: exitsOnHandoff}
	if _, err := settleLaunch(context.Background(), l, time.Nanosecond); err == nil {
		t.Fatal("a launcher that refused after a slow start must be reported, not taken as opened")
	}
}

// A launcher that did its job says nothing, and the op can say it opened.
func TestSettleLaunchIsQuietOnSuccess(t *testing.T) {
	l := launcher{cmd: posixShellCommand(t, "exit 0"), exit: exitsOnHandoff}
	outcome, err := settleLaunch(context.Background(), l, time.Hour)
	if err != nil {
		t.Fatalf("a launcher that succeeded must report nothing: %v", err)
	}
	if outcome != launchOpened {
		t.Fatalf("a launcher that exited 0 confirmed the open, got %q", outcome)
	}
}

// A binary that is not installed is the Linux failure this whole path exists
// for: no xdg-utils, no window, and — before this — no error either.
func TestSettleLaunchReportsAMissingLauncher(t *testing.T) {
	l := launcher{cmd: exec.Command("juggler-no-such-launcher"), exit: mayBecomeApp}
	if _, err := settleLaunch(context.Background(), l, time.Hour); err == nil {
		t.Fatal("a launcher that is not installed must be reported")
	}
}

// A launcher that may become the application is still believed when it refuses
// inside its linger wait.
func TestSettleLaunchHearsARefusalFromOneThatMayLinger(t *testing.T) {
	l := launcher{cmd: posixShellCommand(t, "exit 3"), exit: mayBecomeApp}
	if _, err := settleLaunch(context.Background(), l, time.Hour); err == nil {
		t.Fatal("xdg-open refusing inside its wait must be reported")
	}
}

// One still running when its wait is up may be the application, whose lifetime
// is nothing to do with this request, so the op does not sit on the request
// until a window is closed — nor claim an open it never heard of: the outcome
// is unknown, not opened.
func TestSettleLaunchDoesNotWaitForTheApplication(t *testing.T) {
	cmd := posixShellCommand(t, "sleep 30")
	outcome, err := settleLaunch(context.Background(), launcher{cmd: cmd, exit: mayBecomeApp}, time.Nanosecond)
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	if err != nil {
		t.Fatalf("a launcher still running has not failed: %v", err)
	}
	if outcome != launchHandedOff {
		t.Fatalf("a launcher still running has confirmed nothing, got %q", outcome)
	}
}

// A request nobody is waiting on any more stops waiting on its launcher too,
// whatever kind it is.
func TestSettleLaunchStopsWaitingWithTheRequest(t *testing.T) {
	cmd := posixShellCommand(t, "sleep 30")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	outcome, err := settleLaunch(ctx, launcher{cmd: cmd, exit: exitsOnHandoff}, time.Hour)
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	if err != nil || outcome != launchHandedOff {
		t.Fatalf("a launch the request gave up on is handed off, got %q, %v", outcome, err)
	}
}

// A launcher whose exit says nothing (Windows' opener, explorer) is believed
// neither way: a non-zero status is no refusal, and no status a confirmation.
func TestSettleLaunchIgnoresAnExitThatSaysNothing(t *testing.T) {
	l := launcher{cmd: posixShellCommand(t, "exit 1"), exit: exitSaysNothing}
	outcome, err := settleLaunch(context.Background(), l, time.Hour)
	if err != nil {
		t.Fatalf("explorer's non-zero exit after a reveal is not a refusal: %v", err)
	}
	if outcome != launchHandedOff {
		t.Fatalf("a launcher whose exit says nothing has confirmed nothing, got %q", outcome)
	}
}

// The op turns a refusal into an error, which is what lets the client say
// something, and tells a confirmed open from a hand-off it heard no more of.
func TestOpenReportsALaunchFailure(t *testing.T) {
	dir := t.TempDir()
	abs := filepath.Join(dir, "note.txt")
	if err := os.WriteFile(abs, []byte("hi"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	refused := errors.New("open: no application to open the file")
	o := NewOSOperations(NewPathScope(dir, nil))
	o.run = func(context.Context, launcher, time.Duration) (launchOutcome, error) { return "", refused }

	if _, err := o.Execute(context.Background(), "open", map[string]any{"path": abs}); err == nil {
		t.Fatal("a refused launch must surface as an error from the op")
	}

	o.run = func(context.Context, launcher, time.Duration) (launchOutcome, error) { return launchOpened, nil }
	got, err := o.Execute(context.Background(), "reveal", map[string]any{"path": abs})
	if err != nil {
		t.Fatalf("a launch that worked must not error: %v", err)
	}
	result, ok := got.(map[string]any)
	if !ok || result["reveal"] != true {
		t.Fatalf("reveal must report itself as one: %#v", got)
	}
	if result["opened"] != true || result["outcome"] != "opened" {
		t.Fatalf("a confirmed open must say so: %#v", result)
	}

	o.run = func(context.Context, launcher, time.Duration) (launchOutcome, error) { return launchHandedOff, nil }
	got, _ = o.Execute(context.Background(), "open", map[string]any{"path": abs})
	if handed, _ := got.(map[string]any); handed["opened"] != false || handed["outcome"] != "handed-off" {
		t.Fatalf("a hand-off must not claim an open: %#v", got)
	}
}

// A platform may have more than one way to reveal a file, and the first is not
// always available. The op works down them, so a Linux desktop with no file
// manager listening on the freedesktop interface still gets its folder opened.
func TestRevealFallsBackToTheNextWay(t *testing.T) {
	dir := t.TempDir()
	abs := filepath.Join(dir, "note.txt")
	if err := os.WriteFile(abs, []byte("hi"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if len(newRevealCmds(abs)) < 2 {
		t.Skip("this platform has one file manager and one way to ask it")
	}

	attempts := 0
	o := NewOSOperations(NewPathScope(dir, nil))
	o.run = func(context.Context, launcher, time.Duration) (launchOutcome, error) {
		attempts++
		if attempts == 1 {
			return "", errors.New("no file manager is listening")
		}
		return launchOpened, nil
	}

	if _, err := o.Execute(context.Background(), "reveal", map[string]any{"path": abs}); err != nil {
		t.Fatalf("a way that failed must be followed by the next: %v", err)
	}
	if attempts != 2 {
		t.Fatalf("tried %d ways, expected to stop at the one that worked", attempts)
	}
}

// When nothing works the user hears about it, in the words of the plainest way
// that was tried — the fallback's, not the exotic first attempt's.
func TestRevealReportsWhenNothingWorks(t *testing.T) {
	dir := t.TempDir()
	abs := filepath.Join(dir, "note.txt")
	if err := os.WriteFile(abs, []byte("hi"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	o := NewOSOperations(NewPathScope(dir, nil))
	attempts := 0
	o.run = func(context.Context, launcher, time.Duration) (launchOutcome, error) {
		attempts++
		return "", fmt.Errorf("way %d said no", attempts)
	}

	_, err := o.Execute(context.Background(), "reveal", map[string]any{"path": abs})
	if err == nil {
		t.Fatal("a reveal nothing could do must be reported")
	}
	if attempts != len(newRevealCmds(abs)) {
		t.Fatalf("every way must be tried before giving up, got %d", attempts)
	}
	if want := fmt.Sprintf("way %d said no", attempts); err.Error() != want {
		t.Fatalf("got %q, want the last way's complaint %q", err.Error(), want)
	}
}
