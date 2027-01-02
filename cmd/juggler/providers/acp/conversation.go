//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/providers/mcptool"
	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/jlog"
)

var errConversationClosed = errors.New("acp: conversation closed")

// conversation is the provider.Conversation for one Juggler dialogue. Each
// Juggler thread owns an independent ACP subprocess, transport, and session so
// distinct threads can submit concurrently without sharing agent history or
// inbound callback routing. A goroutine owns the thread map; each threadSession
// serialises its own Submit calls with a channel token.
type conversation struct {
	client *Client
	convID string
	// model is the value each thread's session selects in the agent's model
	// option: the spec's, until SwitchModel moves the conversation to another.
	model atomic.Pointer[string]

	ops  chan conversationOp
	done chan struct{}
}

var _ provider.ModelSwitcher = (*conversation)(nil)

// SwitchModel moves the conversation to another of its agent's models, which
// each thread's live session selects before its next prompt (submitTurn); a
// thread starting a session selects it at the handshake. Only a client that
// names its models this way can (Client.switchModel); for any other model it
// reports false and the cache opens a handle for it.
func (c *conversation) SwitchModel(model string) bool {
	if c.client.switchModel == nil {
		return false
	}
	value, ok := c.client.switchModel(model)
	if !ok {
		return false
	}
	c.model.Store(&value)
	return true
}

// wantedModel is the model the conversation's sessions select, "" to leave
// the agent on its own.
func (c *conversation) wantedModel() string {
	if m := c.model.Load(); m != nil {
		return *m
	}
	return c.client.spec.Model
}

type conversationOpKind int

const (
	conversationGetThread conversationOpKind = iota
	conversationCancelThread
	conversationCancelAll
	conversationCloseAll
)

type conversationOp struct {
	kind     conversationOpKind
	threadID string
	resp     chan *threadSession
	done     chan struct{}
}

// threadSession owns all mutable ACP state for one MessageRequest.ThreadID. The
// transport binds this value as its inboundHandler, making notification and
// request routing independent of every other thread.
type threadSession struct {
	conversation *conversation
	threadID     string

	initLock lock
	submit   chan struct{}
	sess     atomic.Pointer[session]
	turn     atomic.Pointer[turnState]
	// handshaking is the transport of a spawn still handshaking, which close
	// shuts so that a handshake the agent never answers cannot hold initLock,
	// and with it the conversation's actor, for good.
	handshaking atomic.Pointer[transport]
	// host is nil for an agent served no tools.
	host atomic.Pointer[toolHost]
	// open is nil unless a prompt waits on a tool. Needs the submit token.
	open *openPrompt
	// expiry ends open's hold after holdTimeout; nil when no hold is timed.
	expiry atomic.Pointer[time.Timer]
}

// stopExpiry stops timing the open prompt's hold.
func (t *threadSession) stopExpiry() {
	if timer := t.expiry.Swap(nil); timer != nil {
		timer.Stop()
	}
}

// turnState carries the callback and accumulators for one in-flight prompt.
// session/update notifications (arriving on the reader goroutine) feed it.
type turnState struct {
	// emitting serialises calls to cb: chunks stream from the reader goroutine
	// while a permission request, handled on its own, reports its decision. It
	// guards the fields down to resumed.
	emitting lock
	cb       provider.StructuredStreamCallback
	// ctx is the turn's own context, and asker the way it can put a question
	// to the user — nil for a turn nobody is watching (provider.UserAsker).
	ctx   context.Context
	asker provider.UserAsker
	// stopped reports that the user cancelled the turn.
	stopped atomic.Bool
	// resumed is non-nil during a hold, and closed when it ends. backlog holds
	// the chunks that arrive meanwhile.
	backlog []provider.StreamChunk
	resumed chan struct{}
	// asks counts the permission requests being answered, which a hold waits
	// out. answered is signalled as each ends.
	asks     int
	answered chan struct{}
	// discarded reports that nothing reads the turn any more: the prompt was
	// abandoned or the thread closed.
	discarded bool

	guard  lock
	output strings.Builder
	cbErr  error
	// used is the session's context fill as the agent last reported it, 0
	// until it reports one.
	used int
}

