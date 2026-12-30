//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package trajectory

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// writeBlob writes one transaction blob, in the shape SaveBlob writes it.
func writeBlob(t *testing.T, convDir, id, ts string, blob map[string]any) {
	t.Helper()
	blob["id"] = id
	blob["timestamp"] = ts
	blob["modelConfig"] = map[string]any{"provider": "custom-router", "model": "glm", "thinking": "high"}
	data, err := json.Marshal(blob)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(convDir, "txns")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func msg(kind, content string, extra ...any) map[string]any {
	m := map[string]any{"type": kind, "content": content}
	for i := 0; i+1 < len(extra); i += 2 {
		m[extra[i].(string)] = extra[i+1]
	}
	return m
}

// conversationWithASubagent is a root thread that runs Explore once and then
// answers, and the Explore thread's one call, interleaved as they ran. The
// counters in the ids cross a digit boundary (9 → 10) so a plain string sort
// would put them out of order.
func conversationWithASubagent(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	tools := []any{map[string]any{"name": "Explore", "description": "investigate", "input_schema": map[string]any{"type": "object"}}}
	task := "Find where the parser lives"
	writeBlob(t, dir, "txn_1000_9", "2026-12-29T10:00:00Z", map[string]any{
		"input": map[string]any{"systemPrompt": "You are Juggler.", "tools": tools,
			"messages": []any{msg("user", "Fix the parser")}},
		"output":      map[string]any{"blocks": []any{map[string]any{"type": "thinking", "thinking": "look first"}, map[string]any{"type": "tool_use", "toolUseId": "call_1", "toolName": "Explore", "toolInput": map[string]any{"task": task}}}},
		"inputTokens": 1000, "outputTokens": 50, "cachedTokens": 800, "stopReason": "tool_use",
	})
	writeBlob(t, dir, "txn_1000_10", "2026-12-29T10:00:00Z", map[string]any{
		"input":       map[string]any{"systemPrompt": "You explore.", "messages": []any{msg("user", task+" in this repo.")}},
		"output":      map[string]any{"blocks": []any{map[string]any{"type": "text", "content": "parser.go"}}},
		"inputTokens": 300, "outputTokens": 10,
	})
	writeBlob(t, dir, "txn_1001_11", "2026-12-29T10:00:01Z", map[string]any{
		"input": map[string]any{"systemPrompt": "You are Juggler.", "tools": tools, "messages": []any{
			msg("user", "Fix the parser"),
			msg("tool-use", "", "toolUseId", "call_1", "toolName", "Explore"),
			msg("tool-result", "It is in parser.go", "toolUseId", "call_1"),
		}},
		"output":      map[string]any{"blocks": []any{map[string]any{"type": "text", "content": "Fixed."}}},
		"inputTokens": 1200, "outputTokens": 5, "cachedTokens": 1000,
	})
	writeBlob(t, dir, "txn_1002_12", "2026-12-29T10:00:02Z", map[string]any{
		"input":  map[string]any{"systemPrompt": "You are Juggler.", "messages": []any{msg("user", "Fix the parser")}},
		"output": map[string]any{"error": "connection reset"},
	})
	return dir
}

func TestATIFRebuildsThreadsFromTheBlobs(t *testing.T) {
	blobs, err := LoadBlobs(conversationWithASubagent(t))
	if err != nil {
		t.Fatal(err)
	}
	traj := ATIF(blobs, ATIFOptions{AgentName: "juggler", AgentVersion: "v1", SessionID: "conv-1"})
	if traj == nil {
		t.Fatal("no trajectory from four blobs")
	}

	assertValid(t, *traj)
	if len(traj.SubagentTrajectories) != 1 {
		t.Fatalf("%d subagent trajectories, want the Explore thread", len(traj.SubagentTrajectories))
	}
	sub := traj.SubagentTrajectories[0]
	assertValid(t, sub)

	// Root: system, task, the Explore call, the answer, the failed call.
	var sources []string
	for _, s := range traj.Steps {
		sources = append(sources, s.Source)
	}
	if got := len(traj.Steps); got != 5 {
		t.Fatalf("root has %d steps %v, want system, user, agent ×3", got, sources)
	}
	call := traj.Steps[2]
	if len(call.ToolCalls) != 1 || call.ToolCalls[0].FunctionName != "Explore" {
		t.Fatalf("step 3 tool calls = %+v, want the Explore call", call.ToolCalls)
	}
	if call.ReasoningContent != "look first" || call.ReasoningEffort != "high" || call.ModelName != "glm" {
		t.Errorf("step 3 reasoning %q effort %q model %q", call.ReasoningContent, call.ReasoningEffort, call.ModelName)
	}
	if call.Metrics == nil || call.Metrics.PromptTokens != 1000 || call.Metrics.CachedTokens != 800 {
		t.Errorf("step 3 metrics = %+v, want 1000 prompt (cached included) and 800 cached", call.Metrics)
	}
	res := call.Observation.Results[0]
	if res.Content == nil || *res.Content != "It is in parser.go" {
		t.Errorf("Explore result = %v, want the tool result from the next call's input", res.Content)
	}
	if len(res.SubagentTrajectoryRef) != 1 || res.SubagentTrajectoryRef[0].TrajectoryID != sub.TrajectoryID {
		t.Errorf("the Explore call is not linked to its thread (%+v, thread %q)", res.SubagentTrajectoryRef, sub.TrajectoryID)
	}
	if traj.Steps[3].Message != "Fixed." {
		t.Errorf("step 4 = %q, want the answer after the result (blobs out of order?)", traj.Steps[3].Message)
	}
	if last := traj.Steps[4]; last.Metrics != nil || last.Message != "[LLM call failed] connection reset" {
		t.Errorf("failed call step = %+v", last)
	}

	// Each thread totals its own calls; the run's totals cover all of them.
	if fm := traj.FinalMetrics; fm.TotalPromptTokens != 2200 || fm.TotalCachedTokens != 1800 || fm.TotalCompletionTokens != 55 {
		t.Errorf("root final metrics = %+v", fm)
	}
	if run := traj.Extra["run_totals"].(Usage); run.InputTokens != 2500 || run.LLMCalls != 3 || run.FailedCalls != 1 {
		t.Errorf("run totals = %+v", run)
	}
	if traj.Notes != "" {
		t.Errorf("notes = %q; atif-scan skips its step-count check on a trajectory with notes", traj.Notes)
	}
	if len(traj.Agent.ToolDefinitions) != 1 || traj.Agent.ModelName != "custom-router/glm" {
		t.Errorf("agent = %+v", traj.Agent)
	}
}

// assertValid checks the rules Harbor's ATIF models enforce: step ids run
// 1, 2, 3…; every observation answers a tool call of its own step; a step that
// made no LLM call carries no metrics; and total_steps is the step count.
func assertValid(t *testing.T, traj ATIFTrajectory) {
	t.Helper()
	if traj.SchemaVersion == "" || traj.Agent.Name == "" || traj.Agent.Version == "" || len(traj.Steps) == 0 {
		t.Fatalf("missing a required field: %+v", traj)
	}
	for i, s := range traj.Steps {
		if s.StepID != i+1 {
			t.Errorf("step %d has id %d", i+1, s.StepID)
		}
		if s.Source != "agent" && (s.Metrics != nil || s.ReasoningContent != "" || len(s.ToolCalls) > 0) {
			t.Errorf("%s step %d carries agent-only fields", s.Source, s.StepID)
		}
		if s.Observation != nil {
			ids := map[string]bool{}
			for _, c := range s.ToolCalls {
				ids[c.ToolCallID] = true
			}
			for _, r := range s.Observation.Results {
				if r.SourceCallID != "" && !ids[r.SourceCallID] {
					t.Errorf("step %d observes %q, which it did not call", s.StepID, r.SourceCallID)
				}
			}
		}
	}
	if traj.FinalMetrics == nil || traj.FinalMetrics.TotalSteps != len(traj.Steps) {
		t.Errorf("final_metrics.total_steps does not match the %d steps", len(traj.Steps))
	}
	if _, err := json.Marshal(traj); err != nil {
		t.Errorf("does not marshal: %v", err)
	}
}

// TestATIFPlacesBlobsWhoseInputWasStripped: the worker strips the input of all
// but a conversation's newest records (txnInputKeepNewest), so a long run's
// middle blobs carry only their output. Each belongs to the thread whose later
// input replays what it said, and the trajectory has every call in order.
func TestATIFPlacesBlobsWhoseInputWasStripped(t *testing.T) {
	dir := t.TempDir()
	task := msg("user", "Fix the parser")
	use := func(id string) map[string]any { return msg("tool-use", "", "toolUseId", id, "toolName", "bash") }
	result := func(id, out string) map[string]any { return msg("tool-result", out, "toolUseId", id) }
	call := func(id string) map[string]any {
		return map[string]any{"type": "tool_use", "toolUseId": id, "toolName": "bash", "toolInput": map[string]any{"command": "go test"}}
	}
	writeBlob(t, dir, "txn_1000_1", "2026-12-29T10:00:00Z", map[string]any{
		"input":  map[string]any{"systemPrompt": "You are Juggler.", "messages": []any{task}},
		"output": map[string]any{"blocks": []any{call("call_1")}}, "inputTokens": 100, "outputTokens": 5,
	})
	// Stripped: a tool call, then an answer the run was held after.
	writeBlob(t, dir, "txn_1001_2", "2026-12-29T10:00:01Z", map[string]any{
		"output": map[string]any{"blocks": []any{call("call_2")}}, "inputTokens": 200, "outputTokens": 5,
	})
	writeBlob(t, dir, "txn_1002_3", "2026-12-29T10:00:02Z", map[string]any{
		"output": map[string]any{"blocks": []any{map[string]any{"type": "text", "content": "First answer."}}}, "inputTokens": 300, "outputTokens": 5,
	})
	writeBlob(t, dir, "txn_1003_4", "2026-12-29T10:00:03Z", map[string]any{
		"input": map[string]any{"systemPrompt": "You are Juggler.", "messages": []any{
			task, use("call_1"), result("call_1", "FAIL"), use("call_2"), result("call_2", "ok"),
			msg("assistant", "First answer."), msg("user", "Before you finish: check it."),
		}},
		"output": map[string]any{"blocks": []any{map[string]any{"type": "text", "content": "Second answer."}}}, "inputTokens": 400, "outputTokens": 5,
	})

	blobs, err := LoadBlobs(dir)
	if err != nil {
		t.Fatal(err)
	}
	traj := ATIF(blobs, ATIFOptions{AgentName: "juggler", AgentVersion: "v1"})
	assertValid(t, *traj)
	if n := len(traj.SubagentTrajectories); n != 0 {
		t.Errorf("%d subagent trajectories, want none: the stripped blobs belong to the root", n)
	}
	var agent []ATIFStep
	for _, s := range traj.Steps {
		if s.Source == "agent" {
			agent = append(agent, s)
		}
	}
	if len(agent) != 4 {
		t.Fatalf("root has %d agent steps, want all 4 calls", len(agent))
	}
	if len(agent[1].ToolCalls) != 1 || agent[1].ToolCalls[0].ToolCallID != "call_2" ||
		agent[1].Observation == nil || *agent[1].Observation.Results[0].Content != "ok" {
		t.Errorf("step 2 = %+v, want call_2 with its result from the later input", agent[1])
	}
	if agent[2].Message != "First answer." || agent[3].Message != "Second answer." {
		t.Errorf("steps 3-4 = %q, %q, want the answers in order", agent[2].Message, agent[3].Message)
	}
	if traj.FinalMetrics.TotalPromptTokens != 1000 {
		t.Errorf("root prompt tokens = %d, want every call's", traj.FinalMetrics.TotalPromptTokens)
	}
}

func TestATIFOfNoBlobsIsNil(t *testing.T) {
	blobs, err := LoadBlobs(t.TempDir())
	if err != nil || len(blobs) != 0 {
		t.Fatalf("LoadBlobs of a conversation with no txns = %v, %v", blobs, err)
	}
	if ATIF(blobs, ATIFOptions{AgentName: "juggler", AgentVersion: "v1"}) != nil {
		t.Error("a trajectory with no steps would fail validation; want nil")
	}
}
