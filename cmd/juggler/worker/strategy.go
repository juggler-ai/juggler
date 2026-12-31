//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"
)

// Strategy loop constants
const (
	// MaxBarrenTurns caps consecutive turns where the LLM emitted no
	// user-visible content (no assistant text, no tool_use) before we
	// give up and surface a placeholder. Each loop iteration is a full
	// round-trip, so this bounds both latency and cost when the model
	// gets stuck thinking-only or the provider returns an empty stream.
	MaxBarrenTurns = 3
	MaxLLMRetries  = 3

	// MaxLLMRetryWindow caps the total wall-clock time a retry sequence may
	// spend failing before the error is surfaced instead of retried again.
	// MaxLLMRetries alone bounds only the COUNT, and an attempt is not cheap:
	// a provider that runs its own internal backoff ladder (the claude CLI
	// against an overloaded upstream) can take minutes to report a single
	// failure, so three attempts could burn a quarter of an hour with the user
	// watching a spinner. Retries exist to paper over a blip; once this much
	// time has gone, the outage is not a blip and the user deserves to be told.
	MaxLLMRetryWindow = 5 * time.Minute

	// LLMTimeout is a coarse wall-clock backstop on one waitForLLMResponse,
	// NOT the primary stream-liveness guard. Liveness lives at the provider
	// boundary: every streaming provider arms an idle watchdog
	// (utils.EffectiveStreamIdleTimeout of silence, the claude CLI included)
	// that aborts a stalled stream and surfaces a transient error within
	// seconds of the upstream going quiet. This timer only catches the
	// pathological case a provider watchdog somehow misses — a turn that never
	// returns AND never goes idle long enough to trip its own guard. It is
	// therefore deliberately generous, and it counts from the attempt's last
	// model output rather than from its start (see waitForLLMResponse): status
	// and usage chunks feed a provider watchdog without proving the model is
	// generating, while any absolute deadline would kill a healthy
	// long-but-continuously-streaming turn — GLM at max effort reasons for over
	// half an hour in a single call. Cancel/wake paths
	// (Stop, interruptInFlightLLMForWake) still unblock the wait immediately,
	// so this value is never the latency a user actually waits on.
	LLMTimeout = 30 * time.Minute

	// TransientRetryWait is the first backoff before retrying a transport
	// failure (a dropped connection, a stalled or truncated stream; see
	// retryPolicy). There is no server-suggested delay; a short pause lets a
	// flaky connection or just-slept machine settle before the fresh attempt.
	TransientRetryWait = 1 * time.Second
)

// A turn opens by asking the engine for its context and tools, and how long it
// may wait for them is bounded by the engine, not by the clock: the engine is
// the only responder, so the request can be answered for exactly as long as the
// engine it was sent to is still attached — and the server detaches an engine
// whose realm has stopped turning (engineLivenessWindow, server/engine_liveness.go).
// A fixed span fails a turn whose engine is merely slow: on a slow core the
// answer is still being built when any span picked on a fast one runs out.
const (
	// ContextTimeout is how often the wait checks that the engine it asked is
	// still the one attached. A worker reads it from contextCheck, which a test
	// may shrink on its own worker.
	ContextTimeout = 30 * time.Second

	// ContextCeiling bounds the one case liveness cannot: an engine that stays
	// attached and never answers this request. Far past any answer a working
	// engine gives on any core; read from the worker's contextCeiling.
	ContextCeiling = 10 * time.Minute

	// EngineSlowAfter is how long the wait shows a plain "Preparing request"
	// before it says what the engine is doing instead. A healthy engine answers
	// in milliseconds, so past this the user is waiting on a slow or busy engine
	// and deserves to be told so. Read from the worker's engineSlowAfter.
	EngineSlowAfter = 5 * time.Second

	// EngineQuietAfter is how long an engine that has picked a request up may
	// go without saying it is still working on it before the status says it has
	// gone quiet: three of the engine's request-working ticks
	// (REQUEST_WORKING_INTERVAL_MS, worker-manager-protocols.js). Read from the
	// worker's engineQuietAfter.
	EngineQuietAfter = 15 * time.Second
)

// runStrategyLoop orchestrates the LLM conversation loop.
// Dispatched by the reducer via dispatchCallLLM. Each call does one or
// more LLM turns (auto-continue). Returns when:
//   - Tools are created → transitions to "awaiting_llm", reducer re-dispatches
//   - A thread item is created → same pattern (hasIncompleteThreads)
//   - Text + end_turn → loop ends naturally
//   - Cancellation
func (r *run) runStrategyLoop(userText string, isContinuation bool) {
	r.runStrategyLoopWithIntent(userText, isContinuation, false)
}

func (r *run) runStrategyLoopWithIntent(userText string, isContinuation, explicitContinuation bool) {
	defer r.finishStrategyRun()
	// Deferred second so it runs first: a panicked run is made a failed one
	// before finishStrategyRun settles it (turn_panic.go).
	defer r.recoverTurnPanic()

	// Clear any stale streaming state from previous conversation turn
	r.finalizeStreaming()

	// Add user message if a caller passed one in directly (test helper path).
	// Production sends arrive via handleSendMessage which inserts the user
	// message before signalling the reducer; in that case userText is empty
	// and the trailing user item is found by findUnstampedUserMsgID below.
	if !isContinuation && userText != "" {
		r.addUserMessage(UserMessageInput{Text: userText})
		r.batcher.Flush() // Show user message in UI immediately
	}

	r.bindFinishHold(explicitContinuation)
	st := strategyRunState{}

	for {
		if r.runOneTurn(&st, explicitContinuation) == turnDone {
			return
		}
		explicitContinuation = false
	}
}

// turnVerdict is how runOneTurn tells runStrategyLoop what to do next. Every
// exit from a turn is one of exactly two things — run another turn, or end the
// run — so the caller needs no other signal to drive the loop.
type turnVerdict int

const (
	// turnContinue asks for another LLM turn in the same run.
	turnContinue turnVerdict = iota
	// turnDone ends the run; finishStrategyRun then settles it.
	turnDone
)

// strategyRunState is the bookkeeping that outlives a single turn but belongs to
// one strategy run, carried across iterations by runStrategyLoop.
type strategyRunState struct {
	// barrenTurns counts consecutive turns that produced nothing user-visible,
	// reset by any turn that does. Capped by MaxBarrenTurns.
	barrenTurns int
	// compaction bounds one context-pressure incident; a successful dispatch
	// clears it so a later overflow gets a fresh budget.
	compaction compactionAttempts
	// bypassContextGuard skips the pre-flight ceiling for the next attempt
	// only, after an overflow verdict asked to retry without it.
	bypassContextGuard bool
	// raiseMaxOutputTokens is a retry's one-off Max output, taken from the run
	// entry when the run starts and held until a request carrying it is
	// answered — so a compaction or restart before then does not spend it.
	raiseMaxOutputTokens int
	// truncationContinues counts the times an unattended run has gone on past a
	// turn its output limit cut off. Capped by maxUnattendedTruncationContinues.
	truncationContinues int
}

