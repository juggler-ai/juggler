//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package trajectory

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// ATIF is the Agent Trajectory Interchange Format that Harbor and the
// benchmarks run through it read (harbor-framework/harbor,
// rfcs/0001-trajectory-format.md). Every object there forbids unknown keys,
// so anything Juggler-specific goes under an `extra`.
//
// The trajectory is rebuilt from the transaction blobs, because they are the
// record of the wire. A blob does not say which thread it belongs to: a
// sub-agent's round-trips (Explore, create_thread) land in the same folder.
// Blobs are grouped into threads by two signals, either of which joins a blob
// to an earlier thread — it replays a tool call an earlier blob of that thread
// issued (each thread carries its own calls forward), or its first user
// message is that thread's. A blob whose input the worker stripped (all but a
// conversation's newest records lose it) joins the thread whose later input
// replays its tool calls or its text. The thread of the first blob is the root; the rest
// are embedded as subagent trajectories, linked from the call that spawned
// them when its task text opens the child. This is a reconstruction:
// compaction rewrites history and can split a thread, whose tail then appears
// as an unlinked subagent. The totals do not depend on it.
//
// Blobs are a floor, not the bill: compaction's own summarising calls write no
// blob.
const ATIFSchemaVersion = "ATIF-v1.7"

// ATIFTrajectory is the root object, and each embedded subagent's.
type ATIFTrajectory struct {
	SchemaVersion        string            `json:"schema_version"`
	SessionID            string            `json:"session_id,omitempty"`
	TrajectoryID         string            `json:"trajectory_id,omitempty"`
	Agent                ATIFAgent         `json:"agent"`
	Steps                []ATIFStep        `json:"steps"`
	Notes                string            `json:"notes,omitempty"`
	FinalMetrics         *ATIFFinalMetrics `json:"final_metrics,omitempty"`
	SubagentTrajectories []ATIFTrajectory  `json:"subagent_trajectories,omitempty"`
	Extra                map[string]any    `json:"extra,omitempty"`
}

// ATIFAgent names the harness and the model.
type ATIFAgent struct {
	Name            string           `json:"name"`
	Version         string           `json:"version"`
	ModelName       string           `json:"model_name,omitempty"`
	ToolDefinitions []map[string]any `json:"tool_definitions,omitempty"`
}

// ATIFStep is one message: the system prompt, the task, or one model response
// with the tool calls it made and their results.
type ATIFStep struct {
	StepID           int              `json:"step_id"`
	Timestamp        string           `json:"timestamp,omitempty"`
	Source           string           `json:"source"`
	Message          string           `json:"message"`
	ModelName        string           `json:"model_name,omitempty"`
	ReasoningEffort  string           `json:"reasoning_effort,omitempty"`
	ReasoningContent string           `json:"reasoning_content,omitempty"`
	ToolCalls        []ATIFToolCall   `json:"tool_calls,omitempty"`
	Observation      *ATIFObservation `json:"observation,omitempty"`
	Metrics          *ATIFMetrics     `json:"metrics,omitempty"`
	LLMCallCount     *int             `json:"llm_call_count,omitempty"`
	Extra            map[string]any   `json:"extra,omitempty"`
}

// ATIFToolCall is one tool call a response made.
type ATIFToolCall struct {
	ToolCallID   string         `json:"tool_call_id"`
	FunctionName string         `json:"function_name"`
	Arguments    map[string]any `json:"arguments"`
}

// ATIFObservation holds the results of a step's tool calls.
type ATIFObservation struct {
	Results []ATIFObservationResult `json:"results"`
}

// ATIFObservationResult is one tool call's result, or the sub-agent it ran.
type ATIFObservationResult struct {
	SourceCallID          string            `json:"source_call_id,omitempty"`
	Content               *string           `json:"content,omitempty"`
	SubagentTrajectoryRef []ATIFSubagentRef `json:"subagent_trajectory_ref,omitempty"`
	Extra                 map[string]any    `json:"extra,omitempty"`
}

