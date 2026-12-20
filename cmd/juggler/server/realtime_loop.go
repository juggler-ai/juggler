//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/worker"
	"juggler/internal/jlog"
)

// ClientInfo is descriptive metadata about a connected client, captured once at
// connect time, so the OTHER clients sharing the session can be shown who is
// connected and how. Purely presentational — nothing keys off it.
type ClientInfo struct {
	Origin      string // "local" (same machine), "lan", or "remote"
	Detail      string // LAN IP, or the remote transport label; empty for local
	Name        string // who a remote caller is: its credential's name, else its transport's; empty for local
	UserAgent   string // raw User-Agent, when the transport carried one
	ConnectedAt int64  // connection time, unix milliseconds
	Owner       string // viewer id of the window a detached pinboard belongs to; empty for a window of its own
	Board       string // the board a detached pinboard window is, so a restore can tell it is open; empty otherwise
}

// RealtimeClient is the transport-independent server-side client surface used
// by the WebSocket protocol.
type RealtimeClient interface {
	Sender
	Close()
	ClientID() string
	ClientRole() ClientRole
	ClientInfo() ClientInfo
	// ViewerID is the identity the viewer chose for itself and kept across
	// reloads, as opposed to ClientID, which the server mints per connection.
	// Empty when the client did not supply one, and an empty id addresses
	// nothing (see viewerSendToViewer).
	ViewerID() string
}