// runOneTurn runs a single pass of the strategy loop: promote queued messages,
// gather context and tools, call the LLM, persist the transaction blob, then
// process the response. It returns turnContinue when the run needs another LLM
// turn and turnDone when the run is over (rest, error or cancellation) — the
// caller returns immediately on turnDone and finishStrategyRun settles it.
func (r *run) runOneTurn(st *strategyRunState, explicitContinuation bool) turnVerdict {
	// Polite stop (Pause): every LLM turn begins here, so this is the boundary
	// where we rest before re-invoking the model. It catches every re-entry a
	// mid-turn pause can precede — a sync-tool continuation, a barren retry, and
	// the end-of-run "queued follow-up" continuation. In-flight tools from the
	// prior turn are already committed to the doc, so promoting any queued
	// messages and ending the run leaves a clean, resumable transcript;
	// finishStrategyRun writes idle. The mark is left standing — only a human
	// lifts one — which is also what stops this run's clean settlement
	// re-driving its parent through signalParentThread: the parent's own dispatch
	// asks the same question and rests too. The reducer's dispatchCallLLMOnThread
	// handles the between-turn (async-tool) case; this handles the case where the
	// run never returned to the reducer at all.
	if r.politeStopCovers(r.t.thread.itemID) {
		return r.restAtPause()
	}

	// A browser-folded /compact (or /handoff) thread is summarized by the
	// bounded reducer, not an ordinary strategy turn.
	if verdict, handled := r.runFoldedCompactionTurn(); handled {
		return verdict
	}

	// Drain any messages queued while this turn was in flight (or while the
	// previous tool batch awaited approval) into the thread as user messages,
	// so the upcoming turn sees them. Promote BEFORE findUnstampedUserMsgID
	// so the newest queued message is the one stamped for this round-trip.
	//
	// This drains at EVERY boundary, including a tool-result continuation:
	// a message typed while tools ran (or sat at an approval prompt) is
	// steering, and the user wants it seen at the earliest opportunity, not
	// after the whole agentic run ends on assistant text. The promoted item
	// appends AFTER the completed tool batch, so the request stays strictly
	// append-only — the stateless API providers' prefix caches are
	// unaffected. The claudecode provider cannot carry user content on its
	// parked-CLI MCP fast path (userInterjectedAfterPendingTools), so an
	// interjected continuation routes through the warm-append resume there —
	// a few seconds of CLI respawn with the prompt cache intact, a fair
	// price for prompt delivery of a deliberately-typed message.
	//
	// It is a mid-run drain: the run goes on past it, so a send held for the
	// run's end stays queued. Where the run ends, settleTurn and the last look
	// in finishStrategyRun promote that send themselves, before the turn that
	// answers it; this one then finds it already in the thread.
	if r.promotePendingItems(r.t.thread.itemID, midRunDrain(r.clock.Now())) > 0 {
		// The user's message is what this turn answers.
		r.withdrawFinishHold()
	}

	// Bind the turn budget to the run this turn belongs to before anything reads
	// it: a boundary carrying a count from a run that has since ended starts over
	// here, which is what keeps the budget per-run without a reset call site at
	// every way a run can end.
	r.syncRunBudget()

	// A leaf child nearing or past its run budget is told so before this turn's
	// context is gathered, so the notice is IN the request it governs — the one
	// whose tool calls will be refused (processLLMResponse) — rather than arriving
	// a turn later to explain a turn that already went wrong. Placed after the
	// promotion above so it lands at the end of the transcript, behind anything
	// the user just sent. A no-op for every thread the budget does not govern.
	r.announceRunBudgetSpent()

	// The conversation's spend ceiling lands the same way, at the same boundary,
	// on the same kind of thread: a delegated run past the ceiling is told so
	// here and has its tool calls refused, so this turn is its report. Separate
	// from the run budget because they bound different things — one run's length
	// versus everything this conversation has spent — and a child well inside its
	// run budget is exactly who a runaway fan-out is made of.
	r.announceSpendCeiling()

	// A turn taken on a later day than the transcript last stated is told
	// today's date, here for the reason the notices above are: so it is in the
	// request it is about, behind what the user just sent.
	r.announceDateChange()

	// A conversation that began with a large project memory says so at its
	// first turn, behind the message that turn answers: the transcript's record
	// for the user, never sent to the model.
	r.announceLargeMemory()

	userMsgToStamp := r.findUnstampedUserMsgID()

	// Fire the strategy's onActivate hook (in the engine) if the active
	// strategy hasn't been activated yet. Placed AFTER promotePendingItems so
	// the just-sent user message is already in the items array — the engine's
	// injected guidance then lands deterministically after it, not racing the
	// promotion. Blocks until the guidance has synced back, so buildMessages
	// sees it. Idempotent across iterations (activatedStrategyId gate).
	r.maybeActivateStrategy()

	// Reset streaming state for this iteration — must reset message IDs
	// AND content so each iteration creates new messages rather than
	// updating previous ones. The usage measurement goes with them: it
	// describes the call that just ended, not the one about to be made.
	r.finalizeStreaming()
	r.resetStreamingText()
	r.resetStreamingThinking()
	r.resetStreamingUsage()

	if r.loadState() == StateCancelling {
		return turnDone
	}

	// A thread deleted after it was queued has no transcript and no context left
	// to send; a request built for it carries no messages and no system prompt.
	// Every dispatcher (the reducer, the pending-request orchestrator, the
	// needsStrategyRun pickup) reaches the provider through here.
	if r.t.thread.itemID != "" && r.doc.GetThreadYMap(r.t.thread.itemID) == nil {
		return turnDone
	}

	r.sendStatus("preparing", "")
	r.batcher.Flush()

	ctxResult, tools, err := r.requestContextAndTools()
	if err != nil {
		if errors.Is(err, ErrCancelled) || r.stopping() {
			return turnDone
		}
		if r.withdrawFinishHold() {
			return r.endRun()
		}
		r.sendError(msg.New("Failed to get context/tools: {detail}", "detail", err.Error()))
		return turnDone
	}

	// Apply the worker's thread gate before recording the exact capabilities
	// sent to the provider. The same filtered slice builds the request, so a
	// hallucinated or withheld tool cannot later reach the full engine registry.
	tools = r.filterToolsForThread(tools)
	r.t.offeredTools = collectOfferedToolNames(tools)

	// Remember which of this turn's offered tools may delegate to a subthread,
	// so processLLMResponse can route a call to the build-spec round-trip.
	// Whether delegation is actually available is decided at the point of use.
	r.t.delegatingTools = collectDelegatingTools(tools)

	// The meter goes last, so it is the final thing the model reads before it
	// answers, and it is said at every model call rather than once per message:
	// a run's context grows a call at a time. It waits for the offered tools,
	// being said only to a turn that can act on it (meter.go).
	r.announceMeter()

	// txnID identifies this round-trip; appendTargetMessage stamps it onto
	// every item produced during the call so callers don't plumb it through.
	txnID := generateTransactionID()
	r.t.txnID = txnID

	if raise := r.consumeRaiseMaxOutput(r.t.thread.itemID); raise > 0 {
		st.raiseMaxOutputTokens = raise
	}
	r.t.raiseMaxOutputTokens = st.raiseMaxOutputTokens

	llmRequest := r.buildLLMRequestWithIntent(ctxResult, tools, txnID, st.bypassContextGuard, explicitContinuation)

	// The Max output this call is admitted against, for the spinner's running
	// count and the truncation notice. A provider catalogue that knows a lower
	// ceiling may clamp the wire value below it; the reserve is still what the
	// user set, was given, or asked for in a retry.
	r.t.maxOutputTokens = max(r.resolveContextWindow().ReserveTokens, st.raiseMaxOutputTokens)

	// Stamp the originating user message before the call. The transaction
	// blob is written below regardless of outcome, so on LLM failure the
	// user message + error item both link to a viewable blob.
	if userMsgToStamp != "" {
		r.updateRunItem(userMsgToStamp, keyTransactionID, txnID)
	}

	startTime := time.Now()

	response, err := r.callLLMWithRetry(llmRequest)
	if errors.Is(err, ErrRestartStrategy) {
		return turnContinue
	}
	// A pause abandoned the backoff before any request went out. Like the restart
	// above this leaves no transaction to save — the attempt that failed already
	// saved its own — so the turn simply ends and finishStrategyRun settles it.
	if errors.Is(err, ErrPolitelyStopped) {
		return r.restAtPause()
	}

	duration := time.Since(startTime)

	r.batcher.Flush()

	r.recordTurnTransaction(txnID, llmRequest, response, err, startTime, duration)

	if err != nil {
		return r.handleTurnFailure(st, err, llmRequest, duration)
	}

	st.bypassContextGuard = false
	// The raise was for this one answered request; later turns use the model's
	// own Max output.
	st.raiseMaxOutputTokens = 0
	// A successful dispatch closes this context-pressure incident: a later
	// overflow in the same (possibly very long) strategy run gets a fresh
	// bounded recovery budget instead of inheriting an exhausted one. This
	// cannot loop — re-entering recovery still takes a fresh provider
	// overflow, and each incident stays progress-checked and bounded.
	st.compaction = compactionAttempts{}

	// Per-turn token economics at Info level; turnTokensLine says how to read it.
	r.log.Info("%s", turnTokensLine(r.t.thread.itemID, response, duration))

	// One completed round-trip is charged to this run's budget, turn and tokens.
	// Charged here because here is where a turn is known to have HAPPENED: the
	// request went out, the provider answered, and the tokens above were spent.
	// Counting at the top of a turn would charge for attempts that never reached
	// a provider, and counting after processLLMResponse would miss the turns that
	// end in one.
	r.noteRunTurn(response)

	if r.finishHoldCameToNothing(response) {
		return r.endRun()
	}

	shouldContinue, err := r.processLLMResponse(response)
	r.t.txnID = ""
	if err != nil {
		if errors.Is(err, ErrCancelled) {
			return turnDone
		}
		r.sendError(msg.New("Error processing response: {detail}", "detail", err.Error()))
		return turnDone
	}

	return r.settleTurn(st, response, shouldContinue)
}