// ATIFSubagentRef points at an embedded subagent trajectory.
type ATIFSubagentRef struct {
	TrajectoryID string `json:"trajectory_id"`
}

// ATIFMetrics is one call's usage. PromptTokens includes CachedTokens.
type ATIFMetrics struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	CachedTokens     int `json:"cached_tokens"`
}

// ATIFFinalMetrics totals one trajectory's own calls.
type ATIFFinalMetrics struct {
	TotalPromptTokens     int            `json:"total_prompt_tokens"`
	TotalCompletionTokens int            `json:"total_completion_tokens"`
	TotalCachedTokens     int            `json:"total_cached_tokens"`
	TotalSteps            int            `json:"total_steps"`
	Extra                 map[string]any `json:"extra,omitempty"`
}

// ATIFOptions names what the blobs do not record.
type ATIFOptions struct {
	AgentName    string
	AgentVersion string
	SessionID    string
	// Extra is merged into the root trajectory's extra.
	Extra map[string]any
}

// spawnTools are the tools whose call runs a sub-agent in the same
// conversation, and the input fields that carry its task.
var (
	spawnTools     = map[string]bool{"Explore": true, "create_thread": true, "Research": true}
	spawnTaskKeys  = []string{"task", "prompt", "question"}
	taskProbeChars = 200
)

// wireMessage is one message of a blob's input, as the worker sends it.
type wireMessage struct {
	Type      string `json:"type"`
	Content   any    `json:"content"`
	ToolUseID string `json:"toolUseId"`
	IsError   bool   `json:"isError"`
}

// wireBlock is one block of a blob's output.
type wireBlock struct {
	Type      string `json:"type"`
	Content   any    `json:"content"`
	Thinking  any    `json:"thinking"`
	ToolUseID string `json:"toolUseId"`
	ToolName  string `json:"toolName"`
	ToolInput any    `json:"toolInput"`
}

// parsed is a blob with its messages and blocks decoded.
type parsed struct {
	Blob
	messages []wireMessage
	blocks   []wireBlock
}

func parse(b Blob) parsed {
	p := parsed{Blob: b}
	for _, raw := range b.Input.Messages {
		var m wireMessage
		if json.Unmarshal(raw, &m) == nil {
			p.messages = append(p.messages, m)
		}
	}
	for _, raw := range b.Output.Blocks {
		var blk wireBlock
		if json.Unmarshal(raw, &blk) == nil {
			p.blocks = append(p.blocks, blk)
		}
	}
	return p
}

func (p parsed) firstUser() string {
	for _, m := range p.messages {
		if m.Type == "user" {
			return text(m.Content)
		}
	}
	return ""
}

type thread struct {
	index     int
	blobs     []parsed
	signature string
}

// stripped reports whether the blob lost its input to the worker's trim
// (worker.txnInputKeepNewest): it then carries no signal of its own about
// which thread it belongs to.
func (p parsed) stripped() bool {
	return len(p.Input.Messages) == 0 && p.Input.SystemPrompt == "" && len(p.Input.Tools) == 0
}

// groupThreads assigns each blob to a thread (see ATIFSchemaVersion), in the
// order the blobs were sent. A blob whose input was stripped joins the thread
// of a later blob whose input replays what it said (placeStripped); one that
// nothing replays becomes a thread of its own.
func groupThreads(blobs []parsed) []*thread {
	var withInput []parsed
	for _, b := range blobs {
		if !b.stripped() {
			withInput = append(withInput, b)
		}
	}
	threads := groupByInput(withInput)
	owner := placeStripped(blobs, threads)

	// Rebuild every thread's blobs in send order, the threads ordered by their
	// first blob so the root is the thread of the run's first call.
	for _, t := range threads {
		t.blobs = nil
	}
	var ordered []*thread
	for _, b := range blobs {
		t := owner[b.ID]
		if t == nil {
			t = &thread{}
		}
		if len(t.blobs) == 0 {
			ordered = append(ordered, t)
		}
		t.blobs = append(t.blobs, b)
	}
	for i, t := range ordered {
		t.index = i
	}
	return ordered
}

