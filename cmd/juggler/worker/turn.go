//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"sync/atomic"
	"time"
)

// turnState is everything that belongs to ONE run on ONE thread: which thread it
// writes to, the round-trip in flight, and the accumulators that outlive a
// single chunk but not the run.
//
// It is a named home rather than a spread of fields on the worker because those
// two scopes were indistinguishable while they sat side by side — a worker field
// says "the conversation's", and every one of these says "this run's", which is
// a different lifetime and, once more than one run can be live, a different
// object. Grouping them is what makes the difference legible and what gives the
// call graph one thing to carry instead of ten.
//
// Owned by the worker's run goroutine, like everything else here. The atomics
// are the exceptions and say why in their own comments: they are read or written
// from Stop() and from the wake handler, neither of which runs on that
// goroutine.
type run struct {
	*ConversationWorker
	t *turnState
}

type turnState struct {
	// state is this run's position in the worker state machine: Idle until it is
	// dispatched, Processing while it drives the LLM, Cancelling once a cancel
	// aimed at it has been accepted. It belongs to the run and not to the worker
	// because "cancelling" is a property of ONE run: every wait loop unwinds on
	// reading it, so a conversation-wide flag makes a cancel aimed at one thread
	// tear down the turn streaming on another. Stored via atomic.Value because
	// State() is read from off the run goroutine.
	state atomic.Value // stores WorkerState

	// processingStartedAt is the single anchor every client renders the spinner's
	// elapsed digit against. Approval waits advance it so they are excluded.
	// Atomic because the run loop's frozen-gap detector corrects the anchor of
	// whichever turn is streaming, and that turn is a goroutine of its own.
	processingStartedAt atomic.Int64
	// approvalWaitStartedAt records when this turn parked solely for approval.
	// Atomic for the same reason as processingStartedAt: the detector reads it to
	// decide whether the park already excludes the frozen span.
	approvalWaitStartedAt atomic.Int64
	// wakeFold is where a system wake asks the run goroutine to consider
	// folding the conversation; wakeFoldAt is the last wake that folded, so a
	// flaky lid switch does not fold on every notification. See
	// wake_compaction.go. wakeFoldAt is atomic because a wake can arrive from
	// the OS's callback goroutine.
	wakeFold   chan wakeFoldRequest
	wakeFoldAt atomic.Int64
	// wasBlockedOnApprovals records the previous approval reconciliation state.
	// The actor owns approval-edge reconciliation for actor-backed runs.
	wasBlockedOnApprovals bool
	// completedIdle tells the actor that this run published its normal idle edge;
	// conversation-owned counter and undo finalization happen at retirement.
	completedIdle bool

	// politelyStopped marks a turn that ended because a Pause stands over its
	// thread, as opposed to ending because the work was done. finishStrategyRun
	// reads it to rest WITHOUT settling: a paused run is not finished, so it keeps
	// its open run record and its caller stays parked. Owned by the turn goroutine
	// that sets it, and read by that same goroutine as it unwinds.
	politelyStopped bool

	// runBudget counts how far this run has got through its run budget. Carried
	// between the run's dispatches by turnBoundary, and bound to one run by the
	// message that started it (see run_budget.go).
	runBudget runBudgetState

	// finishHooks is whether the engine has a beforeFinish hook to ask, as of this
	// turn's tools reply.
	finishHooks bool
	// finishHold is the run's hold (finish_hold.go), carried between its
	// dispatches by turnBoundary.
	finishHold finishHoldState

	// lastProgressWriteMs throttles processing-state progress writes.
	lastProgressWriteMs int64
	// lastCacheMissNotice deduplicates cache-miss notices within this turn.
	lastCacheMissNotice string
	// lastProviderNotice deduplicates provider notices for this run.
	lastProviderNotice string

	// thread is the thread this run writes to — the destination getTargetItems,
	// appendTargetMessage and the rest fill in. Zero value means the root
	// conversation. Set only by beginTurn, for a dispatched turn, and cleared by
	// resetThreadContext as the run ends; so the ambient turn's is always the
	// root. A handler writing into another thread passes that thread instead
	// (resolveThread, thread_helpers.go).
	thread threadContext

	// streaming accumulates the current round-trip's text and thinking content.
	// Zeroed by finalizeStreaming at iteration boundaries.
	streaming streamingState

	// unwrittenItems names the items a write by this run has failed to reach,
	// so each failure is logged once (updateRunItem).
	unwrittenItems map[string]bool

	// offeredTools is the canonical set of tool names sent to the provider for
	// the response being processed. Nil means no authoritative turn snapshot
	// exists; an empty map means the provider was offered no tools.
	offeredTools map[string]bool

	// delegatingTools is the subset of offeredTools whose item declared
	// delegatesToSubthread, with the per-tool facts the delegation decision needs.
	// Rebuilt each iteration and read by processLLMResponse to route a call to the
	// delegation path.
	delegatingTools map[string]delegatingTool

	// txnID is the transaction id of the LLM round-trip currently in flight (set
	// at iteration start, cleared on iteration end). appendMessageTo stamps
	// this onto every newly inserted item, so any item produced during the
	// round-trip carries the id without each call site having to plumb it.
	txnID string

	// llmTurnID is a fresh generation for each provider attempt, including
	// retries, hidden compaction calls, and mock calls. Shared chunk/result ingress
	// is accepted only when it carries this generation.
	llmTurnID string

	// responseChan carries completed provider calls back to the wait loop.
	responseChan chan llmCallResult

	// chunks carries streamed content from the provider goroutine to THIS run's
	// wait loop. Per-run rather than per-worker because the chunk stream and the
	// streaming accumulators it feeds (see streaming, above) belong to one run:
	// a single shared channel has a single consumer, so once the worker's run()
	// loop and a turn are both live they race to take each chunk, and whichever
	// wins folds it into ITS turn's accumulators. Generously buffered — the
	// provider produces far faster than the document absorbs — and the producer
	// falls through on worker shutdown so a stream outliving its reader cannot
	// wedge the provider goroutine.
	chunks chan StreamChunk

	// cancelLLM is the cancel func for the in-flight LLM context, or nil when
	// idle. Stored via atomic.Pointer so Stop() (running on a different
	// goroutine) can safely cancel the call to unblock waitForLLMResponse.
	cancelLLM atomic.Pointer[context.CancelFunc]

	// wakeInterrupt is set by interruptInFlightLLMForWake just before it cancels
	// the in-flight LLM context on a system-wake. callLLM reads it when its call
	// returns an error so it can surface a clear "interrupted by sleep" message
	// instead of the raw "context canceled". Reset at the top of every callLLM so
	// it never leaks into an unrelated turn.
	wakeInterrupt atomic.Bool

	// retrySpent accumulates wall-clock time spent on FAILED LLM attempts in the
	// current retry sequence. Counting attempts alone bounds nothing: a single
	// attempt can cost minutes when the provider runs its own internal backoff
	// before reporting, so MaxLLMRetries alone permitted a quarter-hour of
	// silence. It lives here rather than in callLLMWithRetry so a strategy-loop
	// restart resumes the same budget instead of beginning a fresh ladder. Reset
	// by resetLLMRetryBudget when the sequence ends.
	retrySpent time.Duration

	// lastOutputAt is the UnixNano time the current LLM attempt last streamed
	// model output (isModelOutputChunk), 0 before any. Stamped from the provider
	// goroutine by callLLMWithSink's sink, read by callLLMWithRetry to charge a
	// failed attempt only for the silence that ended it.
	lastOutputAt atomic.Int64

	// attemptOutput is the ids of the items the current LLM attempt has
	// appended — its text, thinking and provider state. A failed attempt that
	// is retried has them removed (discardAttemptOutput): a half-answer left in
	// place reads as part of the reply, and is sent back to the model as
	// history. Cleared as each attempt starts.
	attemptOutput []string

	// maxOutputTokens is the Max output the current LLM call is sent with —
	// the model's resolved reserve, or a retry's raised figure — published
	// beside the running output count so the spinner can show how near the
	// limit the reply is. 0 when unknown. Set as each turn builds its request.
	maxOutputTokens int

	// raiseMaxOutputTokens is the one-off Max output the current request asks
	// for (strategyRunState.raiseMaxOutputTokens); 0 when it asks for none.
	raiseMaxOutputTokens int

	// retryStatusActive is true while the spinner is showing "retrying" and no
	// content has arrived since. It keeps the honest label up for the whole of
	// the next attempt — which may itself spend minutes backing off — until real
	// content flips it back; see clearRetryingStatus.
	retryStatusActive bool

	// lastStatusSent is the status event this run last broadcast, against which
	// sendStatusWithCode drops an identical busy repeat.
	lastStatusSent StatusMessage

	// wake releases whichever wait loop this run is parked in when something off
	// its goroutine has changed state it must react to — today a cancel accepted
	// by the run loop. The loops read state, not the signal, so a spurious or
	// late wake costs one re-check of a value that has not changed; buffered by
	// one and sent to non-blockingly, because "look again" needs no queue.
	//
	// A signal, not a closed channel: one run passes through several wait loops
	// (each LLM call, each backoff), and a wake is only "look again" for whichever
	// one is current — the state it reads is what decides.
	wake chan struct{}

	// interject releases a run parked in a retry backoff because a fresh user
	// message has been queued for its thread. That message is a new intent and
	// there is no turn boundary coming to notice it, so the backoff is abandoned
	// and the strategy loop restarts — promotePendingItems at the top of the next
	// turn is what actually moves the message in. Buffered by one and sent to
	// non-blockingly, like wake.
	interject chan struct{}

	// retryWaiting reports that this run is parked in waitForRetryDelay, so the
	// intake can tell a backoff worth interrupting from an ordinary turn boundary
	// that will drain the queue on its own.
	retryWaiting atomic.Bool

	// finished is closed when this run's goroutine has returned. Stop waits on it
	// so no turn is still writing to the document when the worker tears it down.
	// Never closed for the ambient turn, which has no goroutine of its own and is
	// never in the live-run registry Stop reads.
	finished chan struct{}
}

