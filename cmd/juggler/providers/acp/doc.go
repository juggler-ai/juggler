//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package acp drives an external Agent Client Protocol (ACP) agent — Zed's
// JSON-RPC-2.0-over-stdio protocol; agents such as Antigravity's `agy acp`,
// Claude Code's ACP mode, or any custom ACP agent — as a juggler LLM provider.
// Juggler is the ACP *client*: it spawns the agent subprocess and drives it,
// exposing it through the normal provider seam so it appears in the model
// picker like any other backend.
//
// Two kinds of provider are built on it. This package's own ("acp") offers
// each agent configured in acp.json as a model. A vendor's agent with a
// provider of its own describes how to run it in an
// AgentSpec and gets a Client from NewAgentClient; everything that differs
// between agents is in the spec, and the transport, handshake, turn and
// permission bridge are shared.
//
// # Wire protocol
//
// One JSON object per line on the agent's stdio (newline-delimited JSON-RPC
// 2.0). Both directions may send requests:
//
//   - client → agent requests: initialize, session/new, session/prompt,
//     session/set_config_option, session/set_mode, session/close.
//   - client → agent notifications: session/cancel.
//   - agent → client notifications: session/update (streamed turn content,
//     and config_option_update when the agent changes an option itself).
//   - agent → client requests: session/request_permission, fs/*, terminal/*.
//
// initialize names the client truthfully (clientInfo: Juggler and its
// version), as agent vendors ask of ACP clients.
//
// # Sessions and their options
//
// A session's model, reasoning level and mode are its config options (see
// options.go). The handshake selects the spec's mode, then its model, each only
// from what the agent offers; each turn selects its thinking level, or returns
// to the level the agent chose for the model. An image attached to the user's
// message is sent when the agent advertised image prompts, and withheld, with a
// note, when it did not.
//
// # Sign-in
//
// Juggler never signs an agent in: the user does, the way the agent documents.
// The agent's auth_required refusal (-32000) becomes a provider.AuthError with
// the spec's remediation and the sign-in methods the agent named, so the
// worker reports a sign-in problem rather than a failed turn; and the spec
// hears that the sign-in lapsed, or, when a turn is served, that it holds.
// authenticate is never called, and no terminal sign-in is offered.
//
// jsonrpc.go hand-rolls the framing and dispatcher (no third-party jsonrpc2
// dependency — keeps the core/parent go.mod pinning burden at zero). A single
// writer goroutine owns the agent's stdin; outbound requests carry a unique id
// correlated to a per-request reply channel; inbound requests and
// notifications route to the conversation via inboundHandler.
//
// # The tool-ownership inversion (why this provider is unusual)
//
// Every other juggler provider streams tool_use chunks that the *worker*
// executes, returning a ToolResult through the callback — juggler owns the
// loop and the tools. ACP inverts this: the *agent* owns and runs its own
// tools (edits, shell, search). Its tool_call / tool_call_update updates are
// display/telemetry — by the time we see them the agent has already acted.
//
// Consequences, and how this MVP handles them:
//
//  1. StructuredStreamCallback goes (almost) idle. Emitting a real tool_use
//     chunk to the worker's callback would make the worker execute a phantom
//     juggler tool. So agent tool activity is surfaced as transient activity
//     snapshots (ContentBlockTypeActivity — display-only, never stored, never
//     executed), not tool_use blocks. Persisted tool_use/tool_result display
//     blocks are Phase 2 and require a worker seam that accepts display-only
//     tool blocks.
//  2. The turn is driven off session/update notifications, not the callback's
//     return value.
//  3. The strategy layer is bypassed for ACP turns — iteration caps,
//     meta-tools and context-item injection do not apply, because the agent
//     runs its own loop. This is the main product limitation of an ACP
//     backend; it is by design, not a gap to paper over. Juggler's approval
//     rules do apply, to what the agent asks permission for (below), and
//     Juggler never compacts the conversation (ProviderInfo.KeepsOwnHistory).
//
// # Capabilities and permissions
//
// initialize declines fs and terminal capabilities, so the agent runs fully
// self-contained (its edits happen inside its own subprocess). The one live
// callback path is session/request_permission. With a user watching the turn
// (its context carries a provider.UserAsker) the request goes to the worker as
// the Juggler tool call it amounts to (translate.go: a command is a bash call,
// an edit of one file a write of it), which Juggler's own approval rules rule
// on, as they would the model's own call: what they allow or refuse is
// answered with the agent's allow-once or reject-once and shown in the
// transcript, and what they would ask about is put to the user in the thread,
// with Juggler's own buttons, so a "don't ask again" saves a Juggler rule. A
// request with no Juggler equivalent is put to the user with the agent's own
// options. A dismissal is a refusal. Without a user — a hidden call — the
// spec's Approver answers (ApproveAll for the agents in acp.json, DeclineAll
// for an agent that must not act unasked), and the decision is shown in the transcript. A later phase
// negotiates fs/* + terminal/* on and routes them through cmd/juggler/ops so
// agent edits enter juggler's diff/checkpoint/audit trail.
//
// # Sessions across restarts
//
// Each turn sends the agent only the newest user message: the agent keeps the
// conversation itself. So each thread's session id is kept in the
// conversation's folder (resume.go), and the next spawn carries that session
// on — session/resume where the agent serves it, else session/load — falling
// back to a new session when the agent no longer has it, the conversation has
// moved to another tree, or it was made by another agent.
//
// # Configuration
//
// Agents are configured exactly like MCP servers — a named {command, args, env}
// entry in acp.json (global at <ConfigDir>/acp.json, per-project at
// <project>/.juggler/acp.json, project overriding global), edited through the
// settings-panel "ACP agents" tab. Each enabled agent surfaces as a model in
// the picker under the ACP provider, keyed by its configured name. The command
// is resolved on PATH lazily at the first turn, so listing/init never depend on
// a given agent being installed. An entry's optional "options" map sets the
// agent's session config options, such as its model, on every new session; an
// option the agent rejects fails the turn. See config.go (schema + merge) and ops.go (the
// listAgents/getConfig/setConfig/probeOptions ops the settings tab calls).
//
// The picker also lists each model an agent advertises, as "agent · model",
// with the reasoning levels it takes. discovery.go starts each agent once,
// without a prompt, to read them; an agent that will not start is listed by
// name alone. The session belongs to the agent, not to the model: a turn
// selects its model, then its level, in the thread's live session. A project's
// entry is started for discovery only after a settings edit or an explicit
// probe of that launch configuration (discovery_approval.go), since a
// repository can supply the command.
//
// # File map
//
//   - spec.go        : AgentSpec, Command, SessionInfo — what a provider built
//     on this package supplies and hears.
//   - jsonrpc.go     : JSON-RPC 2.0 transport (framing, dispatcher, single
//     writer, id→reply correlation).
//   - lifecycle.go   : subprocess spawn/teardown + stderr drain.
//   - session.go     : initialize + session/new handshake (mode, model),
//     prompt/cancel wire types, auth_required classification.
//   - options.go     : session config options and the per-session state.
//   - updates.go     : session/update → StreamChunk mapping.
//   - permission.go  : session/request_permission → the asker, or Approver.
//   - translate.go   : an agent's tool call as the Juggler call it amounts to.
//   - conversation.go: provider.Conversation impl + inbound handler.
//   - client.go      : provider.Provider impl, NewClient, NewAgentClient.
//   - config.go      : acp.json schema, global/project merge, agent resolution.
//   - ops.go         : "acp" ops handler (listAgents/getConfig/setConfig/probeOptions) + RegisterOps.
//   - discovery.go   : the models an agent advertises, as picker entries.
//   - discovery_approval.go: which project agents may be started to list them.
//   - probe.go       : probeOptions: start an agent once to list its session
//     options, without a prompt.
//   - register.go    : Info() + Register() (provider registry hook).
package acp
