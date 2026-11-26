//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// probeTimeout bounds one probeOptions op, from spawn to teardown.
const probeTimeout = 20 * time.Second

// probedOption is one session config option an agent offers, as the settings
// form shows it.
type probedOption struct {
	ID           string        `json:"id"`
	Name         string        `json:"name,omitempty"`
	CurrentValue string        `json:"currentValue,omitempty"`
	Options      []probedValue `json:"options"`
}

// probedValue is one value a probedOption can take.
type probedValue struct {
	Value string `json:"value"`
	Name  string `json:"name,omitempty"`
}

// rejectedOption is an option the agent refused, with the agent's own message.
type rejectedOption struct {
	ID      string `json:"id"`
	Value   string `json:"value"`
	Message string `json:"message"`
}

// probeResult is the probeOptions op's answer. Options is the agent's list as
// it stood after the last option it accepted; Rejected is set when it refused
// one, and no option after it was sent. RefreshPicker is set when the probe
// let the model picker list the agent's models (see approveProbedAgent), so
// the form asks for the list again.
type probeResult struct {
	Options       []probedOption  `json:"options"`
	Rejected      *rejectedOption `json:"rejected,omitempty"`
	RefreshPicker bool            `json:"refreshPicker,omitempty"`
}

// probeOptions starts the agent described by params (command, args, env, as
// typed in the settings form), asks it which session options it offers with
// params' options applied, and stops it. It never sends a prompt. The agent
// runs in the project directory, or in the server's working directory when no
// project is open, as model listing does.
func (o *operations) probeOptions(ctx context.Context, params map[string]any) (any, error) {
	ac, err := coerceAgentConfig(params)
	if err != nil {
		return nil, fmt.Errorf("acp: invalid agent: %w", err)
	}
	cmd := strings.TrimSpace(ac.Command)
	if cmd == "" {
		return nil, errors.New("acp: no command configured")
	}
	path, err := exec.LookPath(cmd)
	if err != nil {
		return nil, fmt.Errorf("acp: command %q not found on PATH: %w", cmd, err)
	}

	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	cwd := projectDir(o.scope.Root())
	proc, err := spawnAgent(ctx, cwd, Command{Path: path, Args: ac.Args, Env: ac.Env})
	if err != nil {
		return nil, err
	}
	tr := newTransport(proc.stdin, proc.stdout, proc.kill, proc.reap)
	tr.start(&probeHandler{tr: tr})
	res, err := probeAgent(ctx, tr, cwd, ac.Options)
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, fmt.Errorf("acp: the agent did not answer within %s", probeTimeout)
	}
	if err != nil {
		return nil, err
	}
	if res.Rejected == nil {
		res.RefreshPicker, err = approveProbedAgent(o.scope.Root(), ac)
		if err != nil {
			return nil, err
		}
	}
	return res, nil
}

// probeAgent runs the probe over a started transport and always closes it. It
// starts a session as a turn does, then sets options in id order. An option
// the agent rejects ends the probe with a result, not an error.
func probeAgent(ctx context.Context, tr *transport, cwd string, options map[string]string) (probeResult, error) {
	defer tr.close()
	s, _, err := handshake(ctx, tr, AgentSpec{}, cwd, "")
	if err != nil {
		return probeResult{}, err
	}
	for _, id := range s.optionOrder(options) {
		err := s.applyOption(ctx, id, options[id])
		var re *rpcError
		if errors.As(err, &re) {
			return probeResult{Options: describeOptions(s.options()), Rejected: &rejectedOption{ID: id, Value: options[id], Message: re.Message}}, nil
		}
		if err != nil {
			return probeResult{}, err
		}
	}
	return probeResult{Options: describeOptions(s.options())}, nil
}

// describeOptions lists the select options of opts for the settings form, each
// with the values it takes. The result is never nil.
func describeOptions(opts []configOption) []probedOption {
	out := []probedOption{}
	for _, o := range opts {
		if o.Type != "select" || o.ID == "" {
			continue
		}
		values := []probedValue{}
		for _, v := range o.values() {
			if v.Value != "" {
				values = append(values, probedValue(v))
			}
		}
		out = append(out, probedOption{ID: o.ID, Name: o.Name, CurrentValue: o.current(), Options: values})
	}
	return out
}

// probeHandler answers the agent during a probe: it declines every request and
// ignores every notification.
type probeHandler struct {
	tr *transport
}

func (h *probeHandler) handleNotification(string, json.RawMessage) {}

func (h *probeHandler) handleRequest(id json.RawMessage, method string, _ json.RawMessage) {
	_ = h.tr.respondError(id, rpcCodeMethodNotFound, "method not supported while listing options: "+method)
}
