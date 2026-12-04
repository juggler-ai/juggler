//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// A saturated Mac can go a minute without running the engine at all, because
// WebKit keeps a hidden page's process at the background tier. The engine is
// healthy and runs its queued commands when it is next given the CPU, so a tool
// failed in the meantime runs after the model was told it had not.

// TestStarvedEngine_HoldCountsServedTime: the hold on a mute engine runs only
// while the engine's tier is being run.
func TestStarvedEngine_HoldCountsServedTime(t *testing.T) {
	for _, tc := range []struct {
		name   string
		served time.Duration // how much of the silence the tier was run for
		want   string
	}{
		{"starved", 0, StateApproved},
		{"served", 2 * engineUnprovenHold, StateCompleted},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newReattachHarness(t, "conv-engine-hold-"+tc.name)
			insertApprovedTool(h)
			var tier time.Duration
			h.w.SetEngineTierClock(func() time.Duration { return tier })
			h.w.tools.redriveAfter = 0

			h.w.driveToolActions()
			quietSince := time.Now().Add(-2 * engineUnprovenHold)
			h.w.tools.entry("tu-1").firstDispatchedAt = quietSince
			h.w.tools.entry("tu-1").lastDispatchedAt = quietSince
			tier += tc.served

			driveToEscalation(h, traceNothing)
			h.flush(t)

			it, ok := findToolItem(h.w.currentRun().getTargetItems(), "tu-1")
			if !ok || it.State != tc.want {
				t.Fatalf("after %s of silence, %s of it served: state=%q (ok=%v), want %q",
					2*engineUnprovenHold, tc.served, it.State, ok, tc.want)
			}
			// execute-tool had gone out, so the engine may yet run it.
			if text := toolResultText(h.w.currentRun().buildMessages(nil), "tu-1"); strings.Contains(text, "Nothing ran") {
				t.Fatalf("the model was told a commanded tool had not run: %q", text)
			}
		})
	}
}

// TestWakingEngine_StaleEvaluateAnswersAreNotEngagement: an engine waking from
// starvation answers the evaluate-tool commands queued before the execute-tool
// it is about to carry out. Those say nothing about the execute-tool, so they
// must not end the hold on it.
func TestWakingEngine_StaleEvaluateAnswersAreNotEngagement(t *testing.T) {
	h := newReattachHarness(t, "conv-engine-stale-evaluate")
	insertApprovedTool(h)
	driveToEscalation(h, traceNothing)

	h.w.tools.recordTrace("tu-1", "evaluate-noact", "already-evaluated", time.Now())
	h.w.driveToolActions()
	h.flush(t)

	if it, ok := findToolItem(h.w.currentRun().getTargetItems(), "tu-1"); !ok || it.State != StateApproved {
		t.Fatalf("an answer to an earlier evaluate-tool failed the tool the engine was about to run: state=%q (ok=%v)", it.State, ok)
	}
}

// TestToolResultReachesModelWhateverTheState: the engine's claim of a tool can
// win the state over the worker's failure of it, leaving the call running with a
// result. The result is what the model is told.
func TestToolResultReachesModelWhateverTheState(t *testing.T) {
	h := newReattachHarness(t, "conv-result-beside-running")
	h.w.doc.InsertMessage(0, ConversationItem{
		Type: ItemTypeToolAction, ItemID: "ta-1", ToolUseID: "tu-1",
		ToolName: "bash", State: StateRunning,
		Result: json.RawMessage(`{"content":"the engine never answered","isError":true}`),
	})

	if got := toolResultText(h.w.currentRun().buildMessages(nil), "tu-1"); got != "the engine never answered" {
		t.Fatalf("live request sent %q in place of the call's result", got)
	}
	it, _ := findToolItem(h.w.currentRun().getTargetItems(), "tu-1")
	if got := toolResultWire(it)["content"]; got != "the engine never answered" {
		t.Fatalf("snapshot sent %q in place of the call's result", got)
	}
}