// runRealtimeClientLoop runs the WS message protocol on top of any
// ordered, reliable text transport. msgCh carries raw inbound JSON text frames;
// done is closed when the transport reader ends.
func (s *Server) runRealtimeClientLoop(ctx context.Context, client RealtimeClient, msgCh <-chan []byte, done <-chan struct{}) {
	role := client.ClientRole()

	// Track engine client and register on worker manager.
	if role == ClientRoleEngine {
		wsClient, isWS := client.(*WSClient)
		s.engine.attach(wsClient, isWS)
		s.workerManager.SetEngineClient(client.ClientID(), func(convID string, msg []byte) {
			sendWorkerMessage(client, convID, msg)
		})
		jlog.Debug("Internal browser connected")
		defer func() {
			s.workerManager.ClearEngineClient(client.ClientID())
			s.dropAgentRunsOf(client.ClientID(), true)
			if s.engine.detach(wsClient, isWS) {
				jlog.Debug("Internal browser disconnected")
			}
		}()
	}

	// Hold this client's place under the viewer limit before telling it anything.
	// A client sent its session starts loading the app, so one the limit turns
	// away is told only that, and closed.
	if !s.reserveClientSlot(client) {
		client.Send(messageFrame{Type: frameServerFull, Message: "Too many clients are connected"})
		client.Close()
		return
	}

	// Send session ready signal to client. It carries the client's own
	// server-assigned id so the UI can exclude itself from the connected-clients
	// list it receives via clients-changed, and this instance's boot id so a
	// client that reconnects can tell a link blip (same id — catch up with a Yjs
	// state-vector resync) from a restarted server (different id — the page's
	// token and asset URLs belong to a process that is gone, so it must reload).
	// The viewer id is echoed back as the server accepted it, which is empty when
	// the client sent nothing usable — so a viewer can tell whether anything can
	// address it before it hands its id to another viewer.
	binarySync := false
	if b, ok := client.(binarySyncSender); ok {
		binarySync = b.AcceptsBinarySync()
	}
	client.Send(sessionFrame{Type: frameSession, ClientID: client.ClientID(), ViewerID: client.ViewerID(), BootID: s.bootID, BinarySync: binarySync})

	// Register with server state for broadcasts. Done AFTER the session send so
	// the client already knows its own id before the first clients-changed
	// broadcast (which registering triggers) can reach it. The slot reserved
	// above makes this admission certain; a refusal would be the hub
	// contradicting its own reservation, and the client is closed rather than
	// half served.
	if !s.registerClient(client) {
		client.Close()
		return
	}
	defer s.unregisterClient(client)

	// Seed providers snapshot. `ready` is false until the first refresh has
	// computed real availability, so clients don't mistake the empty/stale connect
	// seed for a settled "no providers configured" result.
	client.Send(providersUpdateFrame{Type: frameProvidersUpdate, Providers: s.cachedProviders(), Ready: s.providersReadyNow()})

	// Join viewer group for multi-view broadcasting.
	s.joinViewerGroup(client)
	defer s.leaveViewerGroup(client.ClientID())
	// A connection's subscriptions end with it (topics.go).
	defer s.topicHub().drop(client.ClientID())
	// So do the agent runs it started (agent_runs.go). The engine's own are
	// dropped with every other run when it goes, above.
	if role != ClientRoleEngine {
		defer s.dropAgentRunsOf(client.ClientID(), false)
	}
	// And the terminals it was showing (terminals.go).
	defer func() {
		if reg := s.terms.Load(); reg != nil {
			reg.DetachAll(client.ClientID())
		}
	}()

	clientCtx, cancelClient := context.WithCancel(ctx)
	defer cancelClient()

	shellStartChan := make(chan ShellStartRequest, 100)
	shellCancelChan := make(chan string, 100)
	shellCompleteChan := make(chan string, 100)

	// Watch the link itself: beat when it goes quiet, and close a viewer that has
	// gone quiet in the other direction (see link_liveness.go). Owned by this
	// goroutine, which is the only one that touches it.
	link := newLinkSupervisor(s, client)
	linkTick := time.NewTicker(s.linkCheckInterval())
	defer linkTick.Stop()

	for {
		select {
		case <-linkTick.C:
			link.tick()

		case <-done:
			if s.workerManager != nil {
				s.workerManager.ClientDisconnected(client.ClientID())
			}
			return

		case msgBytes, ok := <-msgCh:
			if !ok {
				if s.workerManager != nil {
					s.workerManager.ClientDisconnected(client.ClientID())
				}
				return
			}
			// A binary sync frame is a worker-message in another form
			// (ws_yjs_frame.go), and goes through every check below as one.
			var generic GenericWSMessage
			var binaryWM *worker.WorkerMessage
			if isYjsFrame(msgBytes) {
				wm, err := workerMessageFromYjsFrame(msgBytes)
				if err != nil {
					jlog.Error("Realtime: refused a sync frame from %s client %s: %v", role, client.ClientID(), err)
					continue
				}
				binaryWM = &wm
				generic = GenericWSMessage{Type: wm.Type, WorkerMsgType: wm.WorkerMsgType}
			} else if err := json.Unmarshal(msgBytes, &generic); err != nil {
				jlog.Error("Realtime: failed to parse message: %v", err)
				continue
			}

			s.stats.record(statsIn, msgBytes, role)

			// Anything at all arriving proves the link still carries traffic, so the
			// beat below only covers a client with nothing else to say.
			link.noteInbound()

			// Who may send what is decided here, once, from inboundFrameRoles —
			// never inside a case below.
			if known, allowed := inboundFrameAllowed(frameType(generic.Type), role); !known {
				jlog.Error("Realtime: unrecognized message type %q", generic.Type)
				continue
			} else if !allowed {
				jlog.Info("Realtime: refused %q from a %s client %s (%s)", generic.Type, role, client.ClientID(), client.ClientInfo().Origin)
				continue
			}

			// Engine traffic refreshes the liveness stamp: a message the engine
			// composed is proof that the realm which composes messages is running.
			// See engineTrafficProvesLiveness for the one message that is exempt.
			if role == ClientRoleEngine && engineTrafficProvesLiveness(generic) {
				s.engine.noteAlive()
			}

			switch frameType(generic.Type) {
			case frameEngineHeartbeat:
				// Liveness; the stamp above is the effect that matters. Sent from the
				// engine's module worker, the realm that must be running for a tool to
				// execute, so it cannot be answered by a transport whose page has
				// stopped (see engine_liveness.go). Its number is recorded so a gap
				// in the beats can be explained.
				if beat, ok := unmarshalWS[EngineHeartbeat](msgBytes, "engine-heartbeat"); ok {
					s.engine.noteBeat(beat, time.Now())
				}

			case frameViewerHeartbeat:
				// Liveness only, same as above: a viewer saying it is still there on a
				// link that has carried nothing else (see link_liveness.go).

			case frameViewerFault:
				fault, ok := unmarshalWS[ViewerFault](msgBytes, "viewer-fault")
				if !ok {
					continue
				}
				// Logged at Error because it is one: a viewer that threw rendered
				// something wrong or stopped rendering, and the page has no other way
				// to say so — its console cannot be opened in a release build.
				jlog.Error("[viewer-fault] %s: %s%s%s\n%s",
					fault.Source, fault.Message,
					labelled(" conv=", fault.ConvID),
					labelled(" detail=", fault.Detail),
					fault.Stack)

			case frameShellStart:
				shellReq, ok := unmarshalWS[ShellStartRequest](msgBytes, "shell-start")
				if !ok {
					continue
				}
				select {
				case shellStartChan <- shellReq:
				default:
					// Refused to the requester, as a rejected start is below, so its
					// shellStreaming settles rather than waiting on a shell that
					// never starts.
					jlog.Error("Realtime: shell-start channel full, refusing shellID=%s", shellReq.ShellID)
					client.Send(shellRefusedFrame(shellReq.ShellID, "Too many shells starting at once"))
				}

			case frameShellCancel:
				shellCancel, ok := unmarshalWS[ShellCancelRequest](msgBytes, "shell-cancel")
				if !ok {
					continue
				}
				select {
				case shellCancelChan <- shellCancel.ShellID:
				default:
				}

			case frameEngineBridge:
				s.viewerSendRawToAll(msgBytes)

			case frameViewerRelay:
				relay, ok := unmarshalWS[ViewerRelay](msgBytes, "viewer-relay")
				if !ok {
					continue
				}
				// `from` is the sending connection's own id rather than anything in
				// the message, so a relay always says truthfully who sent it.
				s.viewerSendToViewer(relay.To, viewerRelayFrame{Type: frameViewerRelay, From: client.ViewerID(), Payload: relay.Payload})

			case frameOneShotResult:
				res, ok := unmarshalWS[OneShotResult](msgBytes, "one-shot-result")
				if !ok {
					continue
				}
				s.oneShot.deliver(res)

			case frameAgentRunStart:
				req, ok := unmarshalWS[AgentRunStart](msgBytes, "agent-run-start")
				if !ok {
					continue
				}
				s.startAgentRun(req, client, client.ClientID())

			case frameAgentRunCancel:
				req, ok := unmarshalWS[AgentRunCancel](msgBytes, "agent-run-cancel")
				if !ok {
					continue
				}
				s.cancelAgentRun(req.RunID, client.ClientID())

			case frameAgentRunProgress:
				p, ok := unmarshalWS[agentRunProgressFrame](msgBytes, "agent-run-progress")
				if !ok {
					continue
				}
				s.forwardAgentRunProgress(p)

			case frameAgentRunResult:
				res, ok := unmarshalWS[agentRunResultFrame](msgBytes, "agent-run-result")
				if !ok {
					continue
				}
				s.finishAgentRun(res.RunID, res, false)

			case frameSessionChanged:
				// Every other client re-reads the session on this; the sender
				// wrote it and already holds what it wrote.
				s.broadcastToOthers(bareFrame{Type: frameSessionChanged}, client.ClientID())

			case frameSubscriptions:
				req, ok := unmarshalWS[SubscriptionsRequest](msgBytes, "subscriptions")
				if !ok {
					continue
				}
				if err := s.topicHub().subscribe(client.ClientID(), role, req.Topic, req.Keys); err != nil {
					jlog.Info("Realtime: refused subscriptions to %q from a %s client %s (%s): %v", req.Topic, role, client.ClientID(), client.ClientInfo().Origin, err)
				}

			case frameTermAttach, frameTermDetach, frameTermInput, frameTermResize, frameTermAck:
				s.handleTerminalFrame(client, frameType(generic.Type), msgBytes)

			case frameWorkerMessage:
				if s.workerManager == nil {
					continue
				}
				var wm worker.WorkerMessage
				if binaryWM != nil {
					wm = *binaryWM
				} else if wm, ok = unmarshalWS[worker.WorkerMessage](msgBytes, "worker-message"); !ok {
					continue
				}
				convID := wm.ConversationID
				sendCallback := func(msg []byte) {
					sendWorkerMessage(client, convID, msg)
				}
				if !s.workerManager.HandleMessageWithClient(wm.ConversationID, client.ClientID(), wm.WorkerMsgType, wm.Payload, sendCallback) {
					// The manager declined to create a worker for this id: it
					// is binned, or its folder is gone. No worker exists to
					// answer, so say so — a client that sent an init is waiting
					// on a "ready" that is never coming, and silence leaves it
					// on a spinner until its own timeout expires.
					if payload, err := json.Marshal(conversationGoneFrame()); err == nil {
						sendCallback(payload)
					}
				}

			}

		case shellID := <-shellCancelChan:
			if s.viewerCancelShell(shellID) {
				jlog.Info("Cancelled shell: %s", shellID)
			} else {
				// Not necessarily a bug (the shell may have completed just as the
				// cancel arrived), but never swallow it silently: a cancel that
				// misses a still-running shell orphans its process until timeout.
				jlog.Info("shell-cancel for %s matched no active shell (completed already, or tracking lost)", shellID)
			}

		case shellID := <-shellCompleteChan:
			// Diagnostic for the "tool stuck in running" wedge: pairs with the
			// shell-start line below (match on shellID) so a hung bash shows up as
			// a shell-start with no matching shell-complete.
			jlog.Debug("Shell complete: shellID=%s", shellID)
			s.viewerCompleteShell(shellID)

		case shellReq := <-shellStartChan:
			jlog.Debug("Shell start: shellID=%s", shellReq.ShellID)
			run, started := s.startShellRun(role, clientCtx, client, shellReq.ShellID, shellCompleteChan)
			if !started {
				jlog.Error("Shell start REJECTED (ID already in use): shellID=%s", shellReq.ShellID)
				// Route the rejection to the requester (not the viewer group) so
				// the engine's shellStreaming settles. Matches the
				// output-delivery path in processShellRequest.
				client.Send(shellRefusedFrame(shellReq.ShellID, "Shell ID already in use"))
				continue
			}
			// Numbered here, in the order the requests arrive: the run's own
			// goroutine can reach its start after a later request's has.
			go s.processShellRequest(ops.WithRunOrder(run.ctx), shellReq, run.to, run.complete)
		}
	}
}