// recordTurnTransaction persists one round-trip's transaction blob and charges
// it to the conversation's spend, whatever the outcome. It runs BEFORE any
// further Yjs mutation, so every item the turn goes on to write can link to it.
func (r *run) recordTurnTransaction(txnID string, llmRequest json.RawMessage, response *LLMResponse, err error, startTime time.Time, duration time.Duration) {
	// Persist the transaction blob BEFORE any further Yjs mutation. On
	// cancellation, capture whatever partial streaming content existed so
	// the log shows truncated output rather than "No response data".
	errMsg := ""
	blobResponse := response
	// Only a response that completed has a speed worth recording.
	var timing *ResponseTiming
	if err == nil {
		timing = r.attemptTiming()
	}
	if err != nil {
		if errors.Is(err, ErrCancelled) {
			blobResponse = r.partialCancelledResponse()
		} else {
			errMsg = err.Error()
		}
	}
	if blobErr := r.txnStore.SaveBlob(TransactionBlobInput{
		ConversationID: r.conversationID,
		TxnID:          txnID,
		LLMRequest:     llmRequest,
		Response:       blobResponse,
		ErrMsg:         errMsg,
		StartTime:      startTime,
		Duration:       duration,
		Timing:         timing,
		ModelConfig:    r.resolveModelConfig(),
	}); blobErr != nil {
		r.log.Error("❌ Failed to save transaction blob: %v", blobErr)
	}

	// Charge this round-trip to the conversation's running total, against the
	// same response the blob records — so a turn the user cancelled, which the
	// provider billed all the same, is counted rather than quietly dropped.
	r.recordTurnSpend(blobResponse)
}

// settleTurn decides what follows a turn whose response has been processed:
// wait for async work, surface a truncation or refusal, retry a barren turn, or
// end the run unless the loop has something left to react to.
func (r *run) settleTurn(st *strategyRunState, response *LLMResponse, shouldContinue bool) turnVerdict {
	// Non-blocking: if async tools or a child thread were created,
	// transition to "awaiting_llm" and let the reducer re-dispatch when
	// the work completes.
	if r.hasIncompleteTools() || r.hasIncompleteThreads() {
		r.batcher.Flush()
		r.transitionToAwaitingLLM()
		return turnDone
	}

	r.batcher.Flush()

	// A turn the provider cut off at its output budget is not a blank turn,
	// and must never be retried as one: the retry re-sends the same request
	// against the same budget and is cut off at the same place, three times
	// over, before the barren cap papers it over as "no further response".
	// Worse, each round's thinking is persisted and replayed, so every attempt
	// starts nearer the limit than the last. Surface it once, here, naming the
	// budget that ended it.
	if response.StopReason == provider.StopReasonMaxTokens {
		r.insertTruncationNotice(response, !hasToolUse(response))
		r.batcher.Flush()
		// Truncated before it emitted anything usable: there is nothing to
		// react to, so rest — the person reads the notice and decides. With
		// nobody there, resting ends the run having done nothing, so the run
		// says what that person would ("act now") and goes on, a bounded
		// number of times (see unattended.go).
		if !r.turnProducedAction(response) {
			if r.unattended() && st.truncationContinues < maxUnattendedTruncationContinues {
				st.truncationContinues++
				r.appendTruncationNudge()
				r.batcher.Flush()
				return turnContinue
			}
			return turnDone
		}
	}

	// A refusal is a decision, not a blank turn. It arrives as a 200 whose turn
	// may carry no text at all, which is indistinguishable by shape from the
	// barren case below — so without this the same request is re-sent and
	// refused three times over, each round billed, before the barren cap files a
	// deliberate answer under "no further response". The provider already
	// composed the notice naming the policy area, so resting is all that is left.
	if response.StopReason == provider.StopReasonRefusal {
		r.batcher.Flush()
		if !r.turnProducedAction(response) {
			return turnDone
		}
	}

	// A turn that produced no action (no assistant text, no tool_use)
	// leaves the user with nothing new to see. Some providers
	// intermittently emit empty end_turn for transient reasons; retry
	// up to MaxBarrenTurns with a visible "retrying" status so the UI
	// doesn't look stuck. Only when the cap is hit do we surface the
	// placeholder and exit — otherwise the UI would flip silently to
	// idle, indistinguishable from a stuck spinner.
	if !r.turnProducedAction(response) {
		st.barrenTurns++
		if st.barrenTurns >= MaxBarrenTurns {
			r.insertBarrenStallPlaceholder()
			return turnDone
		}
		r.sendStatusText("retrying", msg.New("No response — retrying ({attempt}/{max})",
			"attempt", st.barrenTurns, "max", MaxBarrenTurns))
		r.batcher.Flush()
		return turnContinue
	}
	st.barrenTurns = 0

	// Action happened. Done unless we explicitly need another LLM turn —
	// processLLMResponse returns true only when sync tools fired and the
	// loop must continue so the LLM can react to their results.
	//
	// End-of-run is also a drain boundary: if the user queued a follow-up
	// while this turn ran, promote it and drive another turn instead of
	// going idle. The move happens here rather than at the next turn's top,
	// because only here is the run known to have ended: a send held for the
	// run's end is promoted at this drain and at no mid-run one. A send whose
	// hold has not lifted promotes nothing, so the run rests — unless a
	// beforeFinish hook holds it open for one more turn (finish_hold.go).
	if !shouldContinue || (response.StopReason == provider.StopReasonEndTurn && hasAssistantText(response)) {
		if r.holdFinish(response) {
			return turnContinue
		}
		return r.endRun()
	}
	return turnContinue
}

