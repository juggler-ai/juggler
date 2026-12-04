//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import "time"

// toolCommandState is the per-toolUseId bookkeeping for the level-based
// command-driven tool lifecycle. driveToolActions re-dispatches a tool's command
// (evaluate-tool for "", execute-tool for approved) whenever the doc state still
// demands one and it has not been dispatched at that state within the re-drive interval.
//
// Doc-state progression is the "engine acted" signal — the idempotent engine
// handlers (handleNewToolAction's ifState CAS, claimRunning's compare-and-set)
// make a redundant command a harmless no-op — so there is no ack, in-flight latch,
// or watchdog timer. The age test is BOTH the per-tick anti-spam dedup and the
// recovery for a silently-dropped command, and one attempts cap escalates a
// permanently-unhandled command to a terminal error instead of waiting forever.
type toolCommandState struct {
	// dispatchedState is the state the last command for this id was sent at.
	// dispatchedStateSet distinguishes a real "" (StateUnevaluated) dispatch from
	// "never dispatched", so a never-dispatched tool still gets its first command.
	dispatchedState    string
	dispatchedStateSet bool

	// lastDispatchedAt stamps the last dispatch so shouldRedrive can suppress a
	// re-dispatch at the same state until the re-drive interval has elapsed. Tests force
	// staleness by shrinking the tracker's redriveAfter, not by poking this.
	lastDispatchedAt time.Time

	// dispatches counts every command sent for this id, across delivery phases. It
	// is the ordering the "did the engine answer" tests are expressed in, and it
	// is a count rather than a clock reading on purpose: time.Now() is only as
	// fine as the platform tick — on Windows it comes from a counter updated every
	// ~1-15ms — so a trace answering a dispatch at once carries the SAME instant
	// as the dispatch it answers, and no comparison of stamps can separate an
	// engine replying immediately from one that never replied at all. Counting
	// dispatches asks the question directly: which commands had gone out by the
	// time the trace arrived.
	dispatches int

	// lastTracedAt stamps when an engine-trace naming THIS toolUseId last arrived
	// (recordTrace, from handleEngineTrace). Every engine-side handler traces with
	// the toolUseId it acted on — the acting paths (execute-claim/start/done) and
	// the declining ones (evaluate-noact/execute-noact) alike — so a trace here is
	// the only evidence that a command for this tool reached a handler at all.
	// Zero until the first trace for the id. Diagnostic: the escalation verdict
	// reads the two classified counters below.
	lastTracedAt time.Time

	// engagedAtDispatch records the dispatch count as of the last trace that
	// proves the engine reached THIS tool — it claimed it, ran it, or declined for
	// a reason about the tool itself. This, not lastTracedAt, is what
	// answeredSincePrevDispatch weighs, because a decline about the engine's own
	// readiness proves the opposite of engagement. Zero until such a trace lands.
	engagedAtDispatch int

	// unreachableAtDispatch / lastUnreachableReason record the dispatch count as
	// of the last trace declining the command because the engine could not reach
	// the tool at all (engineUnreachableReasons), and the reason it gave. Kept
	// apart from engagedAtDispatch so a tool waiting on an engine that is still
	// loading its conversation is held rather than blamed, and so the escalation
	// message can name the reason it was given.
	unreachableAtDispatch int
	lastUnreachableReason string

	// inFlightAtDispatch / lastInFlightReason record the dispatch count as of the
	// last trace saying the engine already has this tool in hand and is still
	// working on it (engineInFlightReasons), and the reason it gave. Such a trace
	// also resets attempts, so only the engineInFlightCeiling bounds it; these
	// fields are what lets the worker tell that ceiling apart from the cap.
	inFlightAtDispatch int
	lastInFlightReason string

	// firstDispatchedAt stamps when the CURRENT delivery phase began — the first
	// dispatch at this state. It bounds how long an unproven engine is waited out
	// (engineUnprovenHold), so a tool is never held indefinitely no matter how
	// long the engine stays unreachable.
	firstDispatchedAt time.Time

	// starved is how much of the current delivery phase the engine's scheduling
	// tier was not run for, and tierAtDispatch the tier clock's reading at the
	// last dispatch, which it is measured from. See phaseAge.
	starved        time.Duration
	tierAtDispatch time.Duration

	// attempts counts consecutive unanswered-or-declined dispatches at the current
	// dispatchedState; past maxToolCommandAttempts the tool is escalated to a
	// terminal error. Reset to 1 whenever the demanded state changes (a fresh
	// delivery phase), and to 0 by an in-flight answer (recordTrace), which is
	// progress rather than a failed attempt.
	attempts int

	// heldNoted records that this delivery phase has already announced itself as
	// held past the attempts cap, so the announcement is made once rather than on
	// every re-drive. Cleared with the phase.
	heldNoted bool
}

