//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Coverage for a CLI whose tool list falls behind the conversation's within a
// turn.
//
// The CLI reads tools/list once per spawn. Observed in the wild: an MCP server
// was restarted by a tool call mid-turn, and the model's very next call was to
// one of that server's tools. The parked CLI, still on its spawn-time list,
// rejected the call itself ("No such tool available") and carried on without
// sending a tools/call, while juggler ran the tool and waited on a CLI that had
// already moved past it — first stranding the CLI's next call for two minutes,
// then stalling the turn for three.

package claudecode

import (
	"context"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// TestRegime_ToolSetChangedMidRoundRespawnsWarm: results for a parked round go
// to a fresh CLI — warm, by appending them to its session file — when the tool
// set has changed since the parked one was spawned, so the model's next call can
// reach the new tools. An unchanged set still continues on the parked CLI.
func TestRegime_ToolSetChangedMidRoundRespawnsWarm(t *testing.T) {
	installFakeClaude(t, fakeModeToolUse, "uuid-midround")
	c := mkClient(t, "claude-sonnet-4-6")
	ctx := context.Background()

	base := []provider.ToolDefinition{toolDef("bash"), toolDef("McpRestartServer")}
	first := []provider.Message{userMsg("restart the server, then read the page")}
	res, err := c.streamMessage(ctx, provider.MessageRequest{
		ConversationID: "conv-midround", SystemPrompt: "sys", Messages: first, Tools: base,
	}, nopCallback())
	if err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	if res.StopReason != provider.StopReasonToolUse || !c.activeSession.hasLiveCLI() {
		t.Fatalf("fixture: want a CLI parked on tool_use, got stop=%q live=%v", res.StopReason, c.activeSession.hasLiveCLI())
	}

	answered := append(append([]provider.Message(nil), first...), toolUseMsg("t1", "bash"), toolResultMsg("t1", "restarted"))
	req := provider.MessageRequest{ConversationID: "conv-midround", SystemPrompt: "sys", Messages: answered, Tools: base}
	if dec := c.regimeFor(req); dec.Regime != regimeContinue {
		t.Fatalf("an unchanged tool set must continue on the parked CLI; got regime=%d reason=%q", dec.Regime, dec.Reason)
	}

	req.Tools = append(append([]provider.ToolDefinition(nil), base...), toolDef("mcp__atlassian__getConfluenceContent"))
	if dec := c.regimeFor(req); dec.Regime != regimeResumeAppendResult {
		t.Fatalf("a tool set that changed mid-round must respawn warm (regimeResumeAppendResult); got regime=%d reason=%q", dec.Regime, dec.Reason)
	}
}

// TestParser_ToolTheCLIWasNotGivenIsNotDispatched: a call to a tool missing from
// the list this CLI was served is one the CLI rejects itself and never sends as
// a tools/call. Dispatching it would leave its result with no call to answer, so
// the block is skipped and the read goes on to the CLI's recovery round. A
// served tool in the same session still pauses the turn.
func TestParser_ToolTheCLIWasNotGivenIsNotDispatched(t *testing.T) {
	c := newParserClient()
	c.activeSession = &activeSession{live: &liveCLI{servedTools: map[string]bool{"bash": true}}}

	lines := []string{messageStartLine(t)}
	lines = append(lines, streamToolUseLines(t, 0, "t-new", mcpToolPrefix+"mcp__atlassian__getConfluenceContent",
		map[string]any{"contentUrl": "https://example.invalid/page"})...)
	lines = append(lines, toolUsePauseLine(t))
	lines = append(lines, messageStartLine(t))
	lines = append(lines, streamToolUseLines(t, 0, "t-bash", mcpToolPrefix+"bash", map[string]any{"command": "ls"})...)
	lines = append(lines, toolUsePauseLine(t))

	res, chunks, pause, count, err := feedLines(t, c, lines)
	if err != nil {
		t.Fatalf("a call the CLI rejects itself must not fail the turn: %v", err)
	}
	if !pause || count != 1 {
		t.Fatalf("want the turn to pause once, on the served call; got pause=%v count=%d", pause, count)
	}
	for _, ch := range filterNonProgress(chunks) {
		if ch.Type == provider.ContentBlockTypeToolUse && ch.ToolUseID == "t-new" {
			t.Fatal("the call to a tool the CLI was not given was dispatched to the worker")
		}
	}
	if len(res.Blocks) != 1 || res.Blocks[0].ToolUseID != "t-bash" {
		t.Fatalf("want only the served call among the turn's blocks, got %+v", res.Blocks)
	}
	if len(res.bareNames) != 0 {
		t.Errorf("a prefixed name is not a bare name; it must not count toward abandoning the turn, got %v", res.bareNames)
	}
}

// TestSendSiteFlush_LeavesAParkedRoundToItsContinuation: while the CLI is parked
// on a round's tool calls, whatever it has written belongs to that round, never
// to an autonomous turn. The flush must leave it for the continuation to read:
// surfacing it would show the round's end as a separate turn, and consuming a
// round that called a tool loses the call the CLI is waiting on.
func TestSendSiteFlush_LeavesAParkedRoundToItsContinuation(t *testing.T) {
	c := newTestClient(t, "claude-sonnet-4-6")
	surfaced := false
	c.onAutonomousTurn = func(*turnResult) { surfaced = true }

	lines := textTurnLines("I can't use that tool until your next message.")
	content := make(chan string, len(lines))
	for _, l := range lines {
		content <- l
	}
	c.activeSession = &activeSession{
		sessionUUID:  "uuid-parked",
		pendingTools: []pendingToolMeta{{ID: "t1", Name: "mcp__atlassian__getConfluenceContent"}},
		live:         &liveCLI{content: content, scanErr: make(chan error, 1)},
	}

	c.flushBufferedTurns()

	if surfaced {
		t.Error("output written while the CLI was parked mid-round was surfaced as an autonomous turn")
	}
	if len(content) != len(lines) {
		t.Errorf("flush consumed %d of the parked round's %d line(s); the continuation must read them", len(lines)-len(content), len(lines))
	}
}