// shellRun is a streaming command registered to run: the context it runs
// under, where its output goes, and what to call once it is over.
type shellRun struct {
	ctx      context.Context
	to       Sender
	complete func(shellID string)
}

// startShellRun registers a streaming command asked for by a client of the
// given role, or reports false when its id is already in use.
//
// A viewer's shell is that connection's: it ends with it (clientCtx), its
// output goes to it, and its completion is handed back to the connection's loop
// on completeHere. The engine's outlives the connection (see engineRecipient):
// the server's lifetime bounds it, its output follows the engine to whichever
// connection it has, and it records its own completion, since the loop that
// started it may be gone by then.
//
// Completion cancels the run's own context. The command is over by then, so
// nothing is left to see the cancel, and it reaches no other run: a later run
// under the same id has a context of its own. Without it the context outlives
// the command — the engine's, with the goroutine serverLifetimeContext starts,
// until the server exits.
func (s *Server) startShellRun(role ClientRole, clientCtx context.Context, client Sender, shellID string, completeHere chan<- string) (shellRun, bool) {
	run := shellRun{to: client}
	var (
		cancel  context.CancelFunc
		started bool
	)
	if role == ClientRoleEngine {
		run.ctx, cancel = s.serverLifetimeContext()
		started = s.viewerStartEngineShell(shellID, cancel)
		run.to = engineRecipient{s}
		run.complete = func(id string) {
			cancel()
			jlog.Debug("Shell complete: shellID=%s", id)
			s.viewerCompleteShell(id)
		}
	} else {
		run.ctx, cancel = context.WithCancel(clientCtx)
		started = s.viewerStartShell(shellID, cancel)
		run.complete = func(id string) {
			cancel()
			select {
			case completeHere <- id:
			default:
			}
		}
	}
	if !started {
		cancel()
		return shellRun{}, false
	}
	return run, true
}