// placeStripped maps every blob's id to its thread: each blob with input to
// the one groupByInput gave it, and each stripped blob to the thread of the
// first later blob whose input replays one of its tool calls, or failing that
// its text, as an assistant message. Inputs replay the whole history, so the
// newest records, which keep theirs, vouch for everything before them.
func placeStripped(blobs []parsed, threads []*thread) map[string]*thread {
	owner := map[string]*thread{}
	replays := map[string]*thread{} // tool-use id or assistant text → thread
	for _, t := range threads {
		for _, b := range t.blobs {
			owner[b.ID] = t
		}
	}
	// Newest first, so the earliest replaying blob is the one recorded.
	for i := len(blobs) - 1; i >= 0; i-- {
		b := blobs[i]
		t := owner[b.ID]
		if t == nil {
			continue
		}
		for _, m := range b.messages {
			switch {
			case m.Type == "tool-use" && m.ToolUseID != "":
				replays["tool:"+m.ToolUseID] = t
			case m.Type == "assistant":
				if s := text(m.Content); s != "" {
					replays["text:"+s] = t
				}
			}
		}
	}
	for _, b := range blobs {
		if !b.stripped() {
			continue
		}
		var texts []string
		for _, blk := range b.blocks {
			switch blk.Type {
			case "tool_use":
				if t := replays["tool:"+blk.ToolUseID]; t != nil && blk.ToolUseID != "" && owner[b.ID] == nil {
					owner[b.ID] = t
				}
			case "text":
				if s := text(blk.Content); s != "" {
					texts = append(texts, s)
				}
			}
		}
		if owner[b.ID] == nil && len(texts) > 0 {
			owner[b.ID] = replays["text:"+strings.Join(texts, "\n\n")]
			for _, s := range texts {
				if owner[b.ID] == nil {
					owner[b.ID] = replays["text:"+s]
				}
			}
		}
	}
	return owner
}

// groupByInput groups blobs that carry their input by what it replays.
func groupByInput(blobs []parsed) []*thread {
	var threads []*thread
	issuedBy := map[string]*thread{}
	bySignature := map[string]*thread{}
	for _, b := range blobs {
		var owner *thread
		for _, m := range b.messages {
			if m.Type == "tool-use" && m.ToolUseID != "" {
				if t, ok := issuedBy[m.ToolUseID]; ok {
					owner = t
					break
				}
			}
		}
		sig := b.firstUser()
		if owner == nil && sig != "" {
			owner = bySignature[sig]
		}
		if owner == nil {
			owner = &thread{index: len(threads), signature: sig}
			threads = append(threads, owner)
			if sig != "" {
				bySignature[sig] = owner
			}
		}
		owner.blobs = append(owner.blobs, b)
		for _, blk := range b.blocks {
			if blk.Type == "tool_use" && blk.ToolUseID != "" {
				issuedBy[blk.ToolUseID] = owner
			}
		}
	}
	return threads
}