func newTurnState(cb provider.StructuredStreamCallback) *turnState {
	return &turnState{cb: cb, emitting: newLock(), guard: newLock(), answered: make(chan struct{}, 1)}
}

// emit hands one chunk of the agent's to the turn's callback, counting its
// text toward the output estimate.
func (ts *turnState) emit(chunk provider.StreamChunk) {
	if isOutputText(chunk.Type) {
		ts.appendOutput(chunk.Content)
	}
	if chunk.Type == provider.ContentBlockTypeUsage && chunk.Usage != nil {
		ts.guard.acquire()
		ts.used = chunk.Usage.InputTokens
		ts.guard.release()
	}
	ts.show(chunk)
}

func (ts *turnState) contextUsed() int {
	ts.guard.acquire()
	defer ts.guard.release()
	return ts.used
}

// show hands one chunk to the turn's callback and keeps the first error the
// callback returns.
func (ts *turnState) show(chunk provider.StreamChunk) {
	ts.emitting.acquire()
	_, err := ts.cb(chunk)
	ts.emitting.release()
	if err != nil {
		ts.setErr(err)
	}
}

// hold shows the calls take returns as tool_use blocks, then queues chunks
// until attach or discard. It returns nil, and holds nothing, when take has no
// calls or a permission request is being answered.
func (ts *turnState) hold(take func() []*parkedCall) []*parkedCall {
	ts.emitting.acquire()
	defer ts.emitting.release()
	// Returning the Submit would withdraw the question.
	if ts.asks > 0 {
		return nil
	}
	calls := take()
	if len(calls) == 0 {
		return nil
	}
	for _, c := range calls {
		if _, err := ts.cb(provider.StreamChunk{Type: provider.ContentBlockTypeToolUse, ToolUseID: c.id, ToolName: c.name, ToolInput: c.input}); err != nil {
			ts.setErr(err)
		}
	}
	ts.resumed = make(chan struct{})
	ts.cb = func(chunk provider.StreamChunk) (*provider.ToolResult, error) {
		ts.backlog = append(ts.backlog, chunk)
		return nil, nil
	}
	return calls
}

// restartOutput forgets the output counted so far.
func (ts *turnState) restartOutput() {
	ts.guard.acquire()
	defer ts.guard.release()
	ts.output.Reset()
}

// attach ends a hold, sending the queued and later chunks to cb.
func (ts *turnState) attach(ctx context.Context, cb provider.StructuredStreamCallback) {
	ts.emitting.acquire()
	defer ts.emitting.release()
	ts.ctx, ts.asker = ctx, provider.UserAskerFrom(ctx)
	ts.unhold(cb)
}

// discard ends a hold and drops the queued and later chunks.
func (ts *turnState) discard() {
	ts.emitting.acquire()
	defer ts.emitting.release()
	ts.asker, ts.discarded = nil, true
	ts.unhold(func(provider.StreamChunk) (*provider.ToolResult, error) { return nil, nil })
}

// stopHolding calls discard if the prompt is held.
func (ts *turnState) stopHolding() {
	ts.emitting.acquire()
	held := ts.resumed != nil
	ts.emitting.release()
	if held {
		ts.discard()
	}
}

// unhold makes cb the callback and ends any hold. The caller holds emitting.
func (ts *turnState) unhold(cb provider.StructuredStreamCallback) {
	ts.cb = cb
	for _, chunk := range ts.backlog {
		if _, err := cb(chunk); err != nil {
			ts.setErr(err)
		}
	}
	ts.backlog = nil
	if ts.resumed != nil {
		close(ts.resumed)
		ts.resumed = nil
	}
}