// finishStrategyRun settles the run a strategy loop just finished, whatever the
// ending: rest, error or cancellation. Deferred by runStrategyLoop so no exit
// path can skip it and strand a stamped tool_use unpaired.
func (r *run) finishStrategyRun() {
	// Anything the provider emitted after the last wait loop returned is still
	// sitting in this run's chunk buffer, and this run is the only reader it will
	// ever have. Fold it in before the run settles.
	r.drainStreamChunks()

	// A run the worker's stop unwound is not finished, and nothing about how it
	// ended is the conversation's. It is left exactly as it stands — its claim,
	// its open run record, a parent parked on it — which is the state a killed
	// process leaves and the next launch recovers (handleInit). Settling it here
	// would be saved as an answer the thread never gave. Only the words it had
	// received are kept: the drain above has just written them, before the
	// shutdown save that is waiting on this turn.
	if r.stopping() {
		r.storeState(StateIdle)
		return
	}

	// Non-blocking: if the loop returned after dispatching tools or
	// creating a child thread, THIS thread is left awaiting_llm — let the reducer
	// dispatch the child. requestReconcile hands that pass to the run() loop, so
	// the child's turn starts on a fresh iteration rather than underneath this
	// one.
	// Asked of the turn's own thread: a sibling parked awaiting dispatch is not
	// evidence that this run has work outstanding.
	if r.threadActivity(r.t.thread.itemID) == ActivityAwaitingLLM {
		r.storeState(StateIdle)
		r.requestReconcile(reconcileTurnEnded)
		return
	}

	// A run stopped by a Pause is not finished — it is paused. It keeps its open
	// run record, so a caller parked on it stays parked and nothing downstream is
	// re-driven: settling here would report an answer the thread was stopped
	// before giving, and hand its parent (via signalParentThread) exactly the
	// fresh turn the pause exists to prevent. Nothing is stamped Interrupted
	// either. The thread is left as it stands, ready to carry on when the pause is
	// lifted. The idle frame goes out with this run's thread context intact, so it
	// drops only this thread's claim and leaves a parked parent's alone.
	if r.t.politelyStopped {
		r.t.politelyStopped = false

		// A fold is the one thread whose "carry on when the pause lifts" is not
		// free. Its run is licensed by needsStrategyRun, a one-shot the pickup
		// consumed on the way in, and the reducer's walk offers nothing to a thread
		// whose last item is the summarization prompt — so a fold paused mid-summary
		// would sit there with no summary and no way to ask for one. Re-arm the
		// trigger it spent, which is what handleUnpause offers to the pickup again.
		if r.t.thread.itemID != "" {
			r.rearmPausedFold(r.t.thread.itemID)
		}

		r.storeState(StateIdle)
		r.releaseLLM(r.t.thread.itemID)
		r.activityHints.noteOutcome(r.t.thread.itemID, activityOutcomePaused)
		r.sendStatus("idle", "")
		r.t.processingStartedAt.Store(0)
		r.t.approvalWaitStartedAt.Store(0)
		r.t.lastProgressWriteMs = 0
		r.t.lastCacheMissNotice = ""
		r.resetThreadContext()
		return
	}

	wasCancelled := r.loadState() == StateCancelling
	completedThreadID := r.t.thread.itemID // capture before clearing
	if wasCancelled {
		r.activityHints.noteOutcome(completedThreadID, activityOutcomeCancelled)
	}

	// The run this loop just ran is over: record how it came out. This is
	// the completion signal a parked caller waits on, and the source of the
	// tool_result a delegating call is owed, so it runs at EVERY ending —
	// rest, error and cancellation alike — and never leaves a stamped
	// tool_use unpaired. Run BEFORE clearing state so the Y.Map read can
	// find the items.
	if completedThreadID != "" {
		r.settleThreadRun(completedThreadID, wasCancelled)
	}

	r.storeState(StateIdle)
	// The thread context is cleared before parent/sibling settlement below. A
	// sub-thread releases its own doc claim first; a later root-scoped idle frame
	// must not be responsible for finding it, since idle preserves siblings.
	//
	// A root turn that rests keeps its claim until its idle frame, which drops the
	// root entry in the same write. Released earlier, the root would read idle at
	// the intake gate while the frame was still to come: a send in that gap takes
	// the idle path and marks the root awaiting_llm, and the frame then deletes
	// the mark, leaving the message unanswered under an idle conversation. Held,
	// the send is queued instead, and the last look below answers it.
	if wasCancelled || completedThreadID != "" {
		r.releaseLLM(completedThreadID)
	}
	r.t.processingStartedAt.Store(0)
	r.t.approvalWaitStartedAt.Store(0)
	r.t.lastProgressWriteMs = 0
	r.t.lastCacheMissNotice = ""
	r.t.finishHold = finishHoldState{}
	r.resetThreadContext()

	if wasCancelled {
		r.finalizeCancellation(completedThreadID)
		return
	}

	// The loop decided to stop with this thread's queue empty, but the thread
	// reads as busy until its claim is released, so a send in that window was queued
	// (queueIfBusy) where nothing will drain it. Look once more, after every exit
	// below has written its frames — the root's idle frame drops the root entry,
	// so a dispatch requested before it would be swept away. A second look from
	// requestLLMIfQueued is the last one needed: a send after the release takes
	// the idle path itself. The run is over, so this is a rest drain.
	defer func() {
		if r.requestLLMIfQueued(completedThreadID, restDrain(r.clock.Now())) {
			r.requestReconcile(reconcileTurnEnded)
		}
	}()

	// signalParentThread fires for a child whose run has settled, whatever it
	// settled as: the parent asked a question and is owed the answer, and
	// "the run errored" is an answer it can act on. The child stays exactly
	// as it is — stopped, summarised or not, and free to run again.
	if !r.signalParentThread(completedThreadID) {
		// The run that just ended may not be the whole story: sibling or cousin
		// llmCreated runs can still be open, because this branch is also where a
		// child nobody is waiting on ends — a strategy-created or compaction
		// thread, neither of which is llmCreated. Publishing idle here would be a
		// lie the document's readers act on: isTurnActive() reads exactly this
		// field, so a turn-end scheduled send fires on it. Nothing would correct
		// it until the reducer's next tick dispatched the remaining work, and that
		// tick needs no user event to wait for — the window is as long as the
		// sibling takes to be picked up.
		//
		// Hand the claim to an open sibling instead, exactly as signalParentThread
		// hands it to a parent: the reducer's walk-down dispatches that run, and
		// when the last one settles, its own finishStrategyRun publishes the
		// resting idle. Guarded on completedThreadID != "" so this fires only for a
		// sub-thread completion, mirroring the root-queue drain below; a root turn
		// that rests with children still open is the awaiting_llm case handled at
		// the top of this function.
		if completedThreadID != "" {
			if openID := r.doc.firstLiveThreadID(completedThreadID); openID != "" {
				r.releaseLLM(completedThreadID)
				// If the claim can't be taken (another request already pending),
				// fall through and publish idle rather than returning with no
				// status written at all — a doc left mid-turn with nothing driving
				// it never rests, and never fires the send this guard protects.
				if r.requestLLM(openID) {
					r.requestReconcile(reconcileTurnEnded)
					return
				}
			}
		}

		// The idle frame below is published with this run's thread context already
		// cleared, so it drops the ROOT entry — and a thread queued while this one
		// held the loop may be exactly the root: a message typed there while a
		// compaction thread summarized would lose its dispatch and sit unanswered
		// under an idle conversation. Read the marker before resting and re-raise
		// it after, the same shape the pending-queue drain below uses. Only for a
		// thread that still exists: a marker left by a deleted thread is stale.
		queuedID, requeue := r.queuedThreadIDExcept(completedThreadID)
		if requeue && queuedID != "" && r.doc.GetThreadYMap(queuedID) == nil {
			requeue = false
		}

		r.sendStatus("idle", "")
		// Scoped to the run that just ended: its own leftovers are stale, a
		// sibling's are not. Unscoped, a sub-thread coming to rest would stamp
		// "Interrupted" on every live tool in the conversation.
		r.CancelStaleToolActions(completedThreadID)

		if requeue {
			r.requestLLM(queuedID)
			r.requestReconcile(reconcileTurnEnded)
			return
		}

		// A completed sub-thread folds back into the root conversation. If
		// the user queued a message at the ROOT while the sub-thread ran —
		// e.g. typed a follow-up during /compact — nothing is left to drain
		// that queue: the loop that just ended was scoped to the sub-thread,
		// so its end-of-run drain only checked the sub-thread's own queue,
		// and signalParentThread declined to re-drive the parent (this
		// branch, because a needsStrategyRun/compaction thread is not
		// llmCreated). Without this the message is stranded in the pending
		// queue and the conversation rests at idle. Promote it here — the root is
		// resting, so this is a rest drain — and drive a fresh root turn to
		// answer it, the shape an idle send leaves. The sendStatus("idle") above
		// already collapsed any compaction undo-merge and closed the capture
		// window — so this follow-up becomes its own undo group — and cleared the
		// LLM claim, so requestLLM can transition from none.
		// Mirrors the reducer's ActionGoIdle drain. Guarded on
		// completedThreadID != "" so it fires ONLY for a sub-thread
		// completion — a root turn drains its own queue inside the loop (the
		// end-of-run turnContinue), never here.
		if completedThreadID != "" && r.promoteAtRest("") > 0 {
			r.requestLLM("")
			r.requestReconcile(reconcileTurnEnded)
			return
		}

		// Nothing compaction-related happens here. Automatic compaction is an
		// admission ceiling evaluated before every dispatch (see
		// provider.DefaultContextCeilingFraction), so it fires while a turn is
		// still running — including between its tool calls — rather than after
		// the conversation has settled, when a summary can no longer help the
		// work it summarizes.

		// Root conversation went idle — let the strategy drive any
		// post-idle work (e.g. plan execution) in the engine. Fire-and-
		// forget: its effects re-enter via doc sync + reconcile.
		r.dispatchWorkerIdleHook()

		// Same idle moment, one call per completed turn: let every
		// context-item type run its onTurnEnd hook in the engine (e.g. an
		// extension retaining a memory of the turn). Fire-and-forget; the
		// hook's effects are external side-effects, not doc writes.
		r.dispatchContextTurnHook()
	} else {
		r.requestReconcile(reconcileTurnEnded)
	}
}