// currentRun is a handle onto the worker's AMBIENT turn: the one the run loop
// itself carries. A strategy loop never runs on it — every dispatch starts a turn
// of its own (beginTurn) — so while a dispatched turn streams on its goroutine
// the ambient turn carries only the actor's own frames: reducer rests, cancel
// cleanup, and the busy frame a pickup publishes before the loop starts its run.
// Ask sched.runOn for the turn that is actually running.
func (w *ConversationWorker) currentRun() *run {
	return &run{ConversationWorker: w, t: w.turn}
}

// runFor builds a handle onto one particular turn, so a caller on another
// goroutine can act on the run that owns it rather than on its own.
func (w *ConversationWorker) runFor(t *turnState) *run {
	return &run{ConversationWorker: w, t: t}
}

// acceptCancel moves this run to Cancelling and releases whichever wait loop it
// is parked in. The state is the decision every frame of the turn reads on its
// way out; the wake is only what stops the loop waiting for it.
func (r *run) acceptCancel() {
	r.storeState(StateCancelling)
	r.t.signalWake()
}

// signalWake nudges this run's wait loop to re-read its state. Non-blocking: the
// buffered slot already holds "look again", which is the whole message.
func (t *turnState) signalWake() {
	select {
	case t.wake <- struct{}{}:
	default:
	}
}