// toolCommandTracker owns the tool-command bookkeeping. Every access happens on
// the worker's run goroutine (driveToolActions and the reattach/reset paths all
// run there), so it carries no lock of its own; every method asserts it
// (actor_guard.go).
type toolCommandTracker struct {
	// toolActor is the worker's actor guard; nil for a tracker built bare.
	toolActor *actorGuard
	byID      map[string]*toolCommandState
	// redriveAfter is how long a command still stuck at the state it was last
	// sent at waits before shouldRedrive allows it again. A field (defaulting to
	// defaultRedriveInterval) so tests can shrink it to force staleness.
	redriveAfter time.Duration
	// tierClock reads how long the engine's scheduling tier has been run in all
	// (workerDeps.engineTierClock), or is nil where nothing measures it.
	tierClock func() time.Duration
}

func newToolCommandTracker(actor *actorGuard) *toolCommandTracker {
	return &toolCommandTracker{toolActor: actor, byID: map[string]*toolCommandState{}, redriveAfter: defaultRedriveInterval}
}

// setTierClock sets the clock recordDispatch measures starvation by.
func (t *toolCommandTracker) setTierClock(fn func() time.Duration) {
	t.toolActor.assertActor("the tool-command tracker")
	t.tierClock = fn
}

// lookup returns id's state, or nil, asserting the caller is the actor. Every
// method reaches the table through here or entry.
func (t *toolCommandTracker) lookup(id string) *toolCommandState {
	t.toolActor.assertActor("the tool-command tracker")
	return t.byID[id]
}

// entry returns the mutable state for id, creating a zero entry if absent.
func (t *toolCommandTracker) entry(id string) *toolCommandState {
	s := t.lookup(id)
	if s == nil {
		s = &toolCommandState{}
		t.byID[id] = s
	}
	return s
}

// resetAll drops bookkeeping for every tool. Used on engine reattach: the new
// engine has observed none of this conversation's commands, so every non-terminal
// tool-action must be dispatched afresh against it.
func (t *toolCommandTracker) resetAll() {
	t.toolActor.assertActor("the tool-command tracker")
	t.byID = map[string]*toolCommandState{}
}

// clear drops all bookkeeping for id (the full-reset sites: escalation-to-failed,
// user-triggered retry, per-tool reattach reset). The next drive treats the id as
// never-dispatched.
func (t *toolCommandTracker) clear(id string) {
	t.toolActor.assertActor("the tool-command tracker")
	delete(t.byID, id)
}

// commandedAt reports whether the last command sent for id was sent at state.
// For StateApproved that means execute-tool has gone out: the engine may be
// about to claim the call, so only the cancel path may stop it.
func (t *toolCommandTracker) commandedAt(id, state string) bool {
	s := t.lookup(id)
	return s != nil && s.dispatchedStateSet && s.dispatchedState == state
}

// noteHeld reports whether this is the first time in the current delivery phase
// that id has been found held past the attempts cap, so the hold is announced
// once rather than on every re-drive.
func (t *toolCommandTracker) noteHeld(id string) bool {
	s := t.entry(id)
	if s.heldNoted {
		return false
	}
	s.heldNoted = true
	return true
}