// turnProducedAction reports whether the LLM took any concrete step on
// this turn — emitted assistant text, or called any tool (including sync
// meta tools like drop_context_items). Pure thinking or a literally empty
// stream do NOT count; those mark a barren turn.
func (w *ConversationWorker) turnProducedAction(response *LLMResponse) bool {
	if hasAssistantText(response) {
		return true
	}
	for _, block := range response.Blocks {
		if block.Type == provider.ContentBlockTypeToolUse {
			return true
		}
	}
	return false
}

// hasToolUse reports whether the response asked for any tool call.
func hasToolUse(response *LLMResponse) bool {
	for _, block := range response.Blocks {
		if block.Type == provider.ContentBlockTypeToolUse {
			return true
		}
	}
	return false
}

// insertBarrenStallPlaceholder appends a visible assistant note when the
// strategy loop is about to exit after MaxBarrenTurns iterations that
// produced nothing the user can see. Without this the UI silently flips
// back to idle and is indistinguishable from a stuck spinner.
func (r *run) insertBarrenStallPlaceholder() {
	r.appendTargetMessage(ConversationItem{
		Type:      ItemTypeAssistant,
		ItemID:    generateItemID(),
		Content:   "_(model returned no further response)_",
		Timestamp: time.Now().Format(time.RFC3339),
	})
}

// callLLMWithRetry calls the LLM with rate-limit retry handling.
// Returns ErrCancelled if the user cancelled, ErrRestartStrategy if a new user
// message arrived during a rate-limit wait (caller must continue strategyLoop).
//
// Retries are bounded twice over: by the failure kind's attempts in
// retryRuleFor (how many) and by MaxLLMRetryWindow (how long in total). The
// second bound is the load-bearing one whenever a single attempt is expensive.
func (r *run) callLLMWithRetry(req json.RawMessage) (*LLMResponse, error) {
	for attempt := 0; ; attempt++ {
		r.t.attemptOutput = nil
		// Only the first attempt claims to be receiving. A retry keeps the
		// "retrying" spinner until real content arrives (clearRetryingStatus),
		// because the fresh attempt may itself spend minutes inside the
		// provider's own backoff before producing anything.
		if attempt == 0 {
			r.sendStatus("streaming", "")
		}
		r.batcher.Flush()

		attemptStart := time.Now()
		response, err := r.callLLM(req)
		if err == nil {
			r.t.attemptStart, r.t.attemptEnd = attemptStart, time.Now()
			r.resetLLMRetryBudget()
			return response, nil
		}

		// Only time spent FAILING is charged to the budget, so a long healthy
		// turn followed by a single blip still gets its full allowance. That
		// holds within an attempt too: one that streamed for fifteen minutes
		// before the server cut it off was failing only from its last output or
		// stream event onwards, and charging the whole attempt would let that
		// single cut-off spend the budget and never be retried.
		r.t.retrySpent += time.Since(r.failingSince(attemptStart, err))

		var rErr retryableError
		if !errors.As(err, &rErr) {
			r.resetLLMRetryBudget()
			return nil, err
		}
		wait, attempts, retry := rErr.retryPlan(attempt+1, r.retryBackoffLimit)
		if !retry {
			r.resetLLMRetryBudget()
			return nil, err
		}

		if r.t.retrySpent >= MaxLLMRetryWindow {
			r.log.Info("Retryable LLM error (%v), but %v has already gone on retries (budget %v) — surfacing instead of retrying again",
				err, r.t.retrySpent.Round(time.Second), MaxLLMRetryWindow)
			r.resetLLMRetryBudget()
			return nil, err
		}

		// A wait the budget cannot cover is a wall, not a backoff: the attempts
		// it would buy all land inside the same refusal, and against a usage cap
		// each one is charged to the window the user is waiting for. Surface it
		// now, with the provider's own number intact.
		if remaining := MaxLLMRetryWindow - r.t.retrySpent; wait > remaining {
			r.log.Info("Retryable LLM error (%v), but it asks for %v and only %v of the %v budget is left — surfacing instead of retrying",
				err, wait.Round(time.Second), remaining.Round(time.Second), MaxLLMRetryWindow)
			r.resetLLMRetryBudget()
			return nil, err
		}

		r.log.Info("Retryable LLM error (%v), retrying in %v (attempt %d/%d, %v of %v budget spent)",
			err, wait.Round(time.Millisecond), attempt+1, attempts, r.t.retrySpent.Round(time.Second), MaxLLMRetryWindow)

		r.activityHints.noteRetry(r.t.thread.itemID, time.Now().Add(wait))
		r.sendRetryingStatus(rErr.retryStatus(attempt+1, attempts, r.t.retrySpent))
		r.batcher.Flush()

		res := r.waitForRetryDelay(wait)
		if res.Cancelled {
			r.t.txnID = ""
			r.resetLLMRetryBudget()
			return nil, ErrCancelled
		}
		if res.NewMessage {
			// A new user message is a new intent, and gets a fresh allowance.
			// The failed attempt is abandoned like any other, so whatever it
			// left (provider state a continuation would chain from) goes too.
			r.finalizeStreaming()
			r.discardAttemptOutput()
			r.t.txnID = ""
			r.resetLLMRetryBudget()
			return nil, ErrRestartStrategy
		}
		if res.Paused {
			// The retry the pause prevented was never sent, so there is nothing to
			// record and nothing to report: the turn ends at rest.
			r.t.txnID = ""
			r.resetLLMRetryBudget()
			return nil, ErrPolitelyStopped
		}

		// The streamed OUTPUT is dropped so the fresh attempt starts clean —
		// both the accumulated text and the items it landed in, since a
		// half-answer left in the transcript reads as part of the reply and is
		// sent back to the model as history. The failed attempt's transaction
		// blob still records what it produced. The input measurement
		// deliberately is not dropped: a retry re-sends `req` unchanged, so a
		// prompt size the failed attempt already measured describes this
		// attempt's prompt exactly, and it is the only account available if this
		// attempt is cancelled before reporting its own. Dropping it would write
		// a blob that reports nothing.
		//
		// That is why there is no resetStreamingUsage() here and there is one
		// in runOneTurn: the strategy loop's next iteration sends a DIFFERENT
		// prompt, grown by the tool results since. A retry does not.
		r.finalizeStreaming()
		r.discardAttemptOutput()
		r.resetStreamingText()
		r.resetStreamingThinking()
		r.t.offeredTools = nil
		r.t.delegatingTools = nil
	}
}