// signalInterject asks a run parked in a retry backoff to abandon it. Refused
// when the run is not in one, so the slot never holds a wake for a backoff that
// has already ended.
func (t *turnState) signalInterject() {
	if !t.retryWaiting.Load() {
		return
	}
	select {
	case t.interject <- struct{}{}:
	default:
	}
}

func (w *ConversationWorker) Start(ctx context.Context) { w.currentRun().Start(ctx) }
func (w *ConversationWorker) Stop()                     { w.currentRun().Stop() }
func (w *ConversationWorker) StopForRemoval()           { w.currentRun().StopForRemoval() }
func (w *ConversationWorker) interruptInFlightLLMForWake() {
	w.currentRun().interruptInFlightLLMForWake()
}

// noteSystemWake is the OS's word that the machine resumed. Unlike the liveness
// clock's measured gap it is exact, so it also decides whether the conversation
// should be folded before the next task: a machine that sleeps between tasks
// never exits, and nothing at launch would have folded an oversized history
// (see wake_compaction.go). Sending the run a no-op message wakes it, which is
// also how the fold gets onto the run goroutine that owns the document.
func (w *ConversationWorker) noteSystemWake() {
	w.currentRun().queueWakeFold()
}

// newTurnState builds the worker's turn. The response channel is buffered by one
// so a provider goroutine that finishes after its waiter has gone (cancellation,
// timeout) can still deliver and exit rather than leaking. Every result carries
// its provider-attempt generation, so a later waiter consumes and rejects a late
// result instead of mistaking it for its own answer.
func newTurnState() *turnState {
	t := &turnState{
		responseChan: make(chan llmCallResult, 1),
		chunks:       make(chan StreamChunk, 4096),
		wake:         make(chan struct{}, 1),
		interject:    make(chan struct{}, 1),
		wakeFold:     make(chan wakeFoldRequest, 1),
		finished:     make(chan struct{}),
	}
	t.state.Store(StateIdle)
	return t
}