// shouldRedrive reports whether id needs a command dispatched for state now. A
// never-dispatched id — or one whose demanded state changed since its last
// dispatch — is dispatched immediately; a re-dispatch at the SAME state is
// suppressed until interval has elapsed since the last dispatch (the anti-spam
// dedup that also recovers a silently-dropped command once it goes stale).
func (t *toolCommandTracker) shouldRedrive(id, state string, now time.Time) bool {
	s := t.lookup(id)
	if s == nil || !s.dispatchedStateSet || s.dispatchedState != state {
		return true
	}
	return now.Sub(s.lastDispatchedAt) >= t.redriveAfter
}

// recordDispatch records a just-sent command for id at state, stamped now, and
// returns the resulting attempt count at that state. Attempts reset to 1 when the
// state differs from the last dispatch (a new delivery phase), else increment.
// The dispatch count spans phases, since it orders traces against commands rather
// than measuring a phase.
func (t *toolCommandTracker) recordDispatch(id, state string, now time.Time) int {
	s := t.entry(id)
	var tier time.Duration
	if t.tierClock != nil {
		tier = t.tierClock()
	}
	if !s.dispatchedStateSet || s.dispatchedState != state {
		s.dispatchedState, s.dispatchedStateSet, s.attempts = state, true, 1
		s.firstDispatchedAt = now
		s.starved = 0
		s.heldNoted = false
	} else {
		s.attempts++
		if t.tierClock != nil {
			s.starved += max(now.Sub(s.lastDispatchedAt)-(tier-s.tierAtDispatch), 0)
		}
	}
	s.tierAtDispatch = tier
	s.dispatches++
	s.lastDispatchedAt = now
	return s.attempts
}

// engineUnreachableReasons are the `reason` values an engine no-act trace
// carries when the engine could not reach the tool AT ALL: it holds no loaded
// copy of the conversation, no thread in the copy it holds owns the tool, or the
// tool-action map is missing. Every other reason ('in-flight',
// 'already-executing') means the engine did reach the tool and is working on it.
//
// The distinction decides who is blamed. All of these are declines, so they all
// prove the engine is alive and running handlers — but they are declines about
// the ENGINE's own readiness, not about the tool, and the identical command
// re-driven once it finishes loading succeeds. Counting them as answers makes
// the engine's loading window read as a tool that "never carried out" its
// command, and fails a tool that was about to run.
//
// This is a wire contract with the engine: the strings are the `reason` fields
// of the evaluate-noact/execute-noact traces in
// web/js/services/worker-manager-protocols.js (handleEvaluateTool,
// handleExecuteTool). TestEngineNoActReasons_AreAllClassified reads that file
// and fails if a reason appears there that this table has never heard of, so a
// new no-act exit cannot silently default to "the tool's fault".
var engineUnreachableReasons = map[string]bool{
	engineReasonConvNotLoaded: true,
	"no-thread":               true,
	"no-ymap":                 true,
}

// engineReasonConvNotLoaded is the one no-act reason that is about the
// CONVERSATION rather than the tool: the engine holds no loaded copy of it. The
// other unreachable reasons say the engine has the document but could not find
// the tool within it, so only this one invalidates what the worker believes the
// engine's document contains (handleEngineTrace → engineSession.forgetDocument).
const engineReasonConvNotLoaded = "conv-not-loaded"

// engineInFlightReasons are the no-act `reason` values that mean the engine
// already holds this tool and is still working on it: 'in-flight' (an
// evaluation of it is still running, typically awaiting action.prepare()) and
// 'already-executing' (its executor is still running it). The re-driven command
// is declined only because the first one is still being carried out.
//
// That is progress, not a failed attempt, so it resets the attempts count
// instead of adding to it — otherwise a tool whose evaluation or run simply
// takes longer than maxToolCommandAttempts re-drives (as it does on a slow core)
// is failed while the engine is still working on it, and the result the engine
// was about to write is thrown away. It still counts as engagement: the engine
// reached the tool, so no unproven hold applies, and an engine that goes silent
// afterwards is weighed like any other. The bound on an engine that says this
// forever is engineInFlightCeiling.
//
// Same wire contract as engineUnreachableReasons, checked by the same test.
var engineInFlightReasons = map[string]bool{
	"in-flight":         true,
	"already-executing": true,
}