// startAsk returns the turn's context and asker for a permission request, and
// keeps the prompt from being held until endAsk. It blocks while the prompt is
// held. ok is false, and nothing is to be ended, if the user stopped the turn
// or it was discarded: ACP has a request left pending then answered
// "cancelled".
func (ts *turnState) startAsk() (ctx context.Context, asker provider.UserAsker, ok bool) {
	for {
		ts.emitting.acquire()
		resumed := ts.resumed
		if ts.discarded || ts.stopped.Load() {
			ts.emitting.release()
			return nil, nil, false
		}
		if resumed == nil {
			ts.asks++
			ctx, asker := ts.ctx, ts.asker
			ts.emitting.release()
			return ctx, asker, true
		}
		ts.emitting.release()
		<-resumed
	}
}

// endAsk ends what startAsk began.
func (ts *turnState) endAsk() {
	ts.emitting.acquire()
	ts.asks--
	ts.emitting.release()
	select {
	case ts.answered <- struct{}{}:
	default: // already signalled
	}
}

func newConversation(client *Client, convID string) *conversation {
	c := &conversation{
		client: client,
		convID: convID,
		ops:    make(chan conversationOp),
		done:   make(chan struct{}),
	}
	go c.run()
	return c
}

func newThreadSession(c *conversation, threadID string) *threadSession {
	t := &threadSession{
		conversation: c,
		threadID:     threadID,
		initLock:     newLock(),
		submit:       make(chan struct{}, 1),
	}
	t.submit <- struct{}{}
	return t
}

func (c *conversation) run() {
	threads := make(map[string]*threadSession)
	for {
		op := <-c.ops
		switch op.kind {
		case conversationGetThread:
			t := threads[op.threadID]
			if t == nil {
				t = newThreadSession(c, op.threadID)
				threads[op.threadID] = t
			}
			op.resp <- t
		case conversationCancelThread:
			if t := threads[op.threadID]; t != nil {
				t.cancel()
			}
			op.done <- struct{}{}
		case conversationCancelAll:
			for _, t := range threads {
				t.cancel()
			}
			op.done <- struct{}{}
		case conversationCloseAll:
			for _, t := range threads {
				t.close()
			}
			op.done <- struct{}{}
			close(c.done)
			return
		}
	}
}

func (c *conversation) thread(threadID string) *threadSession {
	resp := make(chan *threadSession, 1)
	select {
	case c.ops <- conversationOp{kind: conversationGetThread, threadID: threadID, resp: resp}:
		return <-resp
	case <-c.done:
		return nil
	}
}

func (ts *turnState) appendOutput(s string) {
	ts.guard.acquire()
	ts.output.WriteString(s)
	ts.guard.release()
}

func (ts *turnState) outputString() string {
	ts.guard.acquire()
	defer ts.guard.release()
	return ts.output.String()
}

func (ts *turnState) setErr(err error) {
	ts.guard.acquire()
	if ts.cbErr == nil {
		ts.cbErr = err
	}
	ts.guard.release()
}

func (ts *turnState) err() error {
	ts.guard.acquire()
	defer ts.guard.release()
	return ts.cbErr
}

// Submit drives one ACP turn on req.ThreadID. Different thread sessions run
// independently; the per-thread token keeps prompts on one ACP session ordered.
func (c *conversation) Submit(ctx context.Context, req provider.MessageRequest, callback provider.StructuredStreamCallback) (*provider.StreamResult, error) {
	msg, ok := latestUserMessage(req.Messages)
	if !ok {
		return nil, errors.New("acp: no user message to send")
	}
	t := c.thread(req.ThreadID)
	if t == nil {
		return nil, errConversationClosed
	}
	return t.submitTurn(ctx, msg, req, callback)
}

