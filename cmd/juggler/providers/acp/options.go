//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

// A session's config options are the agent's own settings for it — its model,
// its reasoning level, its mode — each a select over values the agent lists.
// The agent sends the whole set with session/new, answers every
// session/set_config_option with the whole set again, and announces any change
// of its own with a config_option_update. A client finds an option by its
// category, falling back to its id, and sends back only values the agent
// listed.

// Option categories (ACP's reserved names). The id an agent gives an option is
// its own; the category says what the option is.
const (
	categoryModel        = "model"
	categoryThoughtLevel = "thought_level"
	categoryMode         = "mode"
)

// configOption is one session config option. Only "select" options are read:
// "boolean" ones are offered only to a client that advertises them, which this
// one does not, and any other type is one this client does not know.
type configOption struct {
	ID           string          `json:"id"`
	Name         string          `json:"name"`
	Category     string          `json:"category,omitempty"`
	Type         string          `json:"type"`
	CurrentValue json.RawMessage `json:"currentValue"`
	// Options is either a flat list of values or a list of named groups of
	// them; values reads both.
	Options json.RawMessage `json:"options,omitempty"`
}

// optionValue is one value of a select option, or, with Group set, a named
// group of them.
type optionValue struct {
	Value   string        `json:"value,omitempty"`
	Name    string        `json:"name"`
	Group   string        `json:"group,omitempty"`
	Options []optionValue `json:"options,omitempty"`
}

// values lists the option's values in the agent's order, groups flattened.
func (o configOption) values() []Choice {
	var raw []optionValue
	if len(o.Options) == 0 || json.Unmarshal(o.Options, &raw) != nil {
		return nil
	}
	var out []Choice
	for _, v := range raw {
		if v.Group != "" || len(v.Options) > 0 {
			for _, inner := range v.Options {
				out = append(out, Choice{Value: inner.Value, Name: inner.Name})
			}
			continue
		}
		out = append(out, Choice{Value: v.Value, Name: v.Name})
	}
	return out
}

// current is the option's selected value, or "" when it is not a string.
func (o configOption) current() string {
	var s string
	if json.Unmarshal(o.CurrentValue, &s) != nil {
		return ""
	}
	return s
}

// offers reports whether value is one of the option's values.
func (o configOption) offers(value string) bool {
	return slices.ContainsFunc(o.values(), func(c Choice) bool { return c.Value == value })
}

// findOption returns the select option of category, falling back to one whose
// id is the category's name, which is how an agent that predates categories
// names it.
func findOption(opts []configOption, category string) (configOption, bool) {
	for _, o := range opts {
		if o.Type == "select" && o.Category == category {
			return o, true
		}
	}
	for _, o := range opts {
		if o.Type == "select" && o.ID == category {
			return o, true
		}
	}
	return configOption{}, false
}

// sessionModes is the legacy mode list session/new returns beside, or instead
// of, a mode config option.
type sessionModes struct {
	CurrentModeID  string        `json:"currentModeId"`
	AvailableModes []sessionMode `json:"availableModes"`
}

// sessionMode is one mode in a sessionModes list.
type sessionMode struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (m *sessionModes) offers(id string) bool {
	return m != nil && slices.ContainsFunc(m.AvailableModes, func(a sessionMode) bool { return a.ID == id })
}

// session is one live agent process and the ACP session it serves: the
// transport, the session id, and what the session's options are set to.
type session struct {
	rpc       *transport
	sessionID string
	// images reports that the agent takes image content in a prompt.
	images bool
	// authMethods are the sign-in methods the agent named at initialize.
	authMethods []authMethod
	// closable reports that the agent serves session/close.
	closable bool

	// guard serialises opts and stale: a turn's own set calls write them, and
	// a config_option_update on the reader goroutine replaces opts.
	guard lock
	opts  []configOption
	// stale names the categories whose reported value is not to be trusted —
	// a session carried on, whose agent may have reset them unannounced — so
	// the next set of each is sent even when the value looks current.
	stale map[string]bool
	// thoughtDefault is the reasoning level the agent chose for the selected
	// model itself, which a turn with no level of its own returns to.
	thoughtDefault string
	// modelDefault is the model the session settled on at its start, which a
	// turn with no model of its own returns to. thoughtOf holds the reasoning
	// default of each model the session has left. Both are written only on the
	// thread's turn path, which its submit gate serialises.
	modelDefault string
	thoughtOf    map[string]string
}

func newSession(rpc *transport, sessionID string) *session {
	return &session{rpc: rpc, sessionID: sessionID, guard: newLock()}
}

func (s *session) options() []configOption {
	s.guard.acquire()
	defer s.guard.release()
	return s.opts
}

func (s *session) setOptions(opts []configOption) {
	s.guard.acquire()
	s.opts = opts
	s.guard.release()
}

func (s *session) markStale(categories ...string) {
	s.guard.acquire()
	if s.stale == nil {
		s.stale = map[string]bool{}
	}
	for _, c := range categories {
		s.stale[c] = true
	}
	s.guard.release()
}