// engineSettledReasons are the no-act `reason` values that mean the engine
// reached the tool and found nothing left for this command to do:
// 'already-evaluated' (an evaluate-tool for a call already ruled on, or carrying
// a result) and 'has-result' (an execute-tool for a call carrying a result,
// which is finished whatever its state reads). The worker's doc is behind the
// engine's, or the call's state disagrees with its result, which the walk
// settles (settledFromResult).
//
// They count as answers — the engine engaged with the tool, so no unproven hold
// applies — but unlike engineInFlightReasons they do not reset the attempts
// count: the engine is not working on the tool, so a phase that goes on hearing
// this is not progress. recordTrace gives them the default engagement handling;
// the table exists so that is a decision rather than a default.
//
// Same wire contract as engineUnreachableReasons, checked by the same test.
var engineSettledReasons = map[string]bool{
	engineReasonAlreadyEvaluated: true,
	"has-result":                 true,
}

// engineReasonAlreadyEvaluated answers an evaluate-tool only, so for a call
// whose execute-tool has gone out it is the answer to an earlier command
// (recordTrace).
const engineReasonAlreadyEvaluated = "already-evaluated"

// engineLivenessOnlyEvents are engine traces that prove the engine received a
// command and nothing more. They are stamped as liveness — the engine is alive
// and running handlers — but must NOT count as engagement with the tool.
//
// The distinction is the 60-second unproven hold. Engagement means the engine
// reached this tool and is working on it, which is what licenses the worker to
// stop holding and fail the tool at the attempt cap. A trace emitted on ARRIVAL
// proves only that the command landed; the engine may then spend a minute inside
// its own preamble, waiting on a conversation load, having reached no tool at
// all. Counting arrival as engagement would remove the hold for every tool in
// the system and fail tools that were about to run.
var engineLivenessOnlyEvents = map[string]bool{
	// Emitted at the top of handleEvaluateTool/handleExecuteTool, before the
	// preamble. Its whole purpose is to timestamp arrival separately from work.
	"command-recv": true,
	// Emitted from inside the preamble, reporting that it is slow. An engine
	// still loading has by definition not reached the tool.
	"preamble-slow": true,
}

// engineStartEvents are the acting traces that mean the engine has begun the
// work on this tool: its evaluation or its run is under way. They carry no
// reason, but say what the in-flight no-acts (engineInFlightReasons) say — the
// engine has the tool and is working on it — so they are progress in the same
// way: they reset the attempts count. Without that, a tool that a starved engine
// reaches only after the attempts cap (the unproven hold having kept it) is
// failed at the very next re-drive, while the engine is working on it.
var engineStartEvents = map[string]bool{
	"evaluate-start": true,
	"execute-start":  true,
}

// recordTrace stamps the arrival of an engine-trace naming id, classifying it by
// the trace's event and `reason` field ("" for the acting traces, which carry
// none). Only ids already under command are stamped: a trace for anything else is
// diagnostic-only, and creating an entry for it would leak one map entry per
// tool ever traced.
func (t *toolCommandTracker) recordTrace(id, event, reason string, now time.Time) {
	s := t.lookup(id)
	if s == nil {
		return
	}
	s.lastTracedAt = now
	if engineLivenessOnlyEvents[event] {
		return
	}
	// An engine catching up answers the evaluate-tools queued ahead of the
	// execute-tool it has yet to reach, which says nothing about the latter.
	if reason == engineReasonAlreadyEvaluated && s.dispatchedState == StateApproved {
		return
	}
	if engineUnreachableReasons[reason] {
		s.unreachableAtDispatch, s.lastUnreachableReason = s.dispatches, reason
		return
	}
	if engineInFlightReasons[reason] {
		s.inFlightAtDispatch, s.lastInFlightReason = s.dispatches, reason
		s.attempts = 0
	}
	if engineStartEvents[event] {
		s.attempts = 0
	}
	s.engagedAtDispatch = s.dispatches
}

