//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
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
	// preamble is text to put ahead of the next prompt, or "". Needs the
	// submit token.
	preamble string
	// remember stores sessionID to be carried on, or is nil once it has. Needs
	// the submit token.
	remember func()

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
}

func newSession(rpc *transport, sessionID string) *session {
	return &session{rpc: rpc, sessionID: sessionID, guard: newLock()}
}

// delivered records that the agent has the preamble.
func (s *session) delivered() {
	s.preamble = ""
	if s.remember != nil {
		s.remember()
		s.remember = nil
	}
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
	if err := s.putOption(ctx, opt.ID, value); err != nil {
		return false, err
	}
	s.clearStale(category)
	return true, nil
}

// putOption sends session/set_config_option for the option with id and adopts
// the whole set the agent answers with. The agent's error is wrapped, so
// errors.As still reaches its rpcError.
func (s *session) putOption(ctx context.Context, id, value string) error {
	raw, err := s.rpc.call(ctx, "session/set_config_option", setConfigOptionParams{
		SessionID: s.sessionID, ConfigID: id, Value: value,
	})
	if err != nil {
		return fmt.Errorf("acp session/set_config_option %s=%s: %w", id, value, err)
	}
	var res configOptionsResult
	if json.Unmarshal(raw, &res) == nil && res.ConfigOptions != nil {
		s.setOptions(res.ConfigOptions)
	}
	return nil
}

// adoptThoughtDefault takes the reasoning level the session holds now as the
// one a turn with no level of its own returns to.
func (s *session) adoptThoughtDefault() {
	if thought, ok := findOption(s.options(), categoryThoughtLevel); ok {
		s.thoughtDefault = thought.current()
	}
}

// preset is one option a user configured for an agent (AgentConfig.Options):
// the option's id and the value to send for it.
type preset struct{ id, value string }

// presets lists an agent's configured options in the order they are sent. The
// session's model option leads, because an agent may list other values for
// the rest once its model changes; the others follow by id, so every session
// sends them alike. With pickerModel set the model option is left out: a model
// chosen in the picker overrides the one the options name.
func (s *session) presets(configured map[string]string, pickerModel bool) []preset {
	lead := ""
	if m, ok := findOption(s.options(), categoryModel); ok {
		lead = m.ID
	}
	out := make([]preset, 0, len(configured))
	for id, value := range configured {
		if id == lead && pickerModel {
			continue
		}
		out = append(out, preset{id, value})
	}
	slices.SortFunc(out, func(a, b preset) int {
		switch {
		case a.id == lead:
			return -1
		case b.id == lead:
			return 1
		}
		return strings.Compare(a.id, b.id)
	})
	return out
}

// applyPresets sends each preset as configured, whether or not the agent
// listed that id or value: the user named them, so an agent that refuses one
// fails the session with its own reason. The reasoning level the session then
// holds becomes the one a turn with no level of its own returns to.
func (s *session) applyPresets(ctx context.Context, presets []preset) error {
	for _, p := range presets {
		if err := s.putOption(ctx, p.id, p.value); err != nil {
			return err
		}
	}
	if len(presets) > 0 {
		s.adoptThoughtDefault()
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
