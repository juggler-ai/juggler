//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"

	"juggler/cmd/juggler/providers/provider"
)

// Compacting at a natural break. The ordinary ceiling is crossed wherever the
// conversation happens to be, often midway through a step whose details still
// matter. So a request that follows a completed todo item or plan step, with
// others still to do, asks admission for a lower ceiling, and a fold there
// summarizes work the agent has said it is done with.
//
// The request fits without that fold, so it is optional throughout: it must free
// enough to be worth a summary, and when it doesn't, or the summary fails, the
// request goes out as it is.
//
// A user message is deliberately no break. Many are follow-ups that need the
// detail a fold would take, and the user is waiting for the answer.

const (
	// breakCeilingFraction is the ceiling a request at a natural break asks for,
	// in place of provider.DefaultContextCeilingFraction.
	breakCeilingFraction = 0.75

	// breakMinFreedFraction is the least share of the window an early fold must
	// free. It is also what spaces early folds out: the conversation has to grow
	// back by about as much before the next one.
	breakMinFreedFraction = 0.15
)

// atCompactionBreak reports whether the next request may compact early. Against
// a guessed window it may not: the guess is no basis for compacting sooner.
func (r *run) atCompactionBreak() bool {
	return !r.resolveContextWindow().Assumed && stepJustCompleted(r.getTargetItems())
}

// stepJustCompleted reports whether the newest thing in items is a tool batch
// that completed a step and left others to do. After the last step there is
// usually only the closing answer to write, which a fold would not help.
func stepJustCompleted(items []ConversationItem) bool {
	txn := ""
	for i := len(items) - 1; i >= 0; i-- {
		item := items[i]
		switch {
		case !isConversationalItemType(item.Type), item.Type == ItemTypeNotice, item.Type == ItemTypeSystemReminder:
			continue
		case item.Type != ItemTypeToolAction:
			return false
		case txn != "" && item.TransactionID != txn:
			return false
		}
		if completedStep(item, items[:i]) {
			return true
		}
		if txn = item.TransactionID; txn == "" {
			return false
		}
	}
	return false
}

// completedStep reports whether one tool call completed a todo item or plan step
// while others remain. earlier is the transcript before the call.
func completedStep(item ConversationItem, earlier []ConversationItem) bool {
	var result struct {
		IsError    bool `json:"isError"`
		Cancelled  bool `json:"cancelled"`
		FullResult struct {
			Result struct {
				PlanSnapshot struct {
					Steps []stepStatus `json:"steps"`
				} `json:"planSnapshot"`
			} `json:"result"`
		} `json:"fullResult"`
	}
	if item.State != StateCompleted || (item.ToolName != "todo" && item.ToolName != "plan") ||
		json.Unmarshal(item.Result, &result) != nil || result.IsError || result.Cancelled {
		return false
	}
	switch item.ToolName {
	case "todo":
		done, left := todoProgress(item)
		if left == 0 {
			return false
		}
		// Each call replaces the whole list, so only the previous call says
		// whether anything was completed by this one.
		for i := len(earlier) - 1; i >= 0; i-- {
			if earlier[i].Type == ItemTypeToolAction && earlier[i].ToolName == "todo" {
				before, _ := todoProgress(earlier[i])
				return done > before
			}
		}
	case "plan":
		var input struct {
			Action string `json:"action"`
		}
		if json.Unmarshal(item.ToolInput, &input) != nil || input.Action != "complete_step" {
			return false
		}
		for _, step := range result.FullResult.Result.PlanSnapshot.Steps {
			if step.Status == "pending" || step.Status == "in_progress" {
				return true
			}
		}
	}
	return false
}

// stepStatus is the part of a todo item or plan step that says how far it got.
type stepStatus struct {
	Status string `json:"status"`
}

// todoProgress counts the completed and remaining items a todo call listed.
func todoProgress(item ConversationItem) (done, left int) {
	var input struct {
		Todos []stepStatus `json:"todos"`
	}
	if json.Unmarshal(item.ToolInput, &input) != nil {
		return 0, 0
	}
	for _, todo := range input.Todos {
		if todo.Status == "completed" {
			done++
		} else {
			left++
		}
	}
	return done, left
}

// belowOrdinaryCeiling reports whether an advisory was raised only because its
// request asked for the lower ceiling.
func belowOrdinaryCeiling(o contextOverflow) bool {
	return o.advisory && provider.SaturatingAdd(o.limit.EstimatedInputTokens, o.limit.OutputReserveTokens) <=
		provider.ContextCeiling(o.limit.ContextWindowTokens, 0)
}

// earlyFoldWorthwhile reports whether folding now would free at least
// breakMinFreedFraction of the window. The per-item estimates overcount, so they
// are scaled by what the provider measured for the request as a whole.
func (r *run) earlyFoldWorthwhile(limit *provider.ContextLimitExceededError) bool {
	window, reserve, envelope := limit.ContextWindowTokens, limit.OutputReserveTokens, recoveryEnvelope(limit)
	items := r.getTargetItems()
	units := recoveryAtomicUnits(items)
	if limit.Breakdown.Total <= 0 || trailingResultOversized(items, units, window, envelope, reserve) {
		return false
	}
	plan := r.planAutoFold(items, units, window, envelope, reserve)
	if !plan.cut.keptNewest {
		return false
	}
	var freed int64
	for i := plan.skip; i < plan.k; i++ {
		if i != plan.cut.request && isConversationalItemType(items[units[i].start].Type) {
			freed += units[i].est
		}
	}
	measured := float64(freed) * min(1, float64(limit.EstimatedInputTokens)/float64(limit.Breakdown.Total))
	return measured >= breakMinFreedFraction*float64(window)
}