func (s *session) isStale(category string) bool {
	s.guard.acquire()
	defer s.guard.release()
	return s.stale[category]
}

func (s *session) clearStale(category string) {
	s.guard.acquire()
	delete(s.stale, category)
	s.guard.release()
}

// setConfigOptionParams is session/set_config_option's request.
type setConfigOptionParams struct {
	SessionID string `json:"sessionId"`
	ConfigID  string `json:"configId"`
	Value     string `json:"value"`
}

// configOptionsResult is the result of session/set_config_option: the whole
// set as it now stands.
type configOptionsResult struct {
	ConfigOptions []configOption `json:"configOptions"`
}

// setOption selects value in the session's option of category. It does
// nothing when the option already holds it (unless its reported value is
// stale), and reports false, with no call made, when the session has no such
// option or does not offer the value.
func (s *session) setOption(ctx context.Context, category, value string) (bool, error) {
	opt, ok := findOption(s.options(), category)
	if !ok || !opt.offers(value) {
		return false, nil
	}
	if opt.current() == value && !s.isStale(category) {
		return true, nil
	}
	raw, err := s.rpc.call(ctx, "session/set_config_option", setConfigOptionParams{
		SessionID: s.sessionID, ConfigID: opt.ID, Value: value,
	})
	if err != nil {
		return false, fmt.Errorf("acp session/set_config_option %s=%s: %w", opt.ID, value, err)
	}
	s.clearStale(category)
	var res configOptionsResult
	if json.Unmarshal(raw, &res) == nil && res.ConfigOptions != nil {
		s.setOptions(res.ConfigOptions)
	}
	return true, nil
}

// applyOptions sets the options a user configured for the agent, keyed by
// option id, model first and the rest in id order. Unlike setOption it sends
// each as given — the user named the id, and an agent that rejects the value
// fails the session. What the session then holds is what a turn with no model
// or level of its own returns to.
func (s *session) applyOptions(ctx context.Context, options map[string]string) error {
	for _, id := range s.optionOrder(options) {
		if err := s.applyOption(ctx, id, options[id]); err != nil {
			return err
		}
	}
	if model, ok := findOption(s.options(), categoryModel); ok {
		s.modelDefault = model.current()
	}
	if thought, ok := findOption(s.options(), categoryThoughtLevel); ok {
		s.thoughtDefault = thought.current()
	}
	return nil
}

// optionOrder lists the ids of options in the order they are set: the model
// first, since the levels an agent offers depend on it, then the rest by id.
func (s *session) optionOrder(options map[string]string) []string {
	ids := slices.Sorted(maps.Keys(options))
	if model, ok := findOption(s.options(), categoryModel); ok {
		if i := slices.Index(ids, model.ID); i > 0 {
			copy(ids[1:i+1], ids[:i])
			ids[0] = model.ID
		}
	}
	return ids
}

// selectModel switches the session to model before a turn, or back to the
// model the session settled on when model is "". The reasoning level a turn
// with none of its own returns to is the agent's choice for the model, noted
// the first time the session is on it.
func (s *session) selectModel(ctx context.Context, model string) error {
	if model == "" {
		model = s.modelDefault
	}
	opt, ok := findOption(s.options(), categoryModel)
	if model == "" || !ok || opt.current() == model {
		return nil
	}
	if s.thoughtOf == nil {
		s.thoughtOf = map[string]string{}
	}
	s.thoughtOf[opt.current()] = s.thoughtDefault
	set, err := s.setOption(ctx, categoryModel, model)
	if err != nil {
		return err
	}
	if !set {
		return fmt.Errorf("acp: the agent does not offer the model %q; choose another in the model picker", model)
	}
	if level, known := s.thoughtOf[model]; known {
		s.thoughtDefault = level
	} else if thought, ok := findOption(s.options(), categoryThoughtLevel); ok {
		s.thoughtDefault = thought.current()
	} else {
		s.thoughtDefault = ""
	}
	return nil
}

// applyOption sets one option by id, and takes the whole set the agent
// answers with. An error from the agent is wrapped, so errors.As finds it.
func (s *session) applyOption(ctx context.Context, id, value string) error {
	raw, err := s.rpc.call(ctx, "session/set_config_option", setConfigOptionParams{
		SessionID: s.sessionID, ConfigID: id, Value: value,
	})
	if err != nil {
		return fmt.Errorf("acp session/set_config_option %s=%q: %w", id, value, err)
	}
	var res configOptionsResult
	if json.Unmarshal(raw, &res) == nil && res.ConfigOptions != nil {
		s.setOptions(res.ConfigOptions)
	}
	return nil
}

// info is what the session offers as its options now stand.
func (s *session) info() SessionInfo {
	opts := s.options()
	out := SessionInfo{Images: s.images}
	if model, ok := findOption(opts, categoryModel); ok {
		out.Models = model.values()
		out.Model = model.current()
	}
	if thought, ok := findOption(opts, categoryThoughtLevel); ok {
		for _, c := range thought.values() {
			out.ThinkingLevels = append(out.ThinkingLevels, c.Value)
		}
		out.DefaultThinkingLevel = thought.current()
	}
	return out
}