// inboundFrameRoles is which client roles may send each inbound frame. It is
// the whole of the socket's authorization by role: runRealtimeClientLoop
// consults it before dispatch and drops a frame its sender's role may not send.
// A type with no entry is refused from everyone, and
// TestInboundFrameRoles_CoverTheVocabulary holds it to allInboundFrames.
//
//   - Heartbeats are per role: each proves something only its own realm can
//     (engine_liveness.go, link_liveness.go).
//   - viewer-fault is a viewer's render fault; the engine reports its own over
//     /api/client/report.
//   - shell-start / shell-cancel are the bash tool's streaming transport, open
//     to both roles. Their output goes back to the requester alone
//     (processShellRequest). The bash tool runs in the engine, but its code
//     (shell-streaming.js) is not engine-only — the browser suite drives it
//     from viewer lanes — and refusing a viewer would protect nothing: every
//     token-holding viewer can run the same command through /api/ops/call.
//   - engine-bridge and one-shot-result speak for the engine: a viewer
//     bridging would be impersonating it to every viewer, and a viewer answering
//     a run the engine was asked to make would be answering for it.
//   - viewer-relay is a viewer addressing a named viewer; the engine has
//     nothing to say to one viewer that engine-bridge does not already carry.
//   - session-changed follows a PUT /session, which the session model in either
//     realm makes, and carries nothing but "re-read it" to every client but the
//     one that wrote it.
//   - worker-message is how both realms talk to a conversation's worker.
//   - subscriptions names the keys of a topic a client wants pushed, and is
//     open to both roles here because each topic says which roles may hear it
//     (topics.go): the hub refuses the rest, as this table refuses a frame.
//   - agent-run-start / agent-run-cancel ask for and abandon an agent run,
//     which either realm may want (an engine plugin can call runAgent). Its
//     progress and result go back to the requester alone (agent_runs.go).
//   - agent-run-progress / agent-run-result speak for the engine carrying the
//     run out, as one-shot-result does.
//   - term-* are a person at a terminal: what they type, the size they see it
//     at, and how much of it they have drawn. The engine has nobody at one.
var inboundFrameRoles = map[frameType][]ClientRole{
	frameEngineHeartbeat:  {ClientRoleEngine},
	frameViewerHeartbeat:  {ClientRoleViewer},
	frameViewerFault:      {ClientRoleViewer},
	frameShellStart:       {ClientRoleViewer, ClientRoleEngine},
	frameShellCancel:      {ClientRoleViewer, ClientRoleEngine},
	frameEngineBridge:     {ClientRoleEngine},
	frameViewerRelay:      {ClientRoleViewer},
	frameOneShotResult:    {ClientRoleEngine},
	frameSessionChanged:   {ClientRoleViewer, ClientRoleEngine},
	frameWorkerMessage:    {ClientRoleViewer, ClientRoleEngine},
	frameSubscriptions:    {ClientRoleViewer, ClientRoleEngine},
	frameAgentRunStart:    {ClientRoleViewer, ClientRoleEngine},
	frameAgentRunCancel:   {ClientRoleViewer, ClientRoleEngine},
	frameAgentRunProgress: {ClientRoleEngine},
	frameAgentRunResult:   {ClientRoleEngine},
	frameTermAttach:       {ClientRoleViewer},
	frameTermDetach:       {ClientRoleViewer},
	frameTermInput:        {ClientRoleViewer},
	frameTermResize:       {ClientRoleViewer},
	frameTermAck:          {ClientRoleViewer},
}

// inboundFrameAllowed reports whether t is an inbound frame type at all, and
// whether a client in role may send it.
func inboundFrameAllowed(t frameType, role ClientRole) (known, allowed bool) {
	roles, known := inboundFrameRoles[t]
	return known, slices.Contains(roles, role)
}

// labelled prefixes a value with its label, or yields nothing at all when the
// value is empty. Keeps an optional field out of a log line entirely rather
// than leaving a bare "conv=" for a reader to wonder about.
func labelled(label, value string) string {
	if value == "" {
		return ""
	}
	return label + value
}

// conversationGoneFrame is the error a client is sent for a conversation the
// server declined to open: binned, or its folder gone.
func conversationGoneFrame() textFrame {
	m := msg.New("Couldn't open this conversation: the server no longer has it.")
	return textFrame{Type: frameError, Message: m.English(), Text: m}
}