// ATIF rebuilds the trajectory of a conversation from its blobs, in the order
// they were sent. It returns nil for a conversation with none.
func ATIF(blobs []Blob, opts ATIFOptions) *ATIFTrajectory {
	if len(blobs) == 0 {
		return nil
	}
	sorted := append([]Blob(nil), blobs...)
	sortBlobs(sorted)
	all := make([]parsed, len(sorted))
	for i, b := range sorted {
		all[i] = parse(b)
	}
	threads := groupThreads(all)
	root, children := threads[0], threads[1:]

	childID := func(t *thread) string { return fmt.Sprintf("thread-%d", t.index) }
	childForCall := map[string]string{}
	claimed := map[int]bool{}
	for _, t := range threads {
		for _, b := range t.blobs {
			for _, blk := range b.blocks {
				if blk.Type != "tool_use" || !spawnTools[blk.ToolName] {
					continue
				}
				task := spawnTask(blk.ToolInput)
				if task == "" {
					continue
				}
				probe := task
				if len(probe) > taskProbeChars {
					probe = probe[:taskProbeChars]
				}
				for _, child := range children {
					if claimed[child.index] || child == t {
						continue
					}
					if child.signature != "" && strings.Contains(child.signature, probe) {
						childForCall[blk.ToolUseID] = childID(child)
						claimed[child.index] = true
						break
					}
				}
			}
		}
	}

	var subs []ATIFTrajectory
	for _, child := range children {
		sub := threadTrajectory(child, opts, childForCall)
		sub.TrajectoryID = childID(child)
		if !claimed[child.index] {
			sub.Extra = map[string]any{"juggler_unlinked": "no spawning call's task opens this thread; it may be a thread compaction split"}
		}
		subs = append(subs, sub)
	}

	out := threadTrajectory(root, opts, childForCall)
	out.SubagentTrajectories = subs
	extra := map[string]any{}
	for k, v := range opts.Extra {
		extra[k] = v
	}
	extra["juggler_source"] = "Rebuilt from Juggler's transaction blobs, one per LLM call. final_metrics cover this thread; each subagent trajectory carries its own, and run_totals the whole run."
	extra["run_totals"] = Total(sorted)
	extra["threads"] = len(threads)
	out.Extra = extra
	return &out
}

