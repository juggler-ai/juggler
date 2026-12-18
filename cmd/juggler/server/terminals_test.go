//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"encoding/json"
	"runtime"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/term"
)

// termClient is a viewer that keeps every frame it is sent.
type termClient struct {
	id     string
	frames chan any
}

func (c *termClient) Send(msg any) bool      { c.frames <- msg; return true }
func (c *termClient) SendRaw([]byte) bool    { return true }
func (c *termClient) Close()                 {}
func (c *termClient) ClientID() string       { return c.id }
func (c *termClient) ClientRole() ClientRole { return ClientRoleViewer }
func (c *termClient) ClientInfo() ClientInfo { return ClientInfo{Origin: "local"} }
func (c *termClient) ViewerID() string       { return c.id }
func frameJSON(t *testing.T, v any) []byte   { t.Helper(); b, _ := json.Marshal(v); return b }
func (c *termClient) awaitOutput(t *testing.T, want string) {
	t.Helper()
	var seen strings.Builder
	deadline := time.After(time.Until(testDeadline(t)))
	for {
		select {
		case f := <-c.frames:
			if out, ok := f.(termOutputFrame); ok {
				seen.WriteString(out.Data)
				if strings.Contains(seen.String(), want) {
					return
				}
			}
		case <-deadline:
			t.Fatalf("never saw %q; saw %q", want, seen.String())
		}
	}
}

// testDeadline is a moment before the test's own deadline, or a minute away.
func testDeadline(t *testing.T) time.Time {
	if d, ok := t.Deadline(); ok {
		return d.Add(-time.Second)
	}
	return time.Now().Add(time.Minute)
}

// The terminal tool starts a terminal, the socket's frames type into it and
// carry its output back to the viewer attached, and killing it ends it.
func TestTerminalToolAndFrames(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("runs /bin/sh")
	}
	s := &Server{}
	defer s.stopTerminals()
	tool := terminalTool{s: s, scope: ops.NewPathScope(t.TempDir(), nil)}

	if _, err := tool.Execute(context.Background(), "ensure", map[string]any{"termId": "tt1", "profile": "/bin/sh", "cols": 90, "rows": 20}); err != nil {
		t.Fatal(err)
	}
	viewer := &termClient{id: "v1", frames: make(chan any, 4096)}
	s.handleTerminalFrame(viewer, frameTermAttach, frameJSON(t, TermRequest{Type: frameTermAttach, TermID: "tt1"}))
	first, ok := (<-viewer.frames).(termOutputFrame)
	if !ok || !first.Reset || first.Cols != 90 || first.Rows != 20 {
		t.Fatalf("attach answered %+v", first)
	}
	s.handleTerminalFrame(viewer, frameTermInput, frameJSON(t, TermInputRequest{Type: frameTermInput, TermID: "tt1", Data: "echo term-$((6*7))\r"}))
	viewer.awaitOutput(t, "term-42")

	listed, err := tool.Execute(context.Background(), "list", nil)
	if err != nil || !strings.Contains(string(frameJSON(t, listed)), `"termId":"tt1"`) {
		t.Fatalf("list = %s, %v", frameJSON(t, listed), err)
	}

	// A terminal nobody started is reported missing, for its pin to start.
	other := &termClient{id: "v2", frames: make(chan any, 8)}
	s.handleTerminalFrame(other, frameTermAttach, frameJSON(t, TermRequest{Type: frameTermAttach, TermID: "nope"}))
	if exit, ok := (<-other.frames).(termExitFrame); !ok || !exit.Missing {
		t.Fatalf("attach to nothing answered %+v", exit)
	}

	if _, err := tool.Execute(context.Background(), "kill", map[string]any{"termId": "tt1"}); err != nil {
		t.Fatal(err)
	}
	listed, _ = tool.Execute(context.Background(), "list", nil)
	if strings.Contains(string(frameJSON(t, listed)), "tt1") {
		t.Fatalf("killed terminal still listed: %s", frameJSON(t, listed))
	}
}

// A command running in a terminal is listed as a task of the pin that shows the
// terminal, held: so the quit poll counts and names it, and removing that pin
// (whose question the viewer builds from the inventory) asks about it. It
// leaves the list, and the poll, when its done is called.
func TestBusyTerminalIsAHeldTaskOfItsPin(t *testing.T) {
	project := t.TempDir()
	mgr, err := core.NewSessionManagerForPath(project)
	if err != nil {
		t.Fatalf("NewSessionManagerForPath: %v", err)
	}
	if _, err := mgr.ApplyPinboardOps(core.MainBoardID, []core.PinboardOp{
		{Op: "add", ID: "pin_t", Type: terminalPinType, Config: json.RawMessage(`{"termId":"termbusy"}`)},
	}); err != nil {
		t.Fatal(err)
	}
	s := &Server{}
	s.projectState.Store(&projectState{projectPath: project, sessionManager: mgr})

	stopped := false
	done := s.listBusyTerminal(term.Busy{TermID: "termbusy", Command: "npm run dev", Stop: func() { stopped = true }})
	var listed *ops.ProcessInfo
	for _, p := range ops.ListProcesses(project) {
		if p.ID == "termbusy" {
			listed = &p
		}
	}
	if listed == nil || listed.Kind != ops.ProcessTerminal || listed.PinID != "pin_t" || !listed.HoldsSession() {
		t.Fatalf("busy terminal listed as %+v", listed)
	}
	if held := s.heldBackgroundTasks(); len(held) != 1 || held[0].Name(maxTaskNameBytes) != "npm run dev" {
		t.Fatalf("the quit poll holds %+v", held)
	}
	if !ops.StopProcess(project, "termbusy") || !stopped {
		t.Fatal("the inventory's stop did not reach the terminal")
	}
	done()
	if held := s.heldBackgroundTasks(); len(held) != 0 {
		t.Fatalf("after done the quit poll still holds %+v", held)
	}
}

