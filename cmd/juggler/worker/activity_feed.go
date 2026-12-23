//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"slices"
	"strings"
	"time"

	ycrdt "github.com/skyterra/y-crdt"
)

// The activity feed: what a conversation's runs are doing, as transitions a
// listener can play (ambient activity sounds, web/js/services/sonic/). It is
// worked out where attention is (refreshAttention), by comparing one look at
// the doc with the last, because that is where every fact it needs ends up:
// the runs' statuses and token counts in processingState, and the tool calls'
// states and results — which the engine writes into the doc and never reports
// to the worker directly. A transition seen this way is seen once, whichever of
// the two dispatch paths (tryReconcile) ran the thread.
//
// What comes out is metadata only: a tool's name, never its input. A call's
// `sig` says "the same call again" through an HMAC under a key that lives and
// dies with the process (activitySignature).
//
// The first look at a conversation is a seed: its deltas describe what is
// already going on, and a listener takes them up silently.

// How a run ended, as the run itself noted it (activityHints).
const (
	activityOutcomeCancelled = "cancelled"
	activityOutcomePaused    = "paused"
)

const (
	// activityFlowGap is the least time between two flow deltas of one thread.
	activityFlowGap = 250 * time.Millisecond
	// activityFlowRefresh is the longest a thread whose tokens still grow goes
	// without a flow delta, so a steady stream is never mistaken for a stall.
	activityFlowRefresh = 3 * time.Second
	// activityFlowChange is the relative change in rate worth a flow delta.
	activityFlowChange = 0.1
)

// ActivityDelta is one transition of a conversation's activity: the wire shape
// of the activity topic's events (see the activity model in
// web/js/services/sonic/activity-model.js, which they feed).
//
// E is one of thread.start (Parent: the enclosing thread, "" the root),
// thread.end, phase (V: preparing, thinking, streaming, tools, compacting,
// idle), flow (TPS), retry (Backoff seconds, when known), tool.start (ID, Tool,
// Sig), tool.end (ID, Tool, Fail or Cancelled), waiting (ID, Kind: question or
// approval — a pending call no strategy reviewer is deciding), waiting.clear
// (ID), or turn (Result: done, failed, cancelled);
// the index adds conv.end when a conversation is removed.
type ActivityDelta struct {
	T         int64   `json:"t"`
	Conv      string  `json:"conv"`
	Thread    string  `json:"thread,omitempty"`
	E         string  `json:"e"`
	V         string  `json:"v,omitempty"`
	TPS       float64 `json:"tps,omitempty"`
	ID        string  `json:"id,omitempty"`
	Tool      string  `json:"tool,omitempty"`
	Sig       string  `json:"sig,omitempty"`
	Fail      bool    `json:"fail,omitempty"`
	Cancelled bool    `json:"cancelled,omitempty"`
	Kind      string  `json:"kind,omitempty"`
	Backoff   float64 `json:"backoff,omitempty"`
	Result    string  `json:"result,omitempty"`
	Parent    string  `json:"parent,omitempty"`
}

// activitySigKey keys activitySignature. Random per process, so a signature
// means nothing outside the server that made it.
var activitySigKey = func() []byte {
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	return key
}()

// activitySignature is an opaque signature of a tool call: equal for the same
// tool called with the same input, however its JSON is spelt (key order,
// spacing, surrounding whitespace in a string), and saying nothing about
// either.
func activitySignature(name string, input json.RawMessage) string {
	var v any
	canonical := strings.TrimSpace(string(input))
	if json.Unmarshal(input, &v) == nil {
		if b, err := json.Marshal(trimStrings(v)); err == nil {
			canonical = string(b)
		}
	}
	mac := hmac.New(sha256.New, activitySigKey)
	mac.Write([]byte(name))
	mac.Write([]byte{0})
	mac.Write([]byte(canonical))
	return hex.EncodeToString(mac.Sum(nil)[:6])
}

// trimStrings is v with every string in it trimmed of surrounding space.
func trimStrings(v any) any {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case []any:
		for i := range x {
			x[i] = trimStrings(x[i])
		}
	case map[string]any:
		for k := range x {
			x[k] = trimStrings(x[k])
		}
	}
	return v
}

