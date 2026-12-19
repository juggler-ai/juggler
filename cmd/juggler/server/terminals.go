//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"path/filepath"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/term"
	"juggler/internal/jlog"
	"juggler/internal/projectpaths"
)

// The Terminal pin's server side: the terminals themselves (package term), the
// terminal tool a pin calls to start, list and close them, and the socket
// frames that carry a terminal's keys in and its output out.
//
// A terminal belongs to the server, not to a window. Its pin names it by an id
// kept in the pin's config; any viewer showing the pin attaches to it, and the
// terminal outlives every viewer. It ends when its pin is removed from every
// board — a sweep after each board change closes it, so a removal in any
// window or by any route is seen — or when the server stops, which keeps a
// snapshot for the pin to restore from.

// terminalToolID is the tool a Terminal pin calls. It is ClientOnly: a
// terminal is the user's, and nothing the agent decides may start one or type
// into one except through the pin the user sees it in.
const terminalToolID = "terminal"

// terminalPinType is the pin type whose config names a terminal.
const terminalPinType = "terminal"

// terminalPruneEvery is how often terminals whose pins are gone are closed —
// besides a few seconds after every board change — and terminalPruneGrace how
// old one must be to be closed: a pin is on its board before it asks for its
// terminal, but a board edit and the sweep it sets off can cross.
const (
	terminalPruneEvery = time.Minute
	terminalPruneGrace = 10 * time.Second
)

// terminals is the server's terminals, made on first use.
func (s *Server) terminals() *term.Registry {
	s.termsOnce.Do(func() {
		dir := ""
		if p := s.ProjectPath(); p != "" {
			dir = filepath.Join(projectpaths.For(p).State, "terminals")
		}
		s.terms.Store(term.NewRegistry(term.Config{
			Dir: dir,
			Env: func(cmd *exec.Cmd, extra map[string]string) []string {
				return ops.ProjectEnv(cmd, s.ProjectPath(), extra)
			},
			Keep:       s.pinnedTerminals,
			PruneEvery: terminalPruneEvery,
			PruneGrace: terminalPruneGrace,
			OnBusy:     s.listBusyTerminal,
		}))
	})
	return s.terms.Load()
}

// listBusyTerminal lists a command running in a terminal in the process
// inventory, as long as it runs: in the Tasks pin, stoppable there; asked
// about by a quit, which would stop it; and asked about by removing its pin,
// which would too. It is held, as a command typed at a prompt is something a
// person started and expects to finish.
func (s *Server) listBusyTerminal(b term.Busy) (done func()) {
	return ops.TrackPinProcess(ops.PinProcess{
		ID: b.TermID, Kind: ops.ProcessTerminal, Command: b.Command,
		ProjectRoot: s.ProjectPath(), Cwd: b.Cwd, PinID: s.terminalPins()[b.TermID],
		Lifetime: ops.LifetimeHeld, Stop: b.Stop,
	})
}

// pinnedTerminals is the id of every terminal a pin on any board names, or nil
// when there is no session to ask — which keeps everything.
func (s *Server) pinnedTerminals() map[string]bool {
	pins := s.terminalPins()
	if pins == nil {
		return nil
	}
	keep := make(map[string]bool, len(pins))
	for id := range pins {
		keep[id] = true
	}
	return keep
}

// terminalPins is the pin naming each terminal a pin on any board names, by
// terminal id, or nil when there is no session to ask.
func (s *Server) terminalPins() map[string]string {
	mgr := s.SessionManager()
	if mgr == nil {
		return nil
	}
	sess := mgr.GetSession()
	if sess == nil {
		return nil
	}
	pins := map[string]string{}
	for _, board := range sess.Boards {
		for _, pin := range board.Pins {
			if id := terminalOfPin(pin); id != "" {
				pins[id] = pin.ID
			}
		}
	}
	return pins
}

// terminalOfPin is the terminal a pin names, or "".
func terminalOfPin(pin core.Pin) string {
	if pin.Type != terminalPinType || len(pin.Config) == 0 {
		return ""
	}
	var cfg struct {
		TermID string `json:"termId"`
	}
	if json.Unmarshal(pin.Config, &cfg) != nil || !term.ValidID(cfg.TermID) {
		return ""
	}
	return cfg.TermID
}

// stopTerminals saves and ends every terminal, for shutdown.
func (s *Server) stopTerminals() {
	if reg := s.terms.Load(); reg != nil {
		reg.Shutdown()
	}
}

// registerTerminalTool adds the terminal tool to the server's ops table.
func (s *Server) registerTerminalTool(table *ops.Table) {
	table.Register(terminalToolID, ops.Registration{
		Factory:    func(scope ops.PathScope) ops.Operations { return terminalTool{s: s, scope: scope} },
		ClientOnly: true,
	})
}

// terminalTool is the terminal tool in one tree: the tree is where a terminal
// starts when its pin names nowhere that exists.
type terminalTool struct {
	s     *Server
	scope ops.PathScope
}

// terminalEnsureParams are what a pin asks a terminal to be started with.
type terminalEnsureParams struct {
	TermID  string       `json:"termId"`
	Profile string       `json:"profile"`
	Cwd     string       `json:"cwd"`
	Cols    int          `json:"cols"`
	Rows    int          `json:"rows"`
	Restart bool         `json:"restart"`
	TypeIn  *term.TypeIn `json:"typeIn"`
}

