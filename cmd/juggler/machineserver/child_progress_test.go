//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// testProgressWindow is the no-progress window these tests give a child: far
// longer than the stand-in's pace (helperPace), far shorter than the spans it
// is made to start or stop for.
const testProgressWindow = time.Second

// spawnPacedChild spawns one stand-in session child through spawnChild, with
// helperEnv added to its environment and childProgressWindow shortened to
// testProgressWindow. A child it returns is stopped when the test ends.
func spawnPacedChild(t *testing.T, helperEnv ...string) (*child, error) {
	t.Helper()
	t.Setenv("JUGGLER_LOG_DIR", t.TempDir())
	window := childProgressWindow
	childProgressWindow = testProgressWindow
	t.Cleanup(func() { childProgressWindow = window })
	orig := newChildCommand
	newChildCommand = func(string, string, []string) *exec.Cmd {
		cmd := exec.Command(os.Args[0], "-test.run=^TestHelperSessionChild$") //nolint:gosec // this test binary
		cmd.Env = append(append(os.Environ(), helperChildEnv+"=1"), helperEnv...)
		return cmd
	}
	t.Cleanup(func() { newChildCommand = orig })
	c, err := spawnChild(context.Background(), "unused", t.TempDir(), nil, nil)
	if c != nil {
		t.Cleanup(c.stop)
	}
	return c, err
}

// TestASlowChildStillProgressingIsNotKilledAtStart: a machine under load can
// take a child far longer than usual to start. One that keeps reporting
// progress is waited for, however long it takes in all; only a stretch with
// no progress at all ends it.
func TestASlowChildStillProgressingIsNotKilledAtStart(t *testing.T) {
	span := 3 * testProgressWindow
	began := time.Now()
	c, err := spawnPacedChild(t, helperStartForEnv+"="+span.String())
	if err != nil {
		t.Fatalf("a child still progressing after %s was abandoned: %v", time.Since(began).Round(time.Millisecond), err)
	}
	if took := time.Since(began); took < span {
		t.Fatalf("the child started in %s, inside its %s span: the test proved nothing", took, span)
	}
	if c.addr == "" {
		t.Fatal("the child started without an address")
	}
}

// TestAChildThatStopsProgressingAtStartIsKilled: a child that reports some
// progress and then none, and never its address, is wedged; it is killed once
// its no-progress window passes, and the spawn fails saying so.
func TestAChildThatStopsProgressingAtStartIsKilled(t *testing.T) {
	_, err := spawnPacedChild(t, helperStallEnv+"=1")
	if err == nil {
		t.Fatal("a child that stopped progressing before reporting its address was taken as started")
	}
	if !strings.Contains(err.Error(), "no progress") {
		t.Fatalf("spawn failed with %q; want it to say the child made no progress", err)
	}
}

// TestAChildFlushingAtStopIsNotKilled: a child asked to stop may need far
// longer than usual to write its state on a loaded machine. One that keeps
// reporting progress is waited for until it exits by itself, cleanly, with
// its state written, rather than having its tree killed under it — however
// long its last step before exiting takes, as a -race build's exit takes the
// whole of testProgressWindow.
func TestAChildFlushingAtStopIsNotKilled(t *testing.T) {
	flushed := filepath.Join(t.TempDir(), "flushed")
	span := 3 * testProgressWindow
	c, err := spawnPacedChild(t, helperStopForEnv+"="+span.String(), helperFlushedEnv+"="+flushed,
		helperLastStepEnv+"="+(2*testProgressWindow).String())
	if err != nil {
		t.Fatalf("spawn stand-in child: %v", err)
	}
	began := time.Now()
	c.stop()
	if !c.exitedCleanly() {
		t.Fatalf("a child still flushing at stop was ended after %s: %s", time.Since(began).Round(time.Millisecond), c.exitReason())
	}
	if _, err := os.Stat(flushed); err != nil {
		t.Fatalf("the child exited without finishing its flush: %v", err)
	}
	if took := time.Since(began); took < span {
		t.Fatalf("the child stopped in %s, inside its %s span: the test proved nothing", took, span)
	}
}

// TestAWedgedChildIsKilledAtStop: a child that neither acts on a request to
// stop nor reports any progress is wedged; once its no-progress window has
// passed its tree is killed, and stop returns. The stand-in never exits by
// itself, so its having ended is the kill — its status cannot say so, as a
// tree killed on Windows ends with status 0.
func TestAWedgedChildIsKilledAtStop(t *testing.T) {
	c, err := spawnPacedChild(t, helperStopWedgedEnv+"=1")
	if err != nil {
		t.Fatalf("spawn stand-in child: %v", err)
	}
	c.stop()
	select {
	case <-c.exited:
	default:
		t.Fatal("stop returned with the wedged child still running")
	}
}