// activityThreadObs is what one look saw of a thread with a run entry, or a
// thread item ("" is the root).
type activityThreadObs struct {
	// parent is the enclosing thread ("" the root).
	parent string
	// status is the run's own status; "" with no run entry.
	status       processingStatus
	outputTokens int
	// thinking is whether the thread's last item is a thinking block.
	thinking bool
	// lastError is whether the thread's last item is an error.
	lastError bool
	// runStatus is a sub-thread's stored run outcome (run_records.go).
	runStatus string
	// outcome and retryUntil are the run's own notes (activityHints).
	outcome    string
	retryUntil int64
	// turns is the root's count of turns come to rest (the doc's
	// completedTurns), which moves even for a turn that began and ended
	// between two looks.
	turns int64
}

// activityToolObs is what one look saw of a tool call.
type activityToolObs struct {
	thread    string
	name      string
	sig       string
	state     string
	isError   bool
	cancelled bool
	// reviewing is whether a strategy's reviewer is deciding a pending call
	// (its reviewStatus is busy).
	reviewing bool
	// ask is a provider's question to the user (ItemTypeProviderAsk), keyed
	// by its item id: it waits like a call, and never runs.
	ask bool
}

// activityObservation is one look at a conversation's activity. tools holds
// every call, and every provider question, not yet finished, and finished ones
// the tracker has not seen finish (activityTracker.finished).
type activityObservation struct {
	threads map[string]activityThreadObs
	tools   map[string]activityToolObs
}

// activityFlow is a thread's token rate as the tracker last worked it out.
type activityFlow struct {
	tokens     int
	at         time.Time
	tps        float64
	sentAt     time.Time
	sentTps    float64
	sentTokens int
}

// activityTracker turns successive looks at one conversation into deltas.
// Actor only.
type activityTracker struct {
	seeded   bool
	prev     activityObservation
	flow     map[string]*activityFlow
	finished map[string]bool
	sigs     map[string]string
	// restsOwed counts the root's rests seen whose turn-count bump has not
	// been seen yet (unseenTurn).
	restsOwed int64
}

// phaseOf is the phase a thread's status reads as; "idle" for one at rest or
// with no run.
func (o activityThreadObs) phaseOf() string {
	switch o.status {
	case statusPreparing, statusMockPaused:
		// A test's held mock call is a call still on its way.
		return "preparing"
	case statusStreaming:
		if o.thinking {
			return "thinking"
		}
		return "streaming"
	case statusProcessingTools:
		return "tools"
	case statusRetrying:
		return "retrying"
	case statusCompacting:
		return "compacting"
	default:
		return "idle"
	}
}

// turnResult is how a run that has just come to rest ended, or "" for one
// that only paused.
func (o activityThreadObs) turnResult(thread string) string {
	switch {
	case o.outcome == activityOutcomePaused:
		return ""
	case o.outcome == activityOutcomeCancelled:
		return "cancelled"
	case o.status == statusValidationError:
		return "failed"
	case thread != "":
		switch o.runStatus {
		case runStatusError:
			return "failed"
		case runStatusCancelled:
			return "cancelled"
		}
		return "done"
	case o.lastError:
		return "failed"
	default:
		return "done"
	}
}

// ranState is whether a call in this state has started running.
func ranState(state string) bool {
	return state == StateRunning || isTerminalToolState(state)
}

// signature is the call's signature, worked out once per call id.
func (k *activityTracker) signature(id, name string, input func() json.RawMessage) string {
	if s, ok := k.sigs[id]; ok {
		return s
	}
	if k.sigs == nil {
		k.sigs = map[string]string{}
	}
	s := activitySignature(name, input())
	k.sigs[id] = s
	return s
}

// skip is whether a look may leave the call out: it finished, and the tracker
// has seen it finish.
func (k *activityTracker) skip(id string) bool { return k.finished[id] }

