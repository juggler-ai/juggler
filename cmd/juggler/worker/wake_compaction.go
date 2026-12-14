//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import "time"

// Compacting again after the machine wakes up.
//
// A conversation is compacted when a message is about to go out and admission
// says it no longer fits. A laptop that sleeps between tasks never sends that
// message: the app is closed with the lid and reopened hours later, and the
// conversation it left behind is carried straight into the next turn. So
// someone who works in bursts — sleep, wake, one more task, sleep — can grow a
// conversation far past its window without a single automatic fold, while
// someone who quits the app nightly gets one at every launch.
//
// The process was never restarted, so nothing at startup would notice. Two
// things do: the OS's own wake notification (syswake, already wired for
// cancelling LLM calls whose connection died with the machine), and the
// liveness clock's measured freeze, which is the only signal left when the OS
// does not report the wake. Both arrive here.
//
// A wake is not a restart, so the trigger is conservative: the machine has to
// have been away for wakeFoldMinFreeze, and the conversation has to be over
// wakeFoldFraction of its window. A short sleep between two quick messages, or
// a conversation with ample room, does nothing.

const (
	// wakeFoldMinFreeze is how long the machine must have been away for a
	// measured gap to count as a boundary between working sessions. Long
	// enough that a scheduler hiccup or a stop-the-world pause is not a wake;
	// short enough to catch a lunch break. The OS's own notification needs no
	// threshold.
	wakeFoldMinFreeze = 2 * time.Minute

	// wakeFoldFraction is the share of the window a conversation must have
	// reached for a wake to fold it. Above the ceiling admission asks for at a
	// natural break, so the fold frees real room, and below the hard window, so
	// the fold happens before the next request would be refused.
	wakeFoldFraction = 0.75

	// wakeFoldCooldown keeps a machine that wakes repeatedly within a few
	// minutes — a flaky lid switch, a monitor standby — from folding on each.
	wakeFoldCooldown = 30 * time.Minute
)

// wakeFoldRequest carries a wake to the run goroutine, which owns the document
// and is the only place a fold may start. It is sent from a timer or from the
// OS's wake callback, neither of which may block on the run loop.
type wakeFoldRequest struct {
	// awayMs is how long the machine was away, for the log line.
	awayMs int64
	// at is when the wake was observed, used for the cooldown.
	at int64
}

// requestWakeFold asks the run goroutine to consider a fold. Safe from any
// goroutine; a wake whose predecessor is still waiting is folded in with it,
// which is what a burst of wake notifications should do anyway.
func (r *run) requestWakeFold(awayMs int64) {
	select {
	case r.t.wakeFold <- wakeFoldRequest{awayMs: awayMs, at: time.Now().UnixMilli()}:
	default:
	}
}

// queueWakeFold is the OS's "the machine resumed" notification. It needs no
// duration: the OS only sends it for a real sleep.
func (r *run) queueWakeFold() {
	r.requestWakeFold(0)
}

// noteMeasuredFreeze turns the liveness clock's measurement into the same
// request, for machines whose wake the OS never reports. Runs on the run
// goroutine.
func (r *run) noteMeasuredFreeze(freezes []freezeSpan) {
	var longest int64
	for _, f := range freezes {
		if f.ms > longest {
			longest = f.ms
		}
	}
	if longest < wakeFoldMinFreeze.Milliseconds() {
		return
	}
	r.requestWakeFold(longest)
}

// handleWakeFold runs on the run goroutine: it decides whether the wake should
// fold the conversation, and starts one if so.
func (r *run) handleWakeFold(req wakeFoldRequest) {
	if !r.autoCompactEnabled() {
		return
	}
	if last := r.t.wakeFoldAt.Load(); last != 0 && req.at-last < wakeFoldCooldown.Milliseconds() {
		return
	}
	// A conversation with a turn in flight is folding already, or will be when
	// that turn's next request is refused; two folds at once would race.
	// The ambient turn is the run handling this wake, so it does not count.
	if len(r.sched.runs()) > 0 {
		return
	}
	info := r.resolveContextWindow()
	if info.WindowTokens <= 0 {
		return
	}
	window := int64(info.WindowTokens)
	reserve := int64(info.ReserveTokens)
	items := r.getTargetItems()

	// How full the conversation is: the provider's own count when the newest
	// round-trip measured one, otherwise the same estimator admission uses.
	used, approximate := r.meterContext()
	if used <= 0 {
		used, approximate = estimateItemsWireTokens(items, items), true
	}
	if used+reserve < int64(float64(window)*wakeFoldFraction) {
		if approximate {
			r.log.Info("[compaction] woke after %s with about %d of %d tokens in use; below the wake threshold",
				time.Duration(req.awayMs)*time.Millisecond, used, window)
		}
		return
	}
	envelope := max(0, used-estimateItemsWireTokens(items, items))
	// Worth folding only if there is history to fold. A conversation of standing
	// context and one huge message has nothing, whatever the estimator says
	// about its size; the fold itself decides how much room it frees.
	foldable := 0
	for _, it := range items {
		if isConversationalItemType(it.Type) && !pendingCompactionFold(it) {
			foldable++
		}
	}
	if foldable < 2 {
		return
	}
	r.log.Info("[compaction] the machine woke after %s with %d of %d tokens in use; folding before the next task",
		time.Duration(req.awayMs)*time.Millisecond, used, window)
	// No other run may be live: a fold rewrites shared ancestry. The wake
	// itself arrives on the ambient run, which owns nothing.
	if len(r.sched.runs()) > 0 {
		return
	}
	model, err := validateCompactionModel(r.resolveModelConfig(), "wake compaction")
	if err != nil {
		r.log.Info("[compaction] a wake fold was not possible: %v", err)
		return
	}
	if outcome, err := r.foldToFit(nil, model, window, reserve, envelope); err != nil {
		r.log.Error("[compaction] the wake fold did not complete: %v", err)
		return
	} else if !outcome.Changed {
		r.log.Info("[compaction] the wake found nothing it could fold")
		return
	}
	// Only a wake that reached the fold starts the cooldown: one below the
	// threshold leaves nothing to space out.
	r.t.wakeFoldAt.Store(req.at)
}

// drainWakeFold runs any wake waiting on this tick. A tick is the run loop's
// regular pause between turns, so a fold starting here never interrupts work
// the way one starting mid-dispatch could.
func (r *run) drainWakeFold() {
	for {
		select {
		case req := <-r.t.wakeFold:
			r.handleWakeFold(req)
		default:
			return
		}
	}
}