// submitTurn resumes the waiting prompt if req has its tool results, and
// otherwise prompts the agent with msg.
func (t *threadSession) submitTurn(ctx context.Context, msg provider.Message, req provider.MessageRequest, callback provider.StructuredStreamCallback) (*provider.StreamResult, error) {
	select {
	case <-t.submit:
		defer func() { t.submit <- struct{}{} }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	if p := t.open; p != nil {
		host := t.host.Load()
		results, spoke := p.toolResults(req.Messages)
		// A result for a caller that gave up is reported in a new prompt, and
		// cancelling this one keeps a retry from running the tool again.
		if len(results) == len(p.waiting) && !spoke && !p.ts.stopped.Load() && !p.finished() && !host.abandoned(p.waiting) {
			if err := host.publish(req.Tools); err != nil {
				return nil, err
			}
			t.open = nil
			t.stopExpiry()
			p.ts.attach(ctx, callback)
			for id, m := range results {
				host.answer(id, mcptool.Result(m.Content, m.Parts, m.IsError))
			}
			return t.drive(ctx, p, host)
		}
		// What the agent said while held is shown before the prompt is dropped.
		if p.finished() {
			p.ts.attach(ctx, callback)
		}
		// Neutral: what ends the turn here need not be the user's doing.
		t.abandon(p, host, "Juggler ended this turn before answering the call.")
		// The agent never read these results, so the next prompt reports them.
		// With nothing newly said, msg is an earlier message: send them alone.
		if owed := p.outcomes(results); owed != "" {
			if spoke {
				msg.Content = owed + "\nSent since then:\n" + msg.Content
			} else {
				msg = provider.Message{Type: "user", Content: owed}
			}
		}
	}

	sess, err := t.ensureSession(ctx, req)
	if err != nil {
		return nil, err
	}
	host := t.host.Load()
	if host != nil {
		if err := host.publish(req.Tools); err != nil {
			return nil, err
		}
		host.release("That tool call is no longer wanted.")
	}
	spec := t.conversation.client.spec

	if err := sess.moveToModel(ctx, t.conversation.wantedModel()); err != nil {
		return nil, t.failed(sess, spec, err)
	}
	if err := sess.applyThinkingLevel(ctx, req.ThinkingLevel); err != nil {
		return nil, t.failed(sess, spec, err)
	}

	ts := newTurnState(callback)
	ts.ctx, ts.asker = ctx, provider.UserAskerFrom(ctx)
	t.turn.Store(ts)

	// A prompt that can pause must outlive this Submit.
	promptCtx := ctx
	if host != nil {
		promptCtx = context.WithoutCancel(ctx)
	}
	if sess.preamble != "" {
		msg.Content = "Instructions from Juggler, the application the user is working in:\n\n" + sess.preamble + "\n\nThe user's message:\n" + msg.Content
	}
	return t.drive(ctx, sendPrompt(promptCtx, sess, ts, msg), host)
}

// turnResult is what a finished turn reports. The agent's own figures are used
// where it reports them, and estimates only where it does not.
//
// A turn is however many model calls the agent's loop makes, against history
// the agent keeps, so no one call's prompt stands for it. InputTokens is the
// session's context fill after the last call instead (usage_update's used).
// That is what the context meter is for, and the next turn builds on it. With
// no reading the estimate covers only the prompt sent, the newest user message,
// and is marked approximate so nothing anchors on it.
func turnResult(pr promptResult, ts *turnState, promptText string) *provider.StreamResult {
	res := &provider.StreamResult{
		// ACP spells its stop reasons the way provider.StopReason does, so the
		// agent's value carries across as itself; the ones with no constant
		// there ("max_turn_requests") reach the turn loop as themselves.
		StopReason:             provider.StopReason(pr.StopReason),
		InputTokens:            provider.EstimateTokens(promptText),
		InputTokensApproximate: true,
		OutputTokens:           provider.EstimateTokens(ts.outputString()),
	}
	if used := ts.contextUsed(); used > 0 {
		res.InputTokens, res.InputTokensApproximate = used, false
	}
	if pr.Usage != nil && pr.Usage.OutputTokens > 0 {
		res.OutputTokens = pr.Usage.OutputTokens
	}
	return res
}

func (c *conversation) Subscribe(sink provider.TurnSink) {}

func (c *conversation) CacheTTL() time.Duration { return 0 }

// Cancel cooperatively interrupts one thread, or every existing thread for
// provider.CancelAllThreads, while preserving each live ACP session.
func (c *conversation) Cancel(threadItemID string) {
	done := make(chan struct{}, 1)
	kind := conversationCancelThread
	if threadItemID == provider.CancelAllThreads {
		kind = conversationCancelAll
	}
	select {
	case c.ops <- conversationOp{kind: kind, threadID: threadItemID, done: done}:
		<-done
	case <-c.done:
	}
}

// Close releases every thread's subprocess and transport. It is idempotent; the
// handle is terminal after the first call.
func (c *conversation) Close() error {
	done := make(chan struct{}, 1)
	select {
	case c.ops <- conversationOp{kind: conversationCloseAll, done: done}:
		<-done
	case <-c.done:
	}
	return nil
}

func (t *threadSession) cancel() {
	sess := t.sess.Load()
	if sess == nil || sess.sessionID == "" {
		return
	}
	if err := sess.rpc.notify("session/cancel", cancelParams{SessionID: sess.sessionID}); err != nil {
		jlog.Debug("[acp] session/cancel: %v", err)
	}
	ts := t.turn.Load()
	if ts != nil {
		ts.stopped.Store(true)
	}
	// A prompt waiting on a tool ends only once its calls are answered.
	if host := t.host.Load(); host != nil {
		host.release("The user stopped this turn.")
	}
	if ts != nil {
		ts.stopHolding()
	}
}

func (t *threadSession) close() {
	if tr := t.handshaking.Load(); tr != nil {
		tr.close()
	}
	t.stopExpiry()
	t.initLock.acquire()
	sess := t.sess.Swap(nil)
	if host := t.host.Swap(nil); host != nil {
		host.close()
	}
	if ts := t.turn.Load(); ts != nil {
		ts.stopHolding()
	}
	t.initLock.release()
	if sess == nil {
		return
	}
	if sess.sessionID != "" {
		_ = sess.rpc.notify("session/cancel", cancelParams{SessionID: sess.sessionID})
	}
	sess.rpc.close()
}

// ensureSession lazily spawns and handshakes this thread's agent, or replaces a
// transport dropped after a crash. A command with ToolOverrides is given req's
// tools and instructions.
func (t *threadSession) ensureSession(ctx context.Context, req provider.MessageRequest) (*session, error) {
	if s := t.sess.Load(); s != nil && !s.rpc.closed() {
		return s, nil
	}
	t.initLock.acquire()
	defer t.initLock.release()
	if s := t.sess.Load(); s != nil && !s.rpc.closed() {
		return s, nil
	}

	c := t.conversation
	spec := c.client.spec
	spec.Model = c.wantedModel()
	if spec.Command == nil {
		return nil, errors.New("acp: no agent to run")
	}
	agent, err := spec.Command()
	if err != nil {
		return nil, err
	}
	if err := agent.ToolOverrides.check(); err != nil {
		return nil, err
	}
	if agent.ToolOverrides != nil {
		host := t.host.Load()
		if host == nil {
			if host, err = newToolHost(); err != nil {
				return nil, err
			}
			t.host.Store(host)
		}
		host.overrides = agent.ToolOverrides
		// Published before the handshake, which may list the tools.
		if err := host.publish(req.Tools); err != nil {
			return nil, err
		}
		spec.toolSocket, spec.toolToken, agent.toolFile = host.socket, host.token, host.file
		spec.instructions = instructions(req)
	}
	proc, err := spawnAgent(ctx, c.client.workingDir, agent)
	if err != nil {
		return nil, err
	}
	tr := newTransport(proc.stdin, proc.stdout, proc.kill, proc.reap)
	tr.start(t)
	t.handshaking.Store(tr)
	defer t.handshaking.Store(nil)

	// A thread's session outlives the process: the agent keeps it, and the
	// conversation's folder keeps its id, so a restarted Juggler carries on
	// the agent's own history of the thread instead of starting it blank.
	key := sessionKey{Provider: spec.Provider, Agent: spec.Agent, WorkingDir: c.client.workingDir}
	stored := storedSession(c.client.projectRoot, c.convID, t.threadID, key)
	s, resumed, err := handshake(ctx, tr, spec, c.client.workingDir, stored)
	if err != nil {
		tr.close()
		return nil, err
	}
	if err := s.applyPresets(ctx, s.presets(agent.Options, spec.Model != "")); err != nil {
		tr.close()
		return nil, err
	}
	if !resumed {
		s.remember = func() { storeSession(c.client.projectRoot, c.convID, t.threadID, key, s.sessionID) }
		// A session still owed its preamble is not one to carry on.
		if s.preamble == "" {
			s.delivered()
		}
	}
	t.sess.Store(s)
	if spec.SessionOptions != nil {
		spec.SessionOptions(s.info())
	}
	return s, nil
}

func (t *threadSession) dropSession(s *session) {
	if t.sess.CompareAndSwap(s, nil) {
		s.rpc.close()
	}
}

// handleNotification runs inline on this thread's transport reader, preserving
// update order while making cross-thread callback crossover impossible.
func (t *threadSession) handleNotification(method string, params json.RawMessage) {
	if method != "session/update" {
		return
	}
	var p sessionUpdateParams
	if err := json.Unmarshal(params, &p); err != nil {
		jlog.Debug("[acp] session/update: decode: %v", err)
		return
	}
	if p.Update.SessionUpdate == updConfigOption {
		// The agent changed an option itself; keep what the session's options
		// stand at, so a turn's next set compares against the truth.
		if s := t.sess.Load(); s != nil && p.Update.ConfigOptions != nil {
			s.setOptions(p.Update.ConfigOptions)
		}
		return
	}
	if p.Update.SessionUpdate == updUsage && p.Update.Size > 0 {
		// The window the agent reports for the model the session runs on.
		if s, spec := t.sess.Load(), t.conversation.client.spec; s != nil && spec.ContextWindow != nil {
			if model, ok := findOption(s.options(), categoryModel); ok && model.current() != "" {
				spec.ContextWindow(model.current(), p.Update.Size)
			}
		}
	}
	ts := t.turn.Load()
	if ts == nil {
		return
	}
	chunk, ok := toStreamChunk(p.Update)
	if !ok {
		return
	}
	ts.emit(chunk)
}

func (t *threadSession) handleRequest(id json.RawMessage, method string, params json.RawMessage) {
	sess := t.sess.Load()
	if sess == nil {
		return
	}
	switch method {
	case "session/request_permission":
		t.handlePermission(sess, id, params)
	default:
		if err := sess.rpc.respondError(id, rpcCodeMethodNotFound, "method not supported (MVP): "+method); err != nil {
			jlog.Debug("[acp] respondError %s: %v", method, err)
		}
	}
}

func (t *threadSession) handlePermission(sess *session, id json.RawMessage, params json.RawMessage) {
	var p requestPermissionParams
	if err := json.Unmarshal(params, &p); err != nil {
		_ = sess.rpc.respondError(id, rpcCodeInvalidParams, "invalid session/request_permission params")
		return
	}
	spec := t.conversation.client.spec
	req := PermissionRequest{ToolCall: p.ToolCall, Options: p.Options}
	outcome, served := allowServedCall(t.host.Load(), p)
	var asking turnState
	live := true
	// A served call needs nobody: asking blocks while the turn is held.
	if ts := t.turn.Load(); ts != nil && !served {
		if asking.ctx, asking.asker, live = ts.startAsk(); live {
			defer ts.endAsk()
		}
	}
	if served {
		jlog.Debug("[acp] permission for %q: a served tool, allowed once", permissionSubject(p.ToolCall))
	} else if !live {
		jlog.Debug("[acp] permission for %q: the turn ended first, cancelled", permissionSubject(p.ToolCall))
		outcome = PermissionOutcome{}
	} else if asking.asker != nil {
		// A user is watching: Juggler's rules answer what they rule on, and
		// the rest is the user's, shown in the thread and recorded there with
		// the answer.
		var answer provider.AskAnswer
		outcome, answer = askUser(&asking, spec, req)
		if answer.ByRules {
			t.reportRuling(permissionSubject(p.ToolCall), granted(outcome, p.Options), answer.Reason)
		}
	} else {
		approver := spec.Approver
		if approver == nil {
			approver = DeclineAll
		}
		outcome = approver.Approve(req)
		t.reportPermission(permissionSubject(p.ToolCall), granted(outcome, p.Options))
	}
	var resp permissionResponse
	if outcome.Selected {
		resp = permissionResponse{Outcome: permissionOutcomeWire{Outcome: "selected", OptionID: outcome.OptionID}}
	} else {
		resp = permissionResponse{Outcome: permissionOutcomeWire{Outcome: "cancelled"}}
	}
	if err := sess.rpc.respond(id, resp); err != nil {
		jlog.Debug("[acp] session/request_permission respond: %v", err)
	}
}

// reportPermission shows a permission decision the user was not asked about:
// an activity line as it happens, and, for a decline, a line in the reply
// itself, which outlasts the turn — the agent's answer may stop short because
// of it, and the reader should not have to guess why. The agent never reads
// that line back: an ACP turn sends the agent only the newest user message.
func (t *threadSession) reportPermission(subject string, allowed bool) {
	jlog.Info("[acp] permission for %q %s", subject, map[bool]string{true: "approved", false: "declined"}[allowed])
	ts := t.turn.Load()
	if ts == nil {
		return
	}
	if allowed {
		ts.show(provider.StreamChunk{Type: provider.ContentBlockTypeActivity, Content: "✓ Approved automatically: " + subject})
		return
	}
	ts.show(provider.StreamChunk{Type: provider.ContentBlockTypeActivity, Content: "✗ Declined: " + subject})
	ts.show(provider.StreamChunk{Type: provider.ContentBlockTypeText, Content: "\n\n> Juggler declined the agent's request to run **" + subject +
		"**: this request had no one to ask, so Juggler declines whatever the agent asks permission for.\n\n"})
}

// reportRuling shows how Juggler's rules answered a request the user was not
// asked about: an activity line as it happens, and, for a refusal, a line in
// the reply with the rules' reason, which outlasts the turn.
func (t *threadSession) reportRuling(subject string, allowed bool, reason string) {
	jlog.Info("[acp] permission for %q %s by Juggler's rules", subject, map[bool]string{true: "allowed", false: "refused"}[allowed])
	ts := t.turn.Load()
	if ts == nil {
		return
	}
	if allowed {
		ts.show(provider.StreamChunk{Type: provider.ContentBlockTypeActivity, Content: "✓ Allowed by your rules: " + subject})
		return
	}
	ts.show(provider.StreamChunk{Type: provider.ContentBlockTypeActivity, Content: "✗ Refused by your rules: " + subject})
	why := strings.TrimSpace(reason)
	if why == "" {
		why = "your rules refuse it."
	}
	ts.show(provider.StreamChunk{Type: provider.ContentBlockTypeText, Content: "\n\n> Juggler refused the agent's request to run **" + subject + "**: " + why + "\n\n"})
}

// failed is the error a turn reports for err: the agent's refusal to serve an
// unauthenticated user as a sign-in problem, and a transport that went away
// dropped, so the next turn spawns afresh.
func (t *threadSession) failed(sess *session, spec AgentSpec, err error) error {
	if errors.Is(err, errTransportClosed) {
		t.dropSession(sess)
	}
	return classify(spec, sess.authMethods, err)
}

// instructions returns req's system prompt and context items as one text, or ""
// if it has neither.
func instructions(req provider.MessageRequest) string {
	parts := []string{req.SystemPrompt}
	for _, m := range req.Messages {
		if m.Type == "context-item" || m.Type == "context-item-updated" {
			parts = append(parts, m.Content)
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}

// latestUserMessage joins the user messages, system reminders and guidance
// since the agent's last reply into one. With nothing new, it takes the newest
// ones before that reply.
func latestUserMessage(msgs []provider.Message) (provider.Message, bool) {
	var msg provider.Message
	found := false
	for _, m := range slices.Backward(msgs) {
		if found && provider.MessageTypeToRole(m.Type) == "assistant" {
			break
		}
		if !worthSending(m) {
			continue
		}
		if found {
			m.Content = strings.TrimSpace(m.Content + "\n\n" + msg.Content)
			m.Parts = append(slices.Clip(m.Parts), msg.Parts...)
		}
		msg, found = m, true
	}
	return msg, found
}

// saidToAgent reports whether a message of type kind is something said to the
// agent, and so is sent to it.
func saidToAgent(kind string) bool {
	// Context items and tool results also have the user role, but are not.
	return kind == "user" || kind == "system-reminder" || kind == "guidance"
}

// worthSending reports whether m is said to the agent and has something in it.
func worthSending(m provider.Message) bool {
	return saidToAgent(m.Type) && (strings.TrimSpace(m.Content) != "" || len(m.Parts) > 0)
}

// imageWithheldNote tells a text-only agent that the user attached images it
// is not being sent, so its answer does not read as though it saw them.
const imageWithheldNote = "[The user attached %d image(s), which this agent cannot be sent.]"

// promptBlocks is the prompt a user message becomes: its text, then each
// image, when the agent said it takes images. Other attachments, and images
// for an agent that does not take them, stay behind, with a note saying so.
func promptBlocks(m provider.Message, images bool) []contentBlock {
	var blocks []contentBlock
	if strings.TrimSpace(m.Content) != "" {
		blocks = append(blocks, contentBlock{Type: "text", Text: m.Content})
	}
	withheld := 0
	for _, part := range m.Parts {
		if part.Type != provider.MediaTypeImage || len(part.Data) == 0 {
			continue
		}
		if !images {
			withheld++
			continue
		}
		blocks = append(blocks, contentBlock{Type: "image", MimeType: part.Mime, Data: base64.StdEncoding.EncodeToString(part.Data)})
	}
	if withheld > 0 {
		blocks = append(blocks, contentBlock{Type: "text", Text: fmt.Sprintf(imageWithheldNote, withheld)})
	}
	return blocks
}

// pickModel selects model in the session's model option, failing when the
// agent does not list it.
func (s *session) pickModel(ctx context.Context, model string) error {
	offered, err := s.setOption(ctx, categoryModel, model)
	if err == nil && !offered {
		err = fmt.Errorf("acp: the agent does not offer the model %q; choose another in the model picker", model)
	}
	return err
}

// moveToModel puts a live session on model when the conversation was moved to
// it after the session began (SwitchModel), and adopts the reasoning level the
// agent picks for it. Nothing is sent for "", for a session already on model,
// or for an agent with no model option.
func (s *session) moveToModel(ctx context.Context, model string) error {
	opt, ok := findOption(s.options(), categoryModel)
	if !ok || model == "" || opt.current() == model {
		return nil
	}
	if err := s.pickModel(ctx, model); err != nil {
		return err
	}
	s.adoptThoughtDefault()
	return nil
}

// applyThinkingLevel selects the turn's reasoning level in the agent's
// thought-level option before the prompt: the level asked for, or, when the
// turn asks for none, the one the agent chose for the model itself. A level
// the agent does not offer is left alone, as every provider ignores a level it
// does not recognise.
func (s *session) applyThinkingLevel(ctx context.Context, level string) error {
	if level == "" {
		level = s.thoughtDefault
	}
	if level == "" {
		return nil
	}
	_, err := s.setOption(ctx, categoryThoughtLevel, level)
	return err
}