// observe returns the transitions from the last look to next, in the order a
// listener should take them: desks opening, phases, calls and waits, token
// flow, then turns ending and desks closing. seed is true for the first look,
// whose deltas describe what was already going on rather than anything that
// just happened: no finished call and no turn result.
func (k *activityTracker) observe(conv string, next activityObservation, now time.Time) (deltas []ActivityDelta, seed bool) {
	seed = !k.seeded
	k.seeded = true
	if k.flow == nil {
		k.flow = map[string]*activityFlow{}
	}
	if k.finished == nil {
		k.finished = map[string]bool{}
	}
	prev := k.prev
	ms := now.UnixMilli()
	at := func(thread, e string) ActivityDelta { return ActivityDelta{T: ms, Conv: conv, Thread: thread, E: e} }

	threadIDs := sortedKeys(prev.threads, next.threads)
	var opening, unseen, phases, flows, closing []ActivityDelta
	for _, id := range threadIDs {
		p, n := prev.threads[id], next.threads[id]
		was, is := p.phaseOf(), n.phaseOf()
		if seed {
			was = "idle"
		}
		if id != "" && was == "idle" && is != "idle" {
			d := at(id, "thread.start")
			d.Parent = n.parent
			opening = append(opening, d)
		}
		if is != was {
			switch {
			case is == "retrying":
				d := at(id, "retry")
				if n.retryUntil > ms {
					d.Backoff = float64(n.retryUntil-ms) / 1000
				}
				phases = append(phases, d)
			case is != "idle":
				d := at(id, "phase")
				d.V = is
				phases = append(phases, d)
			default:
				if result := n.turnResult(id); result != "" {
					d := at(id, "turn")
					d.Result = result
					closing = append(closing, d)
				} else {
					d := at(id, "phase")
					d.V = "idle"
					closing = append(closing, d)
				}
				if id != "" {
					closing = append(closing, at(id, "thread.end"))
				}
			}
		}
		if id == "" && !seed {
			if d, ok := k.unseenTurn(p, n, was, is); ok {
				d.T, d.Conv = ms, conv
				if is == "idle" {
					closing = append(closing, d)
				} else {
					unseen = append(unseen, d)
				}
			}
		}
		if d, ok := k.flowOf(id, is, n.outputTokens, now); ok {
			d.T, d.Conv, d.Thread = ms, conv, id
			flows = append(flows, d)
		}
	}

	var calls []ActivityDelta
	for _, id := range sortedKeys(prev.tools, next.tools) {
		if k.finished[id] {
			continue
		}
		p, had := prev.tools[id]
		n, has := next.tools[id]
		if seed {
			p, had = activityToolObs{}, false
		}
		if !has {
			if !had {
				continue
			}
			// Gone from the doc before it finished: deleted with its thread, or
			// the transcript edited under it.
			n = activityToolObs{thread: p.thread, name: p.name, state: StateCancelled, cancelled: true, ask: p.ask}
		}
		call := func(e string) ActivityDelta {
			d := at(n.thread, e)
			d.ID, d.Tool = id, n.name
			return d
		}
		// A call waits on the user once it is parked and no reviewer is
		// deciding it.
		wasPending := had && p.state == StatePending && !p.reviewing
		isPending := n.state == StatePending && !n.reviewing
		if isPending && !wasPending {
			d := at(n.thread, "waiting")
			d.ID, d.Kind = id, "approval"
			if n.name == askUserQuestionTool {
				d.Kind = "question"
			}
			calls = append(calls, d)
		}
		if wasPending && !isPending {
			d := at(n.thread, "waiting.clear")
			d.ID = id
			calls = append(calls, d)
		}
		if n.ask {
			// A question has only its wait to report; answered, it is done.
			if n.state != StatePending {
				k.finished[id] = true
			}
			continue
		}
		wasRunning := had && ranState(p.state) && !isTerminalToolState(p.state)
		if isTerminalToolState(n.state) {
			k.finished[id] = true
			delete(k.sigs, id)
			switch {
			case seed:
			case wasRunning:
			case n.state == StateCancelled && !ranState(p.state):
				// Denied, or cancelled before it ran: nothing ran.
				continue
			default:
				d := call("tool.start")
				d.Sig = n.sig
				calls = append(calls, d)
			}
			if seed {
				continue
			}
			d := call("tool.end")
			d.Fail = n.isError && !n.cancelled
			d.Cancelled = n.cancelled || n.state == StateCancelled && !n.isError
			calls = append(calls, d)
			continue
		}
		if n.state == StateRunning && !wasRunning {
			d := call("tool.start")
			d.Sig = n.sig
			calls = append(calls, d)
		}
	}

	for id := range k.flow {
		if next.threads[id].phaseOf() == "idle" {
			delete(k.flow, id)
		}
	}
	k.prev = next
	deltas = slices.Concat(opening, unseen, phases, calls, flows, closing)
	return deltas, seed
}