// Execute runs one of the terminal tool's operations.
func (t terminalTool) Execute(_ context.Context, operation string, params map[string]any) (any, error) {
	reg := t.s.terminals()
	switch operation {
	case "profiles":
		return map[string]any{"profiles": term.Profiles()}, nil
	case "ensure":
		p, err := paramsAs[terminalEnsureParams](params)
		if err != nil {
			return nil, err
		}
		dir := t.scope.Root()
		if p.Cwd != "" && filepath.IsAbs(p.Cwd) {
			dir = p.Cwd
		}
		info, err := reg.Ensure(p.TermID, term.EnsureOptions{
			Profile: p.Profile, Dir: dir, Cols: p.Cols, Rows: p.Rows, Restart: p.Restart, TypeIn: p.TypeIn,
		})
		if err != nil {
			return nil, msg.NewError("Couldn't start the terminal: {detail}", "detail", err.Error())
		}
		return info, nil
	case "kill":
		p, err := paramsAs[struct {
			TermID string `json:"termId"`
		}](params)
		if err != nil {
			return nil, err
		}
		reg.Kill(p.TermID)
		return map[string]any{"killed": true}, nil
	case "clear":
		p, err := paramsAs[struct {
			TermID string `json:"termId"`
		}](params)
		if err != nil {
			return nil, err
		}
		if err := reg.Clear(p.TermID); err != nil {
			return nil, err
		}
		return map[string]any{"cleared": true}, nil
	case "list":
		return map[string]any{"terminals": reg.List()}, nil
	}
	return nil, fmt.Errorf("unknown terminal operation: %s", operation)
}

// handleTerminalFrame acts on one of the frames a viewer drives a terminal
// with. Its output goes back to that connection alone.
func (s *Server) handleTerminalFrame(client RealtimeClient, typ frameType, raw []byte) {
	reg := s.terminals()
	clientID := client.ClientID()
	switch typ {
	case frameTermAttach:
		req, ok := unmarshalWS[TermRequest](raw, string(typ))
		if !ok {
			return
		}
		termID := req.TermID
		box := &termMailbox{client: client, mu: make(chan struct{}, 1)}
		err := reg.Attach(termID, clientID, func(ev term.Event) {
			box.post(termFrameFor(termID, ev))
		})
		if err != nil {
			// Its pin will start it and attach again; say it is not there.
			client.Send(termExitFrame{Type: frameTermExit, TermID: termID, Missing: true})
		}
	case frameTermDetach:
		if req, ok := unmarshalWS[TermRequest](raw, string(typ)); ok {
			reg.Detach(req.TermID, clientID)
		}
	case frameTermInput:
		req, ok := unmarshalWS[TermInputRequest](raw, string(typ))
		if !ok || len(req.Data) > term.MaxInputBytes {
			return
		}
		if err := reg.Input(req.TermID, clientID, req.Data); err != nil {
			jlog.Debug("[Terminal] Input to %s went nowhere: %v", req.TermID, err)
		}
	case frameTermResize:
		if req, ok := unmarshalWS[TermResizeRequest](raw, string(typ)); ok {
			_ = reg.Report(req.TermID, clientID, req.Cols, req.Rows, req.Claim)
		}
	case frameTermAck:
		if req, ok := unmarshalWS[TermAckRequest](raw, string(typ)); ok {
			reg.Ack(req.TermID, clientID, req.Bytes)
			if req.Row > 0 {
				reg.Placed(req.TermID, req.Row)
			}
		}
	}
}

// termMailbox carries one attachment's frames to its connection, in order, on
// a goroutine of its own, started when there is something to send and gone
// when there is not. A terminal delivers with its lock held, and a
// connection's Send waits while its queue is full; sent from here, a stalled
// link holds up only its own frames, never the terminal, its other viewers or
// the socket loop that typed into it. What waits here is bounded by the
// terminal's pacing (package term), which stops sending to a viewer that has
// stopped acknowledging.
type termMailbox struct {
	client   RealtimeClient
	mu       chan struct{} // held by sending into it
	queue    []any
	draining bool
}

// post queues a frame, and starts the goroutine that sends if none is running.
func (m *termMailbox) post(frame any) {
	m.mu <- struct{}{}
	m.queue = append(m.queue, frame)
	start := !m.draining
	m.draining = true
	<-m.mu
	if start {
		go m.drain()
	}
}

// drain sends what is queued, oldest first, until nothing is.
func (m *termMailbox) drain() {
	for {
		m.mu <- struct{}{}
		if len(m.queue) == 0 {
			m.queue = nil
			m.draining = false
			<-m.mu
			return
		}
		frame := m.queue[0]
		m.queue[0] = nil
		m.queue = m.queue[1:]
		<-m.mu
		// False once the connection has closed: the rest go nowhere, quickly.
		m.client.Send(frame)
	}
}

// termFrameFor is the frame that carries one terminal event.
func termFrameFor(termID string, ev term.Event) any {
	if ev.Gone {
		// Closed: its pin, if still shown, starts it again.
		return termExitFrame{Type: frameTermExit, TermID: termID, Missing: true}
	}
	if ev.Exited && !ev.Reset {
		return termExitFrame{Type: frameTermExit, TermID: termID, ExitCode: ev.ExitCode}
	}
	if ev.Resize {
		return termSizeFrame{Type: frameTermSize, TermID: termID, Cols: ev.Cols, Rows: ev.Rows}
	}
	if !ev.Reset && ev.Data == "" && ev.Cwd != "" {
		return termStatusFrame{Type: frameTermStatus, TermID: termID, Cwd: ev.Cwd}
	}
	f := termOutputFrame{
		Type: frameTermOutput, TermID: termID, Data: ev.Data,
		History: ev.History, Reset: ev.Reset, Cols: ev.Cols, Rows: ev.Rows,
	}
	if ev.Reset {
		f.Cwd = ev.Cwd
	}
	if ev.Reset && ev.Exited {
		code := ev.ExitCode
		f.ExitCode = &code
	}
	return f
}
