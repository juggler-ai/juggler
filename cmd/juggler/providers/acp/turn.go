//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/jlog"
)

// abandonTimeout is how long an agent has to end a cancelled prompt before its
// process is given up.
const abandonTimeout = 10 * time.Second

// holdTimeout is how long a prompt waits for the results of its calls.
var holdTimeout = time.Hour // a variable, so tests can shorten it

// openPrompt is a session/prompt in flight. It may span several Submits.
type openPrompt struct {
	sess *session
	ts   *turnState
	// text is the prompt's, for the token estimate.
	text string
	// waiting are the calls handed to Juggler and not yet answered.
	waiting []*parkedCall
	// pauses counts the times it has handed calls over. Needs the submit token.
	pauses int

	done chan struct{} // closed once raw and err are set
	raw  json.RawMessage
	err  error
}

// sendPrompt sends msg to sess. ctx bounds the prompt itself.
func sendPrompt(ctx context.Context, sess *session, ts *turnState, msg provider.Message) *openPrompt {
	p := &openPrompt{sess: sess, ts: ts, text: msg.Content, done: make(chan struct{})}
	blocks := promptBlocks(msg, sess.images)
	go func() {
		defer close(p.done)
		p.raw, p.err = sess.rpc.call(ctx, "session/prompt", promptParams{SessionID: sess.sessionID, Prompt: blocks})
	}()
	return p
}

func (p *openPrompt) finished() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

// toolResults returns the results in msgs for the calls p waits on. spoke
// reports that something to send the agent follows them.
func (p *openPrompt) toolResults(msgs []provider.Message) (results map[string]provider.Message, spoke bool) {
	results = make(map[string]provider.Message, len(p.waiting))
	for _, m := range msgs {
		switch {
		case m.Type == "tool-result" && slices.ContainsFunc(p.waiting, func(c *parkedCall) bool { return c.id == m.ToolUseID }):
			results[m.ToolUseID] = m
		case saidToAgent(m.Type) && len(results) > 0:
			spoke = true
		}
	}
	return results, spoke
}

// outcomes returns text for the next prompt that reports results, or "" if
// there are none.
func (p *openPrompt) outcomes(results map[string]provider.Message) string {
	// Answering the calls themselves would race the cancel.
	var b strings.Builder
	for _, c := range p.waiting {
		m, ok := results[c.id]
		if !ok {
			continue
		}
		verdict := "returned"
		if m.IsError {
			verdict = "failed"
		}
		input, _ := json.Marshal(c.input) // decoded from JSON, so it encodes
		fmt.Fprintf(&b, "\n%s %s %s:\n%s\n", c.name, input, verdict, m.Content)
	}
	if b.Len() == 0 {
		return ""
	}
	return "Your last turn ended before you could read these tool results.\n" + b.String()
}

// resultReply converts a tool-result message to MCP content.
func resultReply(m provider.Message) bridgeReply {
	reply := textReply(m.Content, m.IsError)
	for _, part := range m.Parts {
		if part.Type == provider.MediaTypeImage && len(part.Data) > 0 {
			reply.Content = append(reply.Content, map[string]any{
				"type": "image", "mimeType": part.Mime, "data": base64.StdEncoding.EncodeToString(part.Data),
			})
		}
	}
	return reply
}

// drive blocks until p ends or calls a tool. A nil host serves no tools.
func (t *threadSession) drive(ctx context.Context, p *openPrompt, host *toolHost) (*provider.StreamResult, error) {
	// Both stay nil, and so never ready, with no host: a prompt that cannot
	// pause is bounded by ctx itself (sendPrompt).
	var arrived, stopped <-chan struct{}
	if host != nil {
		arrived, stopped = host.arrived, ctx.Done()
	}
	for {
		// Calls first: a prompt cannot have ended while one is unanswered
		// unless the agent gave up on it.
		if host != nil && !p.finished() {
			if calls := p.ts.hold(host.take); calls != nil {
				return t.pause(p, calls)
			}
		}
		select {
		case <-arrived:
		case <-p.ts.answered:
		case <-p.done:
			return t.finish(p, host)
		case <-stopped:
			t.abandon(p, host, stoppedText)
			return nil, ctx.Err()
		}
	}
}

// pause leaves p, held for calls, open for their results.
func (t *threadSession) pause(p *openPrompt, calls []*parkedCall) (*provider.StreamResult, error) {
	p.waiting = calls
	// An agent that calls a tool has read its prompt.
	p.sess.delivered()
	if err := p.ts.err(); err != nil {
		t.abandon(p, t.host.Load(), stoppedText)
		return nil, err
	}
	res := turnResult(promptResult{StopReason: string(provider.StopReasonToolUse)}, p.ts, p.text)
	p.ts.restartOutput()
	t.open = p
	p.pauses++
	pause := p.pauses
	time.AfterFunc(holdTimeout, func() { t.expire(p, pause) })
	return res, nil
}

// expire abandons p if it still waits on the calls of the given pause. p stays
// open, so the next Submit reports any results it brings.
func (t *threadSession) expire(p *openPrompt, pause int) {
	<-t.submit
	defer func() { t.submit <- struct{}{} }()
	if t.open != p || p.pauses != pause {
		return
	}
	jlog.Info("[acp] no tool results after %s; cancelling the prompt", holdTimeout)
	t.abandon(p, t.host.Load(), "Juggler stopped waiting for this tool call.")
	t.open = p
}

// finish reports the prompt that ended.
func (t *threadSession) finish(p *openPrompt, host *toolHost) (*provider.StreamResult, error) {
	t.open = nil
	t.turn.CompareAndSwap(p.ts, nil)
	if host != nil {
		host.release("The turn ended before the tool ran.")
	}
	spec := t.conversation.client.spec
	if p.err != nil {
		return nil, t.failed(p.sess, spec, p.err)
	}
	p.sess.delivered()
	if err := p.ts.err(); err != nil {
		return nil, err
	}
	if spec.SignedIn != nil {
		spec.SignedIn()
	}
	var pr promptResult
	if err := json.Unmarshal(p.raw, &pr); err != nil {
		jlog.Debug("[acp] session/prompt: decode result: %v", err)
	}
	return turnResult(pr, p.ts, p.text), nil
}

// stoppedText answers the calls of a prompt the user stopped.
const stoppedText = "The user stopped this turn."

// abandon cancels p, answers its calls with the error text reason, and blocks
// until it ends, dropping the session after abandonTimeout.
func (t *threadSession) abandon(p *openPrompt, host *toolHost, reason string) {
	t.open = nil
	p.ts.discard()
	t.turn.CompareAndSwap(p.ts, nil)
	if !p.finished() {
		if err := p.sess.rpc.notify("session/cancel", cancelParams{SessionID: p.sess.sessionID}); err != nil {
			jlog.Debug("[acp] session/cancel: %v", err)
		}
	}
	if host != nil {
		host.release(reason)
	}
	select {
	case <-p.done:
	case <-time.After(abandonTimeout):
		jlog.Info("[acp] agent did not end a cancelled prompt; dropping its process")
		t.dropSession(p.sess)
	}
}