// unseenTurn is the turn delta for a root turn that began and came to rest
// between two looks, so was never seen running: the root's turn count moved
// further than the rests seen account for. The count is bumped once per rest
// to idle, as the run retires — after the idle status is written, so a rest
// seen in one look may have its bump land in the next; restsOwed carries it.
// At rest now, the turn ended as the root says; running again, a new turn has
// started since, and the one before it is taken to have ended well.
func (k *activityTracker) unseenTurn(p, n activityThreadObs, was, is string) (ActivityDelta, bool) {
	if is == "idle" && was != "idle" && n.status != statusValidationError {
		k.restsOwed++
	}
	moved := n.turns - p.turns
	if moved <= 0 {
		return ActivityDelta{}, false
	}
	paid := min(moved, k.restsOwed)
	k.restsOwed -= paid
	if moved == paid {
		return ActivityDelta{}, false
	}
	result := "done"
	if is == "idle" {
		result = n.turnResult("")
	}
	if result == "" {
		return ActivityDelta{}, false
	}
	return ActivityDelta{E: "turn", Result: result}, true
}

// flowOf samples a thread's token count and returns a flow delta when one is
// due: only while it streams or thinks, at most every activityFlowGap, and only
// when tokens have grown since the last one — on a change of rate worth
// hearing, or after activityFlowRefresh without one.
func (k *activityTracker) flowOf(thread, phase string, tokens int, now time.Time) (ActivityDelta, bool) {
	if phase != "streaming" && phase != "thinking" {
		delete(k.flow, thread)
		return ActivityDelta{}, false
	}
	f := k.flow[thread]
	if f == nil || tokens < f.tokens {
		k.flow[thread] = &activityFlow{tokens: tokens, at: now, sentAt: now, sentTokens: tokens}
		return ActivityDelta{}, false
	}
	if tokens > f.tokens {
		if dt := now.Sub(f.at).Seconds(); dt > 0 {
			inst := float64(tokens-f.tokens) / dt
			if f.tps == 0 {
				f.tps = inst
			} else {
				f.tps += (inst - f.tps) * 0.5
			}
		}
		f.tokens, f.at = tokens, now
	}
	if f.tokens <= f.sentTokens || now.Sub(f.sentAt) < activityFlowGap {
		return ActivityDelta{}, false
	}
	changed := f.sentTps == 0 || math.Abs(f.tps-f.sentTps)/f.sentTps >= activityFlowChange
	if !changed && now.Sub(f.sentAt) < activityFlowRefresh {
		return ActivityDelta{}, false
	}
	f.sentAt, f.sentTps, f.sentTokens = now, f.tps, f.tokens
	return ActivityDelta{E: "flow", TPS: math.Round(f.tps*10) / 10}, true
}

// sortedKeys is every key of a and b, sorted, "" (the root) first.
func sortedKeys[V any](a, b map[string]V) []string {
	keys := make([]string, 0, len(a)+len(b))
	for k := range a {
		keys = append(keys, k)
	}
	for k := range b {
		if _, ok := a[k]; !ok {
			keys = append(keys, k)
		}
	}
	slices.Sort(keys)
	return keys
}

// activityHint is what a run notes about itself that the doc does not say:
// that it ended by a cancel or a pause, and when a retry's known backoff ends.
type activityHint struct {
	outcome    string
	retryUntil int64
}

// activityHints holds each thread's activityHint. Written by run goroutines
// and read by the actor's look, so the map sits in a one-slot channel and
// belongs to whoever has taken it out, as attentionIndex's state does.
type activityHints struct {
	state chan map[string]activityHint
}

func newActivityHints() *activityHints {
	h := &activityHints{state: make(chan map[string]activityHint, 1)}
	h.state <- map[string]activityHint{}
	return h
}

// with runs fn as the map's only owner; nothing for a worker built without
// hints.
func (h *activityHints) with(fn func(m map[string]activityHint)) {
	if h == nil {
		return
	}
	m := <-h.state
	defer func() { h.state <- m }()
	fn(m)
}

func (h *activityHints) update(thread string, fn func(*activityHint)) {
	h.with(func(m map[string]activityHint) {
		e := m[thread]
		fn(&e)
		m[thread] = e
	})
}

// noteOutcome records how the thread's run ended.
func (h *activityHints) noteOutcome(thread, outcome string) {
	h.update(thread, func(e *activityHint) { e.outcome = outcome })
}

// noteRetry records when the thread's retry backoff ends.
func (h *activityHints) noteRetry(thread string, until time.Time) {
	h.update(thread, func(e *activityHint) { e.retryUntil = until.UnixMilli() })
}

