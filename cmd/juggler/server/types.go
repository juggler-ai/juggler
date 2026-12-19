//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import "encoding/json"

// ToolDefinition represents a tool that the LLM can use
type ToolDefinition struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"input_schema"`       // Raw JSON schema
	Category    string          `json:"category,omitempty"` // Tool category: "read", "write", "meta"
}

// ViewerFault is an uncaught fault reported by a viewer page.
//
// A viewer runs in a window whose console cannot be opened in a release build,
// so without this a fault in the UI leaves no trace anywhere: the page renders
// something wrong, or stops rendering, and the log it would be diagnosed from
// records a server that did its job. The engine reports its own faults the same
// way (see engine-worker-runtime.js); this is the viewer's half.
type ViewerFault struct {
	Type    frameType `json:"type"`             // "viewer-fault"
	Source  string    `json:"source"`           // What was running, e.g. "observe:tool-action-message"
	Message string    `json:"message"`          // The error's message
	Stack   string    `json:"stack,omitempty"`  // Stack trace, when the throw carried one
	ConvID  string    `json:"convId,omitempty"` // Conversation it happened under, when known
	Detail  string    `json:"detail,omitempty"` // Anything else that narrows it down
}

// EngineHeartbeat is the engine's proof that its realm is running (see
// engine_liveness.go). Seq numbers every beat the realm tried to send, and
// Refused counts the earlier ones its own link refused, so a gap between two
// beats the server heard says where the missing ones went.
type EngineHeartbeat struct {
	Type    frameType `json:"type"`              // "engine-heartbeat"
	Seq     int64     `json:"seq,omitempty"`     // This beat's number in its realm, from 1
	Refused int64     `json:"refused,omitempty"` // Beats before this one the link refused
}

// ShellStartRequest represents a request to start a streaming shell command
type ShellStartRequest struct {
	Type        frameType `json:"type"`                  // "shell-start"
	ShellID     string    `json:"shellId"`               // Unique ID for this shell execution
	ConvId      string    `json:"convId,omitempty"`      // Conversation that owns this shell (spill-file bucket)
	ThreadId    string    `json:"threadId,omitempty"`    // Thread within it that ran the tool call; empty is the root thread
	ToolUseId   string    `json:"toolUseId,omitempty"`   // Tool call that started it, so the process list can lead back to it
	Command     string    `json:"command"`               // Shell command to execute
	Cwd         string    `json:"cwd,omitempty"`         // Working directory
	Timeout     int       `json:"timeout,omitempty"`     // Timeout in milliseconds
	WorkspaceID string    `json:"workspaceId,omitempty"` // Where to run it; empty is the project, as every shell meant before workspaces existed
}

// ShellCancelRequest represents a request to cancel a running shell command
type ShellCancelRequest struct {
	Type    frameType `json:"type"`    // "shell-cancel"
	ShellID string    `json:"shellId"` // ID of shell to cancel
}

// ViewerRelay is one viewer addressing another by viewer id.
//
// The server routes it and reads nothing inside it: the payload is opaque and
// travels verbatim, so what two viewers say to each other stays between them and
// needs no server-side release to change. What the server does supply is the
// sender — the relay it delivers carries the sending connection's own viewer id
// as `from`, never a value taken from the message, so a viewer cannot claim to
// be another one. Nothing is persisted and nothing is queued for a viewer that
// is not connected; a relay to an absent or unknown id is dropped.
type ViewerRelay struct {
	Type    frameType       `json:"type"`    // "viewer-relay"
	To      string          `json:"to"`      // Viewer id to deliver to
	Payload json.RawMessage `json:"payload"` // Opaque to the server
}

// SubscriptionsRequest is a client naming every key of one topic it wants the
// events of, in place of whatever it named before. An empty list names none.
// See topics.go.
type SubscriptionsRequest struct {
	Type  frameType `json:"type"`  // "subscriptions"
	Topic string    `json:"topic"` // The topic's name
	Keys  []string  `json:"keys"`  // What the topic keys its events by
}

// TermRequest names a terminal a viewer attaches to ("term-attach") — to be
// sent everything it holds and then its output as it comes — or stops showing
// ("term-detach").
type TermRequest struct {
	Type   frameType `json:"type"`   // "term-attach" | "term-detach"
	TermID string    `json:"termId"` // The terminal, as its pin names it
}

// TermInputRequest is what the user typed or pasted into a terminal.
type TermInputRequest struct {
	Type   frameType `json:"type"` // "term-input"
	TermID string    `json:"termId"`
	Data   string    `json:"data"`
}

// TermResizeRequest is the box a viewer shows a terminal in, in cells. The
// terminal is the size of the box of the viewer in use (term.Registry.Report),
// and every viewer is told its size ("term-size").
type TermResizeRequest struct {
	Type   frameType `json:"type"` // "term-resize"
	TermID string    `json:"termId"`
	Cols   int       `json:"cols"`
	Rows   int       `json:"rows"`
	// Claim makes this viewer the one in use, as typing into it does: sent
	// when the user turns to it (focuses or shows it), not when its box
	// merely changes.
	Claim bool `json:"claim,omitempty"`
}

// TermAckRequest says how much of a terminal's output a viewer has drawn
// since it last said, which is what paces the shell (package term).
type TermAckRequest struct {
	Type   frameType `json:"type"` // "term-ack"
	TermID string    `json:"termId"`
	Bytes  int       `json:"bytes"`
	// Row is the row (from 1) the viewer's cursor is on once it has drawn a
	// replayed history: where the first shell after a restart starts
	// (term.Registry.Placed).
	Row int `json:"row,omitempty"`
}

// GenericWSMessage is used to determine message type before parsing
type GenericWSMessage struct {
	Type string `json:"type,omitempty"`
	// WorkerMsgType is the inner type carried by a "worker-message" envelope
	// (worker.WorkerMessage). Probed here so a routing decision that depends on
	// which worker message this is can be made before the envelope is parsed;
	// empty for every other message type.
	WorkerMsgType string `json:"workerMsgType,omitempty"`
}
