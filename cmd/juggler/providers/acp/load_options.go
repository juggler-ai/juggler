//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"errors"
	"fmt"
)

// optionsAnswer is the loadOptions op's answer, as ops-api.js acpLoadOptions
// describes it: the select options the agent offers once the form's options
// are sent, and the first of those it refused.
type optionsAnswer struct {
	Offered []offeredOption `json:"offered"`
	Refused *refusal        `json:"refused,omitempty"`
}

// offeredOption is one select option in an optionsAnswer: its id, the agent's
// label for it, the value the session holds and every value it takes.
type offeredOption struct {
	ID     string         `json:"id"`
	Label  string         `json:"label,omitempty"`
	Value  string         `json:"value,omitempty"`
	Values []offeredValue `json:"values"`
}

// offeredValue is one value an offeredOption takes, with the agent's label.
type offeredValue struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
}

// refusal is an option the agent would not take, in the agent's own words.
type refusal struct {
	ID     string `json:"id"`
	Value  string `json:"value"`
	Reason string `json:"reason"`
}

// loadOptions answers the settings form's "Load options". It runs the agent
// params describe — the form's command, args, env and options, saved or not —
// in cwd, the project, as a turn would, and reports what Discover learned. No
// prompt is sent. The models the agent lists are saved for the picker
// (saveDiscovered), so a fresh agent's models appear before its first turn.
func loadOptions(ctx context.Context, cwd string, params map[string]any) (optionsAnswer, error) {
	ac, err := coerceAgentConfig(params)
	if err != nil {
		return optionsAnswer{}, fmt.Errorf("acp: invalid agent: %w", err)
	}
	c, err := ac.launch()
	if err != nil {
		return optionsAnswer{}, fmt.Errorf("acp: the agent %w", err)
	}
	spec := AgentSpec{Command: func() (Command, error) { return c, nil }}
	d, err := Discover(ctx, spec, cwd, ac.Options)
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return optionsAnswer{}, fmt.Errorf("acp: the agent did not answer within %s", discoverTimeout)
	case err != nil:
		return optionsAnswer{}, err
	}
	saveDiscovered(modelsKey(ac), d)
	return answerFrom(d), nil
}

// answerFrom puts a Discovery in the shape the settings form reads. Offered is
// never nil, so an agent with no options answers with an empty list.
func answerFrom(d Discovery) optionsAnswer {
	ans := optionsAnswer{Offered: []offeredOption{}}
	for _, o := range d.Options {
		opt := offeredOption{ID: o.ID, Label: o.Name, Value: o.Current, Values: []offeredValue{}}
		for _, c := range o.Values {
			opt.Values = append(opt.Values, offeredValue{Value: c.Value, Label: c.Name})
		}
		ans.Offered = append(ans.Offered, opt)
	}
	if r := d.Rejected; r != nil {
		ans.Refused = &refusal{ID: r.ID, Value: r.Value, Reason: r.Message}
	}
	return ans
}