// discardAttemptOutput removes the items the failed attempt appended to the
// run's thread (turnState.attemptOutput). Called after finalizeStreaming, so no
// throttled write is still owed to them.
func (r *run) discardAttemptOutput() {
	if n := r.tracker.RemoveItemsByID(r.t.thread.itemID, r.t.attemptOutput); n > 0 {
		r.log.Info("Discarded %d item(s) the failed attempt streamed before retrying", n)
	}
	r.t.attemptOutput = nil
}

// failingSince returns when the attempt that began at attemptStart, and ended
// in err, started failing: the later of its last streamed model output and its
// stream's last event (provider.StreamInterruptedError), or its start if it had
// neither. A stream event counts because it comes from the response itself: a
// reasoning model thinking with no summary sends events and no output for
// minutes, and is working all the while.
func (r *run) failingSince(attemptStart time.Time, err error) time.Time {
	since := attemptStart
	if ns := r.t.lastOutputAt.Load(); ns != 0 {
		if last := time.Unix(0, ns); last.After(since) {
			since = last
		}
	}
	var interrupted *provider.StreamInterruptedError
	if errors.As(err, &interrupted) && interrupted.LastEvent.After(since) {
		since = interrupted.LastEvent
	}
	return since
}

// isModelOutputChunk reports whether a stream chunk is something the model
// produced, as opposed to liveness or accounting. A status label ("Waiting for
// response", a provider's own backoff notice) and a usage anchor arrive whether
// or not the model is generating anything, so neither proves the attempt was
// healthy.
func isModelOutputChunk(t provider.ContentBlockType) bool {
	return t != provider.ContentBlockTypeStatus && t != provider.ContentBlockTypeUsage
}

// isGeneratedDelta reports whether a stream chunk is a piece of text or
// thinking the model generated, the output every provider streams as it goes.
// The contentless thinking chunk that stamps a reasoning block is not one.
func isGeneratedDelta(chunk StreamChunk) bool {
	return chunk.Content != "" &&
		(chunk.Type == provider.ContentBlockTypeText || chunk.Type == provider.ContentBlockTypeThinking)
}

// attemptTiming is how long the LLM attempt callLLMWithRetry last returned
// successfully took, and when its first text or thinking arrived (none for a
// reply of tool calls alone, which may all arrive when the stream ends).
func (r *run) attemptTiming() *ResponseTiming {
	if r.t.attemptStart.IsZero() || r.t.attemptEnd.IsZero() {
		return nil
	}
	timing := &ResponseTiming{Attempt: r.t.attemptEnd.Sub(r.t.attemptStart)}
	if first := r.t.firstOutputAt.Load(); first != 0 {
		timing.FirstOutput = time.Unix(0, first).Sub(r.t.attemptStart)
	}
	return timing
}

// resetLLMRetryBudget ends the current retry sequence's wall-clock accounting.
// Called on every exit from callLLMWithRetry — success, terminal error, cancel,
// or a new user message — so the next sequence starts with a full allowance.
func (r *run) resetLLMRetryBudget() {
	r.t.retrySpent = 0
}

// sendRetryingStatus publishes the "retrying" spinner and latches it so the
// label survives into the next attempt. Without the latch the loop announced a
// retry and then immediately claimed to be streaming again, so the UI read
// "Receiving" for however long the fresh attempt spent backing off.
func (r *run) sendRetryingStatus(status msg.Message) {
	r.t.retryStatusActive = true
	r.sendStatusText("retrying", status)
}

// clearRetryingStatus flips the spinner off "retrying" once real content
// arrives. Only content may do this: merely starting an attempt proves nothing,
// which is exactly the mistake that made the spinner lie.
func (r *run) clearRetryingStatus() {
	if !r.t.retryStatusActive {
		return
	}
	r.t.retryStatusActive = false
	r.sendStatus("streaming", "")
}

// finalizeCancellation handles cleanup when runStrategyLoop exits due to cancellation.
func (r *run) finalizeCancellation(completedThreadID string) {
	// Scoped to the cancelled run's own subtree ("" is root, i.e. everything —
	// which is right, since cancelling the root turn stops the conversation).
	r.CancelInFlightToolActions(completedThreadID)
	// Stop is a promote-and-idle boundary: keep any queued messages by moving
	// them into the thread as user items (the user reviews/edits, then sends to
	// run) rather than dropping them. Only those whose hold has lifted: a send
	// scheduled for later stays queued for its time.
	r.promoteAtRest(completedThreadID)
	// For document-driven threads, needsStrategyRun is a one-shot trigger.
	// If cancellation leaves it set while result is empty, checkForNewThreads
	// would immediately re-run the same thread on the next observer tick.
	if completedThreadID != "" {
		r.clearThreadNeedsStrategyRun(completedThreadID)
	}
	r.sendStatus("idle", "")
}

// signalParentThread notifies a child thread's parent that the run it called
// for has settled, so the parent's LLM loop continues.
// Returns true if the parent was signaled, false if no signal was needed.
// Only signals for LLM-created threads (via create_thread tool, llmCreated=true);
// strategy-created threads are observed directly by the browser.
func (w *ConversationWorker) signalParentThread(completedThreadID string) bool {
	if completedThreadID == "" {
		return false
	}
	parentThreadID, ok := w.doc.settledLLMChildParent(completedThreadID)
	if !ok {
		return false
	}
	// Release the finished CHILD's claim before requesting the parent — only the
	// run that just ended is over. The parent may already be awaiting_llm (its
	// own turn parked when it spawned this child), which requestLLM below reports
	// as the idempotent success it is.
	w.releaseLLM(completedThreadID)
	if !w.requestLLM(parentThreadID) {
		return false
	}
	w.sched.markReconcile(reconcileChildSignalledParent)
	return true
}

// newUserItem builds a user ConversationItem from the inseparable submission
// unit. This is the ONLY constructor of a user item from input — both the
// immediate send (addUserMessage) and the queued "type while busy" path
// (queueIfBusy's callers) route through it — so the text and its attachments
// can never be split apart on the way into the doc. Empty attachments serialize
// to no "attachments" key (conversationItemToYMap omits empty slices), so a
// plain text message stays byte-identical to the legacy shape.
func newUserItem(input UserMessageInput) ConversationItem {
	return ConversationItem{
		Type:         ItemTypeUser,
		ItemID:       generateItemID(),
		Content:      input.Text,
		Timestamp:    time.Now().Format(time.RFC3339),
		Attachments:  input.Attachments,
		TaskSource:   input.TaskSource,
		SlashCommand: input.SlashCommand,
	}
}

// addUserMessage appends a user message (text + attachments, as one unit) to
// the run's own thread.
func (r *run) addUserMessage(input UserMessageInput) {
	r.addUserMessageTo(r.t.thread, input)
}

// addUserMessageTo appends a user message to dest.
func (r *run) addUserMessageTo(dest threadContext, input UserMessageInput) {
	r.appendMessageTo(dest, newUserItem(input))
}

// findUnstampedUserMsgID returns the ItemID of the trailing user message in
// the current target (root or thread) if it lacks a TransactionID, otherwise
// "". Walks backward from the end and stops as soon as it sees an item that
// either is non-user or already has a transactionId — only the most recent
// user submission needs stamping for the round-trip about to begin.
func (r *run) findUnstampedUserMsgID() string {
	items := r.getTargetItems()
	for i := len(items) - 1; i >= 0; i-- {
		it := items[i]
		if it.Type != ItemTypeUser {
			continue
		}
		if it.TransactionID != "" {
			return ""
		}
		return it.ItemID
	}
	return ""
}

