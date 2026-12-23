//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package provider

import "context"

// A provider that runs an agent loop of its own — an ACP agent — is asked by
// that agent, mid-turn, for permission to act. Juggler's own tool approvals
// happen between turns, after Submit returns; this one has to be answered while
// Submit is still running, because the agent is waiting on it. So the worker
// puts a UserAsker in the context of each call that has a user to answer it,
// and the provider asks through it and blocks for the reply. A question about
// what amounts to a Juggler tool call (Ask.Call) is answered by Juggler's own
// approval rules where they rule on it, and reaches the user only where they
// would ask.

// Ask is one question a provider puts to the user mid-turn: what the agent
// wants to do, and the choices it offers.
type Ask struct {
	// Title is what the agent asks to do, in its own words ("rm -rf build").
	Title string `json:"title"`
	// Kind is the agent's kind of action ("execute", "edit"), or "".
	Kind string `json:"kind,omitempty"`
	// Agent names who is asking, for the question's heading.
	Agent string `json:"agent,omitempty"`
	// Options are the answers the agent accepts, in its order.
	Options []AskOption `json:"options"`
	// Call is the Juggler tool call the action amounts to, when it has one: a
	// command is a bash call, an edit of a file a write of it. With it, the
	// question is ruled on by Juggler's own approval rules, as the model's own
	// call would be, and reaches the user only when those rules would ask.
	Call *AskCall `json:"call,omitempty"`
}

// AskCall is a Juggler tool call: the tool's name and its input.
type AskCall struct {
	Tool  string         `json:"tool"`
	Input map[string]any `json:"input"`
}

// AskAnswer is how an Ask was answered: the ID of the agent's option it chose
// ("" for none, which the provider takes as a refusal), and whether Juggler's
// rules answered it rather than the user, and why, for a refusal.
type AskAnswer struct {
	OptionID string
	ByRules  bool
	Reason   string
}

// AskOption is one answer an Ask accepts.
type AskOption struct {
	// ID is what the provider is handed back when this answer is chosen.
	ID string `json:"id"`
	// Label is the agent's own name for it ("Allow once").
	Label string `json:"label"`
	// Kind is allow_once, allow_always, reject_once or reject_always, the
	// agent's own kinds, which say how the answer is drawn.
	Kind string `json:"kind,omitempty"`
}

// UserAsker answers ask: by Juggler's rules where its Call is one they rule on,
// else by putting it to the user. Its OptionID is "" when the user dismissed
// it without choosing, or the rules refused it and the agent offers no
// refusal. It returns ctx's error when the call ends first.
type UserAsker func(ctx context.Context, ask Ask) (AskAnswer, error)

type userAskerKey struct{}

// WithUserAsker is ctx carrying asker.
func WithUserAsker(ctx context.Context, asker UserAsker) context.Context {
	return context.WithValue(ctx, userAskerKey{}, asker)
}

// UserAskerFrom is the asker ctx carries, or nil for a call with no user to
// answer it — a hidden call such as a compaction, or a caller that installs
// none.
func UserAskerFrom(ctx context.Context) UserAsker {
	a, _ := ctx.Value(userAskerKey{}).(UserAsker)
	return a
}
