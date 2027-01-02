//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"juggler/cmd/juggler/msg"
)

// AgentSpec is how a provider built on this package runs its agent: the ACP
// agents configured in acp.json (this package's own provider), or a vendor's
// agent with a provider of its own. Everything that differs
// between them is here; the transport, handshake, turn and permission bridge
// are shared.
type AgentSpec struct {
	// Provider is the registry name of the provider the agent serves, named in
	// the errors a turn reports.
	Provider string

	// Agent names which agent of the provider this is — the configured name of
	// an agent in acp.json — so a session stored for one is never offered to
	// another. Empty for a provider with only one.
	Agent string

	// Title is the agent's name as the user knows it, heading the questions
	// it asks them.
	Title string

	// Command locates the agent to spawn. Called at the first turn of each
	// thread, so an agent installed or reconfigured meanwhile is picked up.
	Command func() (Command, error)

	// Model is the value to select in the agent's model option, or "" to leave
	// the agent on its own default.
	Model string

	// Modes are the session modes to select, in order of preference: the
	// first the agent offers is selected explicitly at session start, so what
	// the agent may do without asking is chosen rather than left to whatever
	// it defaults to. Nil leaves the agent's mode alone.
	Modes []string

	// Approver answers the permission requests the agent still raises in that
	// mode.
	Approver Approver

	// ToolCall translates the tool call a permission request is about into the
	// Juggler tool call it amounts to, so Juggler's own rules rule on it (see
	// translate.go). Nil reads ACP's standard fields (StandardToolCall).
	ToolCall func(toolCall []byte) (ToolCall, bool)

	// AuthHint is the remediation for a turn the agent refused because it is
	// not signed in: what to run, and where.
	AuthHint func() msg.Message

	// SignedIn, when set, hears that the agent served a turn, which proves it
	// is signed in.
	SignedIn func()

	// AuthRequired, when set, hears that the agent refused a request because
	// it is not signed in.
	AuthRequired func()

	// SessionOptions, when set, hears what each new session offers once its
	// model has been selected.
	SessionOptions func(SessionInfo)

	// ContextWindow, when set, hears the size of the context window the agent
	// reports for the model its session runs on (usage_update's size).
	ContextWindow func(model string, size int)

	// toolSocket is the thread's tool socket, or "" to serve no tools.
	toolSocket string
	// toolToken is the one toolSocket asks for.
	toolToken string
	// instructions is added to the session's system prompt, if the agent takes
	// one.
	instructions string
}

// Command is a located agent, ready to spawn.
type Command struct {
	Path string
	Args []string
	Env  map[string]string
	// Options are session config options set on every new or resumed
	// session, keyed by the option id the agent gives them, after the spec's
	// own mode and model (applyPresets). One the agent rejects fails the turn.
	Options map[string]string
	// ToolOverrides, when not nil, serves Juggler's tools to the agent.
	ToolOverrides *ToolOverrides
	// toolFile is the thread's tool file, or "" to serve no tools.
	toolFile string
}

// SessionInfo is what one session of an agent offers: the models its model
// option lists, the reasoning levels the selected one takes, and whether its
// prompts may carry images.
type SessionInfo struct {
	// Models are the model option's values, in the agent's order.
	Models []Choice
	// Model is the model selected.
	Model string
	// ThinkingLevels are the values of the agent's thought-level option for
	// Model, least effort first as the agent lists them; nil when it has none.
	ThinkingLevels []string
	// DefaultThinkingLevel is the level the agent selected for Model itself.
	DefaultThinkingLevel string
	// Images reports that the agent accepts image content in a prompt.
	Images bool
}

// Choice is one value of a select option: the id sent back to the agent and
// the agent's own name for it.
type Choice struct {
	Value string
	Name  string
}