// callLLM calls the LLM provider directly and waits for response.
// Chunks are streamed via the worker's Send method for UI updates.
// In mock mode, returns the next scripted response instead of calling real LLM.
func (r *run) callLLM(request json.RawMessage) (*LLMResponse, error) {
	return r.callLLMWithSink(request, r.queueStreamChunk)
}

// callLLMWithSink is the transport primitive shared by visible turns and hidden
// worker operations. A nil sink discards stream chunks while preserving the
// normal server/cache/provider/admission path and cancellation semantics.
func (r *run) callLLMWithSink(request json.RawMessage, sink func(StreamChunk)) (*LLMResponse, error) {
	turnID := generateRequestID()
	r.t.llmTurnID = turnID
	r.t.lastOutputAt.Store(0)
	r.t.firstOutputAt.Store(0)
	correlatedSink := func(chunk StreamChunk) {
		if isModelOutputChunk(chunk.Type) {
			now := time.Now().UnixNano()
			r.t.lastOutputAt.Store(now)
			if isGeneratedDelta(chunk) {
				r.t.firstOutputAt.CompareAndSwap(0, now)
			}
		}
		if sink != nil {
			chunk.TurnID = turnID
			sink(chunk)
		}
	}

	if scripted, response, err := r.callScriptedLLM(request, turnID, correlatedSink); scripted {
		return response, err
	}

	call := r.deps().llmCallFunc
	if call == nil {
		return nil, fmt.Errorf("LLM caller not configured")
	}

	// Reset the wake-interrupt flag for this attempt so a wake that fired
	// during a previous turn can't be misattributed to this call's error.
	r.t.wakeInterrupt.Store(false)

	// Derived from the worker's lifetime, so a shutdown from above reaches the
	// call; its own cancel is what Stop, a user's cancel and a wake pull.
	ctx, cancel := context.WithCancel(r.lifetimeContext())
	if sink != nil {
		// A call whose stream is shown has a user to ask (provider_ask.go). Its
		// thread is read here, on the turn's goroutine, for the provider's.
		threadID := r.t.thread.itemID
		ctx = provider.WithUserAsker(ctx, func(ctx context.Context, ask provider.Ask) (provider.AskAnswer, error) {
			return r.askUser(ctx, threadID, ask)
		})
	}
	r.t.cancelLLM.Store(&cancel)
	defer r.t.cancelLLM.Store(nil)

	go func() {
		defer cancel()
		response, err := call(ctx, request, correlatedSink)
		r.deliverLLMResponse(turnID, response, err)
	}()

	response, err := r.waitForLLMResponse(turnID, r.llmTimeout)
	if err != nil {
		var delivered *deliveredLLMError
		if !errors.As(err, &delivered) {
			// The wait gave up on a call the provider has not finished — the
			// timeout backstop, a cancel, the worker stopping. Abandon the call
			// with it: left running, it holds whatever the provider holds for it
			// (a claudecode session and CLI turn slot) until the server exits,
			// and whatever it answers arrives for a turn that has moved on.
			cancel()
			return nil, err
		}
		// A system-wake cancelled this call: the connection was dropped while
		// the machine slept. That is a dropped connection, retried like any
		// other, and said in words instead of the provider's raw "context
		// canceled".
		if r.t.wakeInterrupt.Load() {
			return nil, &LLMError{
				Failure: provider.Failure{Kind: provider.FailureConnectionDropped},
				Message: "LLM request interrupted: the system resumed from sleep and the connection was dropped",
				Cause:   err,
			}
		}
		classified := classifyLLMError(err.Error(), err)
		// The provider can report the caller's cancel before the cancel itself
		// reaches this wait, which would otherwise surface the user's own Stop
		// as an error.
		var llmErr *LLMError
		if errors.As(classified, &llmErr) && llmErr.Failure.Kind == provider.FailureCancelled && r.loadState() == StateCancelling {
			return nil, ErrCancelled
		}
		return nil, classified
	}

	if response.Error != "" {
		return nil, classifyLLMError(response.Error, nil)
	}

	return response, nil
}

// classifyLLMError turns a failed provider call into the error the turn loop
// acts on: a RateLimitError, whose wait the rest of the conversation may need to
// honour, or an LLMError carrying the failure's kind. The judgement itself is
// provider.ClassifyFailure's, which reads the cause's types before its text;
// wire and scripted responses arrive as text alone (cause nil) and are
// classified by it. Either way the cause stays wrapped, so the failures that
// have paths of their own are still found with errors.As.
func classifyLLMError(msg string, cause error) error {
	// Already the turn loop's own error (a test caller, or a nested call
	// relaying one): it has been classified, and doing it again from its text
	// could only lose what it says.
	var limitErr *RateLimitError
	var llmErr *LLMError
	if errors.As(cause, &limitErr) || errors.As(cause, &llmErr) {
		return cause
	}
	// The selected provider cannot run at all; Guard B reports it, and a
	// classification has nothing to add.
	if errors.Is(cause, ErrProviderUnavailable) {
		return fmt.Errorf("LLM error: %w", cause)
	}

	var failure provider.Failure
	if cause != nil {
		failure = provider.ClassifyFailure(cause)
	} else {
		failure = provider.ClassifyFailureText(msg)
	}

	if failure.Kind == provider.FailureRateLimited {
		// A provider that read its own 429 hands us the wait as a number, taken
		// from the header the message text never carries. Prefer it, and fall
		// back to reading the text when the provider stated nothing.
		if failure.RetryAfter > 0 {
			return newRateLimitError(failure.RetryAfter, true, msg, cause)
		}
		wait, stated := parseRetryWaitFromMsg(msg)
		return newRateLimitError(wait, stated, msg, cause)
	}
	return &LLMError{Failure: failure, Message: "LLM error: " + msg, Cause: cause}
}

// newRateLimitError stamps a stated wait with the wall-clock time it expires,
// which is what the rest of the conversation and the user-facing report need. A
// wait nobody stated is left unstamped: it is a guess, and a guess must not
// stand over anything.
func newRateLimitError(wait time.Duration, stated bool, msg string, cause error) *RateLimitError {
	err := &RateLimitError{Wait: wait, Message: "LLM error: " + msg, Cause: cause}
	if stated {
		err.ResetAt = time.Now().Add(wait)
	}
	return err
}

// providerUnavailableDetail returns the credential resolver's own explanation
// from an error wrapping ErrProviderUnavailable: everything the LLM caller
// appended after the sentinel. Only the resolver knows which of the several
// user-fixable states this is ("no API key configured", "codex access token is
// expired; sign in with the ChatGPT app…"), and Guard B's lead can't convey it.
// The text is located by the sentinel rather than by trimming a prefix because
// the error reaches Guard B already wrapped (classifyLLMError, delivery). An
// error carrying nothing beyond the sentinel yields "".
func providerUnavailableDetail(err error) string {
	if err == nil {
		return ""
	}
	marker := ErrProviderUnavailable.Error() + ": "
	raw := err.Error()
	i := strings.Index(raw, marker)
	if i < 0 {
		return ""
	}
	return strings.TrimSpace(raw[i+len(marker):])
}