// stalledClient is a viewer whose connection has stopped taking frames: every
// Send waits until the test ends, as WSClient.Send does while its queue is full.
type stalledClient struct {
	termClient
	release chan struct{}
}

func (c *stalledClient) Send(any) bool { <-c.release; return false }

// A viewer whose link has stalled holds up nobody else: another viewer of the
// same terminal attaches, types into it and sees what it prints.
func TestAStalledViewerHoldsUpNoOther(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("runs /bin/sh")
	}
	s := &Server{}
	t.Cleanup(s.stopTerminals)
	tool := terminalTool{s: s, scope: ops.NewPathScope(t.TempDir(), nil)}
	if _, err := tool.Execute(context.Background(), "ensure", map[string]any{"termId": "tt2", "profile": "/bin/sh"}); err != nil {
		t.Fatal(err)
	}
	// Released before the terminals are stopped (cleanups run last first).
	stalled := &stalledClient{termClient: termClient{id: "stalled"}, release: make(chan struct{})}
	t.Cleanup(func() { close(stalled.release) })

	// Each frame is handled as the socket's loop would, and must come back.
	handled := func(client RealtimeClient, typ frameType, v any) {
		t.Helper()
		done := make(chan struct{})
		go func() {
			s.handleTerminalFrame(client, typ, frameJSON(t, v))
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(time.Until(testDeadline(t))):
			t.Fatalf("a %s from %s never came back while another viewer's link was stalled", typ, client.ClientID())
		}
	}
	handled(stalled, frameTermAttach, TermRequest{Type: frameTermAttach, TermID: "tt2"})
	viewer := &termClient{id: "v1", frames: make(chan any, 4096)}
	handled(viewer, frameTermAttach, TermRequest{Type: frameTermAttach, TermID: "tt2"})
	handled(viewer, frameTermInput, TermInputRequest{Type: frameTermInput, TermID: "tt2", Data: "echo stall-$((6*7))\r"})
	viewer.awaitOutput(t, "stall-42")
}

// Closing a terminal is told to its viewers as a missing terminal, which its
// pin starts again.
func TestTermFrameForGone(t *testing.T) {
	if f, ok := termFrameFor("t1", term.Event{Gone: true}).(termExitFrame); !ok || !f.Missing {
		t.Fatalf("a closed terminal framed as %#v", termFrameFor("t1", term.Event{Gone: true}))
	}
}

// A move of the shell on its own is a status frame; a replay carries where the
// shell is on its output frame.
func TestTermFrameForCwd(t *testing.T) {
	if f, ok := termFrameFor("t1", term.Event{Cwd: "/srv"}).(termStatusFrame); !ok || f.Type != frameTermStatus || f.Cwd != "/srv" {
		t.Fatalf("a move framed as %#v", termFrameFor("t1", term.Event{Cwd: "/srv"}))
	}
	if f, ok := termFrameFor("t1", term.Event{Reset: true, Data: "x", Cwd: "/srv"}).(termOutputFrame); !ok || f.Cwd != "/srv" {
		t.Fatalf("a replay framed as %#v", f)
	}
	if f, ok := termFrameFor("t1", term.Event{Data: "x", Cwd: "/srv"}).(termOutputFrame); !ok || f.Cwd != "" {
		t.Fatalf("output framed as %#v", f)
	}
}

// A change of size is a frame of its own, which every viewer draws at.
func TestTermFrameForResize(t *testing.T) {
	f, ok := termFrameFor("t1", term.Event{Resize: true, Cols: 40, Rows: 20}).(termSizeFrame)
	if !ok || f.Type != frameTermSize || f.TermID != "t1" || f.Cols != 40 || f.Rows != 20 {
		t.Fatalf("a resize framed as %#v", termFrameFor("t1", term.Event{Resize: true, Cols: 40, Rows: 20}))
	}
}

// A pin names its terminal by its config's termId, and only a terminal pin does.
func TestTerminalOfPin(t *testing.T) {
	cases := []struct {
		pin  core.Pin
		want string
	}{
		{core.Pin{Type: "terminal", Config: json.RawMessage(`{"termId":"term1"}`)}, "term1"},
		{core.Pin{Type: "file", Config: json.RawMessage(`{"termId":"term1"}`)}, ""},
		{core.Pin{Type: "terminal", Config: json.RawMessage(`{"termId":"../etc"}`)}, ""},
		{core.Pin{Type: "terminal"}, ""},
	}
	for _, c := range cases {
		if got := terminalOfPin(c.pin); got != c.want {
			t.Errorf("terminalOfPin(%s %s) = %q, want %q", c.pin.Type, c.pin.Config, got, c.want)
		}
	}
}