// noteClaim forgets how the thread's last run ended: a new one has started.
func (h *activityHints) noteClaim(thread string) {
	h.update(thread, func(e *activityHint) { *e = activityHint{} })
}

// read copies the hints into threads, and forgets those of threads no longer
// in the doc.
func (h *activityHints) read(threads map[string]activityThreadObs) {
	h.with(func(m map[string]activityHint) {
		for id, e := range m {
			o, ok := threads[id]
			if !ok {
				delete(m, id)
				continue
			}
			o.outcome, o.retryUntil = e.outcome, e.retryUntil
			threads[id] = o
		}
	})
}

// reviewBusy is whether a strategy's reviewer is deciding the tool call m.
// Caller holds ycrdtMu.
func reviewBusy(m *ycrdt.YMap) bool {
	switch s := m.Get(keyReviewStatus).(type) {
	case *ycrdt.YMap:
		return yMapBool(s, keyBusy)
	case map[string]any:
		busy, _ := s[keyBusy].(bool)
		return busy
	}
	return false
}

// observeActivityLocked takes one look at the conversation's activity for k,
// and finds on the way the first pending tool call in the item tree, as
// firstPendingLocked does, for attention (run.look). Caller holds ycrdtMu.
func (w *ConversationWorker) observeActivityLocked(k *activityTracker) (activityObservation, *ycrdt.YMap) {
	// The root is always there: at rest it has no run entry, but its last item
	// and its hints still say how its turn ended.
	obs := activityObservation{threads: map[string]activityThreadObs{"": {}}, tools: map[string]activityToolObs{}}
	for key, entry := range runsView(w.readProcessingStateLocked()) {
		id := entry.threadItemID()
		if key == rootRunKey {
			id = ""
		}
		o := obs.threads[id]
		o.status = entry.status()
		o.outputTokens = entry.outputTokens()
		obs.threads[id] = o
	}
	root := obs.threads[""]
	root.turns, _ = yNumberInt64(w.doc.metadata.Get(keyCompletedTurns))
	obs.threads[""] = root
	last := map[string]string{}
	var pending *ycrdt.YMap
	walkAllItems(w.doc.getItems(), "", func(m *ycrdt.YMap, thread string) bool {
		if pending == nil && isPendingForUser(m) {
			pending = m
		}
		itemType := yMapString(m, keyType)
		last[thread] = itemType
		switch itemType {
		case ItemTypeThread:
			if yMapString(m, keyAliasOf) != "" {
				return false
			}
			id := yMapString(m, keyItemID)
			o := obs.threads[id]
			o.parent = thread
			o.runStatus = yMapString(m, keyRunStatus)
			obs.threads[id] = o
		case ItemTypeToolAction:
			id := yMapString(m, keyToolUseID)
			if id == "" || k.skip(id) {
				return false
			}
			name := yMapString(m, keyToolName)
			t := activityToolObs{thread: thread, name: name, state: yMapString(m, keyState), reviewing: reviewBusy(m)}
			if r, ok := m.Get(keyResult).(*ycrdt.YMap); ok {
				t.isError, t.cancelled = yMapBool(r, keyIsError), yMapBool(r, keyCancelled)
			} else if r, ok := m.Get(keyResult).(map[string]any); ok {
				t.isError, _ = r[keyIsError].(bool)
				t.cancelled, _ = r[keyCancelled].(bool)
			}
			if toolHasResult(m) && !isTerminalToolState(t.state) {
				t.state = settledFromResult(m)
			}
			// The seed skips the calls already finished, so needs no signature
			// for them.
			if k.seeded || !isTerminalToolState(t.state) {
				t.sig = k.signature(id, name, func() json.RawMessage { return yMapRawJSON(m, keyToolInput) })
			}
			obs.tools[id] = t
		case ItemTypeProviderAsk:
			id := yMapString(m, keyItemID)
			if id == "" || k.skip(id) {
				return false
			}
			obs.tools[id] = activityToolObs{thread: thread, state: yMapString(m, keyState), ask: true}
		}
		return false
	})
	for id, o := range obs.threads {
		o.thinking = last[id] == ItemTypeThinking
		o.lastError = last[id] == ItemTypeError
		obs.threads[id] = o
	}
	w.activityHints.read(obs.threads)
	return obs, pending
}