// processLLMResponse handles the LLM response blocks.
// Returns true if the strategy loop should continue.
//
// IMPORTANT: Text and thinking blocks are NOT processed here. They are added
// during streaming via processStreamChunk. The blocks array contains raw
// chunks (one per streamed piece), not merged content blocks, so we cannot
// match them reliably.
func (r *run) processLLMResponse(response *LLMResponse) (bool, error) {
	var toolUseBlocks []LLMResponseBlock
	for _, block := range response.Blocks {
		switch block.Type {
		case provider.ContentBlockTypeText, provider.ContentBlockTypeThinking:
			// Already added during streaming via processStreamChunk.
			continue
		case provider.ContentBlockTypeToolUse:
			toolUseBlocks = append(toolUseBlocks, block)
		}
	}

	if len(toolUseBlocks) == 0 {
		return false, nil
	}

	// Every side effect the agent has starts below, so the @turn snapshot it is
	// measured against has to be taken first.
	r.awaitTurnSnapshot()

	// Categorize and execute tools:
	//   Meta tools    → no tool-action, execute in worker (drop_context_items)
	//   create_thread → creates thread item, returns immediately (reducer dispatches child)
	//   Async tools   → tool-action created, browser executes (bash, glob, etc.)
	hasAsyncTools := false
	landing := r.landing()
	for _, block := range toolUseBlocks {
		// A delegated run told to report may still reach for a tool, since the
		// tools stay in its request to keep the prompt cache (landingRefusesTools).
		// The call is answered, not run, and the next turn offers no tools.
		if landing {
			r.addMetaToolResult(block.ID, block.Name, block.Input, landingRefusal, true)
			r.t.runBudget.refused = true
			continue
		}

		if !r.toolWasOfferedThisTurn(block.Name) {
			content := fmt.Sprintf("Tool %q wasn't available in this thread, so it wasn't run.", block.Name)
			r.addMetaToolResult(block.ID, block.Name, block.Input, content, true)
			continue
		}
		r.noteToolUsed(block.Name)

		// fresh_context must be the response's only call: a note written beside
		// other calls is written before their results exist. Only it is refused;
		// the others run, wherever they stand in the response.
		if block.Name == freshContextToolName && len(toolUseBlocks) > 1 {
			r.addMetaToolResult(block.ID, block.Name, block.Input, freshContextSiblingsRefusal, true)
			continue
		}

		if isMetaTool(block.Name) {
			if err := r.executeMetaTool(block.ID, block.Name, block.Input); err != nil {
				r.log.Error("Meta tool execution failed: %v", err)
			}
			continue
		}

		// create_thread: creates thread item + user message, returns
		// immediately. hasIncompleteThreads triggers awaiting_llm. The
		// toolUseID/toolName/toolInput are stamped onto the thread item so
		// buildMessages can reconstruct the assistant tool_use + user
		// tool_result pair on the parent's next turn — without this the
		// parent LLM has no record that it spawned a thread and re-does the work.
		if block.Name == "create_thread" {
			if err := r.executeCreateThread(block.ID, block.Name, block.Input); err != nil {
				r.log.Error("Thread creation failed: %v", err)
				// Answered, so the model can correct the call.
				r.addMetaToolResult(block.ID, block.Name, block.Input, "Error: "+err.Error(), true)
			}
			continue
		}

		// Delegating tool: ask the engine to build a subthread spec. A spec
		// spawns a delegated child (parked like create_thread — the run it
		// starts becomes this tool_use's result); a null/timeout falls through
		// to the ordinary client-side tool-action below.
		if r.tryDelegateTool(block.ID, block.Name, block.Input) {
			continue
		}

		r.addToolAction(block.ID, block.Name, block.Input, block.Metadata)
		hasAsyncTools = true
	}

	if hasAsyncTools {
		// This turn produced tool-actions that the engine (the single tool
		// executor) must run. Command it: driveToolActions pushes the doc state
		// and dispatches evaluate-tool / execute-tool for each non-terminal
		// tool-action, rather than relying on the engine to auto-load on an
		// incidental sync (racy → the "tools stuck" wedge). The reducer pass does
		// the driving, on the run loop, once this turn has handed it back.
		r.requestReconcile(reconcileToolsCommanded)
	}

	return true, nil
}

func (r *run) addToolAction(toolUseID, toolName string, toolInput json.RawMessage, metadata map[string]any) {
	r.log.Tool(toolName, toolSummary(toolName, toolInput))
	msg := ConversationItem{
		Type:      ItemTypeToolAction,
		ItemID:    generateItemID(),
		ToolUseID: toolUseID,
		ToolName:  toolName,
		ToolInput: toolInput,
		// State is left undefined (= needs evaluation): the frontend determines
		// whether approval is needed based on the plugin manifest.
		Timestamp:    time.Now().Format(time.RFC3339),
		ProviderData: metadata,
	}
	r.appendTargetMessage(msg)
}

// hasAssistantText reports whether the response carries any non-empty text
// block (as opposed to only thinking / tool_use blocks).
func hasAssistantText(response *LLMResponse) bool {
	for _, block := range response.Blocks {
		if block.Type == provider.ContentBlockTypeText && block.Content != "" {
			return true
		}
	}
	return false
}

// addThinkingMessage adds a thinking message to the conversation for UI
// feedback, returning its item id.
func (r *run) addThinkingMessage(text string) string {
	msg := ConversationItem{
		Type:      ItemTypeThinking,
		ItemID:    generateItemID(),
		Content:   text,
		Timestamp: time.Now().Format(time.RFC3339),
	}
	r.appendTargetMessage(msg)
	return msg.ItemID
}

// addMetaToolResult adds a meta tool result to the conversation for LLM
// context, returning its item id.
func (r *run) addMetaToolResult(toolUseID, toolName string, toolInput json.RawMessage, content string, isError bool) string {
	result := map[string]any{
		keyContent: content,
		keyIsError: isError,
	}
	resultJSON, _ := json.Marshal(result)

	msg := ConversationItem{
		Type:      ItemTypeMetaToolResult,
		ItemID:    generateItemID(),
		ToolUseID: toolUseID,
		ToolName:  toolName,
		ToolInput: toolInput,
		Result:    resultJSON,
		IsError:   isError,
		Timestamp: time.Now().Format(time.RFC3339),
	}
	r.appendTargetMessage(msg)
	return msg.ItemID
}

// =============================================================================
// ID GENERATION
// =============================================================================

var idCounter atomic.Int64

// IDs carry a fixed-width counter so the estimated size of a request envelope
// is stable for a given logical request: admission packing, budget preflight,
// and dispatch each regenerate IDs, and an unpadded counter changes the
// estimate by a token whenever it crosses a power of ten.
func generateItemID() string {
	id := idCounter.Add(1)
	return fmt.Sprintf("msg_%d_%09d", time.Now().UnixMilli(), id)
}

func generateRequestID() string {
	id := idCounter.Add(1)
	return fmt.Sprintf("req_%d_%09d", time.Now().UnixMilli(), id)
}

func generateTransactionID() string {
	id := idCounter.Add(1)
	return fmt.Sprintf("txn_%d_%09d", time.Now().UnixMilli(), id)
}

// toolSummary extracts a concise one-line summary from tool input JSON for the
// debug tool-log line. It is deliberately tool-agnostic: rather than hardcoding
// JS-plugin tool names in Go, it probes a small set of common input keys in
// priority order, then falls back to a count for batch/array-valued inputs.
func toolSummary(_ string, input json.RawMessage) string {
	var m map[string]any
	if err := json.Unmarshal(input, &m); err != nil {
		return ""
	}

	truncate := func(s string, max int) string {
		if len(s) <= max {
			return s
		}
		return s[:max] + "…"
	}

	// Probe common single-value string keys in priority order (file ops,
	// bash, glob/grep/search, web tools, thread/plan).
	for _, key := range []string{keyFilePath, keyCommand, keyPattern, keyQuery, keyURL, keyGoal, keyTitle, keyPath} {
		if v, ok := m[key].(string); ok && v != "" {
			return truncate(v, 80)
		}
	}

	// Fall back to a count for array-valued batch inputs.
	for _, key := range []string{keySearches, keyFiles, keyEdits} {
		if arr, ok := m[key].([]any); ok {
			return fmt.Sprintf("%d %s", len(arr), key)
		}
	}

	return ""
}
