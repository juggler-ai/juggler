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
//  3. Juggler does not drive the loop of an ACP turn — iteration caps do not
//     apply, and the system prompt and context items reach only an agent
//     served Juggler's tools, once per session (below). This is the main
//     product limitation of an ACP backend. Juggler's approval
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
// options. A dismissal is a refusal. A request still waiting when the user
// stops the turn, or its held prompt is abandoned, is answered "cancelled", as
// ACP has a client answer those after session/cancel. Without a user — a hidden call — the
// spec's Approver answers (DeclineAll, for the agents in acp.json and when a
// spec names none: nobody is there to approve), and the decision is shown in
// the transcript. A later phase
// negotiates fs/* + terminal/* on and routes them through cmd/juggler/ops so
// agent edits enter juggler's diff/checkpoint/audit trail.
//
// # Juggler's tools
//
// A permission request for a served tool is allowed once without asking, since
// Juggler's approval rules apply to the call itself. The request's tool name
// says which it is: "juggler", punctuation and the tool's name, with or without
// "mcp" ahead. An agy call_mcp_tool request names the server and tool in its
// input instead. ACP's toolCall has no standard field for the tool's name:
// this reads toolCall.name, which agy sends, and an agent that names no tool
// there is asked as for any other request. An MCP server configured in the
// agent itself under the name "juggler" is indistinguishable from the served
// one, so requests for its tools are allowed the same way.
//
// An agent with toolOverrides in acp.json is served Juggler's tools over MCP,
// and each new session gets Juggler's system prompt and context items: in
// systemPrompt where the agent takes one, else in a known agent's own _meta
// field (capabilityMeta), else ahead of its first prompt.
// For such a call, Submit returns a tool_use block, and the next Submit must
// carry the result. After an hour without one, the prompt is cancelled, and a
// later result is reported in the next prompt, as is one for a call the agent
// has since cancelled. The agent may ask its own
// permission before calling a tool;
// allow the "juggler" MCP server in its settings to be asked once.
//
// The agent's own tools stay enabled. To refuse some, add a tool hook to the
// agent that runs `juggler acp-hook`, and list the tools under replace. This
// steers the agent and is not a security boundary. For an agent whose hooks
// refuse by exit status, set exitCode: the hook exits with it and writes the
// reply to standard error too. The field names, reply, status and tool names are
// the agent's own; for example, in acp.json:
//
//	"toolOverrides": {
//	  "toolNameField": "toolCall.name",
//	  "reply": "{\"decision\":\"deny\",\"reason\":\"Use the juggler {replacement} tool instead of {original}.\"}",
//	  "replace": {"run_command": "bash", "write_file": "write",
//	    "edit_file": "edit"}
//	}
//
// and as the agent's hook command for every tool. JUGGLER_EXE names this
// program, and is set only for an agent served tools. For a POSIX shell:
//
//	test -n "$JUGGLER_EXE" || exit 0; "$JUGGLER_EXE" acp-hook
//
// For an agent that runs hooks with cmd.exe on Windows:
//
//	if defined JUGGLER_EXE "%JUGGLER_EXE%" acp-hook
//
// and with PowerShell:
//
//	if ($env:JUGGLER_EXE) { & $env:JUGGLER_EXE acp-hook; exit $LASTEXITCODE }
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
// agent's session config options by id, such as its model, on every new or
// resumed session, model first (applyPresets); an option the agent rejects
// fails the turn. The settings tab's "Load options" fills that map from what
// the agent offers: loadOptions runs the agent as the form describes it
// through Discover, a one-off probe session with nothing prompted. What a probe
// or a session learns of the models an agent offers is saved
// (models_cache.go), and the picker lists each as "<agent>/<model>" beside the
// agent's own name (parseModelID). Moving a conversation between one agent's
// models keeps its sessions: the handle switches in place
// (conversation.SwitchModel) and each session selects the model before its
// next prompt. A project
// entry is not run until the user has trusted it as it stands (trust.go). See
// config.go (schema + merge) and ops.go (the
// listAgents/getConfig/setConfig/trustAgent/loadOptions ops the settings tab
// calls).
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
//   - turn.go        : a prompt in flight: pause on a tool call, carry on,
//     abandon.
//   - toolhost.go    : the MCP server for Juggler's tools, one per thread.
//   - bridge.go      : `juggler acp-tools`, the agent's pipe to that server.
//   - tools.go       : what a session is told about that server.
//   - hook.go        : `juggler acp-hook`, refusing an agent's own tools.
//   - discover.go    : Discover, a one-off probe session: the options and
//     models an agent offers.
//   - client.go      : provider.Provider impl, NewClient, NewAgentClient.
//   - config.go      : acp.json schema, global/project merge, agent resolution.
//   - trust.go       : the trust store for project agents (acp-trust.json).
//   - models_cache.go: the models each agent was seen to offer (acp-models.json).
//   - ops.go         : "acp" ops handler (listAgents/getConfig/setConfig/
//     trustAgent/loadOptions) + RegisterOps.
//   - load_options.go: loadOptions, the settings form's "Load options".
//   - register.go    : Info() + Register() (provider registry hook).
package acp