func spawnTask(input any) string {
	args, _ := input.(map[string]any)
	for _, key := range spawnTaskKeys {
		if s, ok := args[key].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

// threadTrajectory is one thread as a trajectory of its own.
func threadTrajectory(t *thread, opts ATIFOptions, childForCall map[string]string) ATIFTrajectory {
	first := t.blobs[0]
	var steps []ATIFStep
	add := func(s ATIFStep) {
		s.StepID = len(steps) + 1
		steps = append(steps, s)
	}
	one := func() *int { n := 1; return &n }

	if first.Input.SystemPrompt != "" {
		add(ATIFStep{Source: "system", Message: first.Input.SystemPrompt, Timestamp: iso(first.Start())})
	}
	// Everything the first call was given before the model spoke: the task,
	// and the context items and reminders the engine put beside it.
	for _, m := range first.messages {
		switch m.Type {
		case "user":
			add(ATIFStep{Source: "user", Message: text(m.Content)})
		case "context-item", "system-reminder", "guidance":
			add(ATIFStep{Source: "user", Message: text(m.Content), Extra: map[string]any{"juggler_message_type": m.Type}})
		}
	}

	// A call's result first appears in the input of the call after it.
	results := map[string]wireMessage{}
	for _, b := range t.blobs {
		for _, m := range b.messages {
			if m.Type == "tool-result" && m.ToolUseID != "" {
				if _, seen := results[m.ToolUseID]; !seen {
					results[m.ToolUseID] = m
				}
			}
		}
	}

	var usage Usage
	for _, b := range t.blobs {
		usage.Add(b.Blob)
		extra := map[string]any{"txn_id": b.ID, "duration_ms": b.DurationMs}
		if b.StopReason != "" {
			extra["stop_reason"] = b.StopReason
		}
		if b.CacheWriteTokens != nil && *b.CacheWriteTokens > 0 {
			extra["cache_write_tokens"] = *b.CacheWriteTokens
		}
		if b.Failed() {
			add(ATIFStep{
				Source: "agent", Message: "[LLM call failed] " + b.Output.Error, Timestamp: iso(b.End()),
				ModelName: b.ModelConfig.Model, LLMCallCount: one(), Extra: extra,
			})
			continue
		}
		var texts, thinking []string
		var calls []ATIFToolCall
		var observed []ATIFObservationResult
		for _, blk := range b.blocks {
			switch blk.Type {
			case "text":
				if s := text(blk.Content); s != "" {
					texts = append(texts, s)
				}
			case "thinking":
				s := text(blk.Content)
				if s == "" {
					s = text(blk.Thinking)
				}
				if s != "" {
					thinking = append(thinking, s)
				}
			case "tool_use":
				if blk.ToolUseID == "" {
					continue
				}
				args, ok := blk.ToolInput.(map[string]any)
				if !ok {
					args = map[string]any{"input": blk.ToolInput}
				}
				name := blk.ToolName
				if name == "" {
					name = "unknown"
				}
				calls = append(calls, ATIFToolCall{ToolCallID: blk.ToolUseID, FunctionName: name, Arguments: args})
				res, hasResult := results[blk.ToolUseID]
				child := childForCall[blk.ToolUseID]
				if !hasResult && child == "" {
					continue
				}
				r := ATIFObservationResult{SourceCallID: blk.ToolUseID}
				if hasResult {
					content := text(res.Content)
					r.Content = &content
					if res.IsError {
						r.Extra = map[string]any{"is_error": true}
					}
				}
				if child != "" {
					r.SubagentTrajectoryRef = []ATIFSubagentRef{{TrajectoryID: child}}
				}
				observed = append(observed, r)
			}
		}
		step := ATIFStep{
			Source:           "agent",
			Message:          strings.Join(texts, "\n\n"),
			Timestamp:        iso(b.End()),
			ModelName:        b.ModelConfig.Model,
			ReasoningEffort:  b.ModelConfig.Thinking,
			ReasoningContent: strings.Join(thinking, "\n\n"),
			ToolCalls:        calls,
			Metrics:          &ATIFMetrics{PromptTokens: b.InputTokens, CompletionTokens: b.OutputTokens, CachedTokens: deref(b.CachedTokens)},
			LLMCallCount:     one(),
			Extra:            extra,
		}
		if len(observed) > 0 {
			step.Observation = &ATIFObservation{Results: observed}
		}
		add(step)
	}

	model := strings.Trim(first.ModelConfig.Provider+"/"+first.ModelConfig.Model, "/")
	return ATIFTrajectory{
		SchemaVersion: ATIFSchemaVersion,
		SessionID:     opts.SessionID,
		Agent: ATIFAgent{
			Name: opts.AgentName, Version: opts.AgentVersion, ModelName: model,
			ToolDefinitions: toolDefinitions(first.Input.Tools),
		},
		Steps: steps,
		FinalMetrics: &ATIFFinalMetrics{
			TotalPromptTokens:     usage.InputTokens,
			TotalCompletionTokens: usage.OutputTokens,
			TotalCachedTokens:     usage.CachedTokens,
			TotalSteps:            len(steps),
			Extra: map[string]any{
				"cache_write_tokens": usage.CacheWriteTokens,
				"llm_calls":          usage.LLMCalls,
				"failed_llm_calls":   usage.FailedCalls,
			},
		},
	}
}

// toolDefinitions is the tool list as OpenAI function schemas.
func toolDefinitions(tools []json.RawMessage) []map[string]any {
	var out []map[string]any
	for _, raw := range tools {
		var t struct {
			Name        string `json:"name"`
			Description string `json:"description"`
			InputSchema any    `json:"input_schema"`
		}
		if json.Unmarshal(raw, &t) != nil || t.Name == "" {
			continue
		}
		params := t.InputSchema
		if params == nil {
			params = map[string]any{"type": "object"}
		}
		out = append(out, map[string]any{
			"type":     "function",
			"function": map[string]any{"name": t.Name, "description": t.Description, "parameters": params},
		})
	}
	return out
}

// text is a message's content as a string: itself when it is one, else its
// JSON (structured content: text and image parts).
func text(content any) string {
	switch c := content.(type) {
	case nil:
		return ""
	case string:
		return c
	default:
		b, err := json.Marshal(c)
		if err != nil {
			return ""
		}
		return string(b)
	}
}

func iso(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.Format("2006-01-02T15:04:05.000Z07:00")
}

func deref(n *int) int {
	if n == nil {
		return 0
	}
	return *n
}
