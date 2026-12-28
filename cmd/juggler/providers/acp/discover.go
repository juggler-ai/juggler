//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"juggler/internal/jlog"
)

// Discovery is what a probe of an agent learned its sessions offer.
type Discovery struct {
	// Options are the agent's select options as they stood once the probe's
	// options were set (or up to the one the agent rejected), in its order.
	Options []DiscoveredOption
	// Rejected is the first of the probe's options the agent refused; none
	// after it was sent, and Models is empty.
	Rejected *RejectedOption
	// Models are the models the agent offers, each with its reasoning levels.
	Models []DiscoveredModel
	Images bool
}

// DiscoveredOption is one select option an agent offers: its id (the key in
// an agent's configured options), its name, its value and the values it takes.
type DiscoveredOption struct {
	ID      string
	Name    string
	Current string
	Values  []Choice
}

// RejectedOption is an option the agent refused, with the agent's own message.
type RejectedOption struct {
	ID      string
	Value   string
	Message string
}

// DiscoveredModel is one model the agent offers, with the reasoning levels it
// takes and the one the agent selects for it itself.
type DiscoveredModel struct {
	Choice
	ThinkingLevels       []string
	DefaultThinkingLevel string
}

// discoverTimeout bounds a whole probe. Every step is a local answer from the
// agent, so a probe near this is an agent that has wedged, and it must not
// hold a goroutine and a process for longer.
const discoverTimeout = 2 * time.Minute

// Discover runs the agent once, outside any conversation, to learn what its
// sessions offer. It opens one session, sends options in presets order as a
// turn would, and reads the options the agent then offers. Unless the agent
// rejected one, it selects each model in turn to learn the reasoning levels
// that model takes. It selects the model the session started on again, in case
// the agent remembers the model a session last selected for the sessions after
// it, and closes the session where the agent supports that. Nothing is
// prompted, so nothing is spent.
//
// A probe is not a turn: a refusal to serve a signed-out user comes back as an
// error IsAuthRequired recognises, and is never reported to spec.AuthRequired,
// which only a real turn's refusal may tell.
func Discover(ctx context.Context, spec AgentSpec, cwd string, options map[string]string) (Discovery, error) {
	if spec.Command == nil {
		return Discovery{}, errors.New("acp: no agent to run")
	}
	ctx, cancel := context.WithTimeout(ctx, discoverTimeout)
	defer cancel()

	agent, err := spec.Command()
	if err != nil {
		return Discovery{}, err
	}
	proc, err := spawnAgent(ctx, cwd, agent)
	if err != nil {
		return Discovery{}, err
	}
	tr := newTransport(proc.stdin, proc.stdout, proc.kill, proc.reap)
	tr.start(&probeHandler{tr: tr})
	defer tr.close()

	probe := spec
	probe.Model, probe.Modes, probe.AuthRequired = "", nil, nil
	s, _, err := handshake(ctx, tr, probe, cwd, "")
	if err != nil {
		return Discovery{}, err
	}
	startModel := s.info().Model
	defer s.leave(ctx, startModel)

	var out Discovery
	for _, p := range s.presets(options, false) {
		err := s.putOption(ctx, p.id, p.value)
		var re *rpcError
		if errors.As(err, &re) {
			out.Rejected = &RejectedOption{ID: p.id, Value: p.value, Message: re.Message}
			break
		}
		if err != nil {
			return Discovery{}, err
		}
	}
	out.Options = describeOptions(s.options())
	info := s.info()
	out.Images = info.Images
	if out.Rejected != nil {
		return out, nil
	}
	for _, m := range info.Models {
		if m.Value != s.info().Model {
			if _, err := s.setOption(ctx, categoryModel, m.Value); err != nil {
				return Discovery{}, err
			}
		}
		now := s.info()
		out.Models = append(out.Models, DiscoveredModel{
			Choice: m, ThinkingLevels: now.ThinkingLevels, DefaultThinkingLevel: now.DefaultThinkingLevel,
		})
	}
	return out, nil
}

// leave ends a probe session: it selects model again if the probe moved off
// it, then closes the session where the agent supports that. Neither failure
// matters to the probe's result, so each is only logged.
func (s *session) leave(ctx context.Context, model string) {
	if model != "" && s.info().Model != model {
		if _, err := s.setOption(ctx, categoryModel, model); err != nil {
			jlog.Debug("[acp] discover: restore model %s: %v", model, err)
		}
	}
	if s.closable {
		if _, err := s.rpc.call(ctx, "session/close", cancelParams{SessionID: s.sessionID}); err != nil {
			jlog.Debug("[acp] discover: session/close: %v", err)
		}
	}
}

// describeOptions lists the select options of opts with the values each
// takes, skipping any without an id. The result is never nil.
func describeOptions(opts []configOption) []DiscoveredOption {
	out := []DiscoveredOption{}
	for _, o := range opts {
		if o.Type != "select" || o.ID == "" {
			continue
		}
		var values []Choice
		for _, v := range o.values() {
			if v.Value != "" {
				values = append(values, v)
			}
		}
		out = append(out, DiscoveredOption{ID: o.ID, Name: o.Name, Current: o.current(), Values: values})
	}
	return out
}

// probeHandler is the client end of a probe session: it shows nothing and
// grants nothing, since nothing is prompted.
type probeHandler struct{ tr *transport }

func (h *probeHandler) handleNotification(string, json.RawMessage) {}

func (h *probeHandler) handleRequest(id json.RawMessage, method string, _ json.RawMessage) {
	_ = h.tr.respondError(id, rpcCodeMethodNotFound, "a probe session serves nothing: "+method)
}