// answeredSincePrevDispatch reports whether the engine ENGAGED with THIS tool
// since the dispatch before the most recent one — i.e. whether the engine is
// still answering for this tool right now, rather than having answered once
// early in the phase and gone silent since.
//
// "Since the dispatch before the most recent one" has to be the previous one:
// driveToolActions calls recordDispatch before deciding whether to escalate, so
// at the decision point the latest dispatch is the one just sent, which nothing
// could have answered yet. The previous dispatch is the most recent one the
// engine has had a full re-drive interval to answer, so a trace that arrived once
// dispatches had reached at least that count is an answer to it.
//
// This is the difference between the escalation verdicts, so it is deliberately
// per-tool, deliberately recent, and deliberately blind to the unreachable
// declines. A conversation-wide "has the engine said anything" test is satisfied
// by a sibling tool in the same parallel batch; an "anything since the phase
// began" test is satisfied by one trace in the first millisecond of a 30-second
// phase, which is exactly what a suspended engine leaves behind; and a test that
// counts any trace at all is satisfied by an engine repeating that it cannot
// find the conversation, which is a statement about the engine, not the tool.
func (t *toolCommandTracker) answeredSincePrevDispatch(id string) bool {
	s := t.lookup(id)
	if s == nil || s.engagedAtDispatch == 0 {
		return false
	}
	return s.engagedAtDispatch >= s.dispatches-1
}

// unreachableSincePrevDispatch reports whether the engine's most recent word on
// THIS tool, since the dispatch before the last, was that it could not reach it
// (engineUnreachableReasons), along with the reason it gave. An engine that
// declined that way and has since fallen silent is not "currently unreachable" —
// it is mute, and the shorter mute hold applies.
func (t *toolCommandTracker) unreachableSincePrevDispatch(id string) (bool, string) {
	s := t.lookup(id)
	if s == nil || s.unreachableAtDispatch == 0 {
		return false, ""
	}
	if s.unreachableAtDispatch < s.dispatches-1 {
		return false, ""
	}
	return true, s.lastUnreachableReason
}

// inFlightSincePrevDispatch reports whether the engine's word on THIS tool,
// since the dispatch before the last, was that it is still working on it
// (engineInFlightReasons), along with the reason it gave. Measured like
// unreachableSincePrevDispatch, so an engine that said so once and fell silent
// reads as mute, not as still in flight.
func (t *toolCommandTracker) inFlightSincePrevDispatch(id string) (bool, string) {
	s := t.lookup(id)
	if s == nil || s.inFlightAtDispatch == 0 {
		return false, ""
	}
	if s.inFlightAtDispatch < s.dispatches-1 {
		return false, ""
	}
	return true, s.lastInFlightReason
}

// lastTracedAt returns when an engine-trace naming id last arrived, or the zero
// time if none ever has. Diagnostic only — the escalation verdict uses
// answeredSincePrevDispatch, which also weighs recency.
func (t *toolCommandTracker) lastTracedAt(id string) time.Time {
	if s := t.lookup(id); s != nil {
		return s.lastTracedAt
	}
	return time.Time{}
}

// phaseAge returns how long the current delivery phase for id has lasted, up to
// its last dispatch at now, less the time the engine's scheduling tier was not
// being run. A saturated Mac can leave a healthy engine unrun for a minute, and
// it carries out its queued commands when it is next run — so a tool failed for
// that silence runs after the model was told it had not. The server counts the
// engine's silence the same way (server/engine_liveness.go).
func (t *toolCommandTracker) phaseAge(id string, now time.Time) time.Duration {
	s := t.lookup(id)
	if s == nil || s.firstDispatchedAt.IsZero() {
		return 0
	}
	return now.Sub(s.firstDispatchedAt) - s.starved
}
