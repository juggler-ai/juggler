//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package claudecode

import (
	"encoding/json"
	"testing"

	"juggler/cmd/juggler/providers/anthropic"
	"juggler/cmd/juggler/providers/provider"
)

// TestToolNameNoteReachesTheCLIAndKeepsTheSessionWarm drives two turns through
// a fake CLI. Each user envelope must close with the note, and the second turn
// must still resume the first one's session: a note that leaked into the
// resume hashes would cold-start every turn, which nothing but the bill shows.
func TestToolNameNoteReachesTheCLIAndKeepsTheSessionWarm(t *testing.T) {
	tape := installScriptedFake(t, fakeScript{Turns: []scriptTurn{{}, {}}})
	c := mkClient(t, "sonnet")
	const convID = "conv-tool-name-note"
	defer c.dropSession(convID)

	first := []provider.Message{userMsg("q0")}
	sendMsg(t, c, convID, first)
	second := []provider.Message{userMsg("q0"), assistantMsg("ack"), userMsg("q1")}
	assertRegime(t, c, second, regimeResumeDelta, "", "second turn")
	sendMsg(t, c, convID, second)

	var prompts []string
	for _, r := range readTape(t, tape) {
		if r.Event != "user" {
			continue
		}
		var env struct {
			Message struct {
				Content []anthropic.APIContentBlock `json:"content"`
			} `json:"message"`
		}
		if err := json.Unmarshal([]byte(r.Text), &env); err != nil {
			t.Fatalf("decode user envelope %q: %v", r.Text, err)
		}
		blocks := env.Message.Content
		if len(blocks) != 2 || blocks[1].Text != toolNameNote {
			t.Fatalf("envelope must be the prompt then the note, got %+v", blocks)
		}
		prompts = append(prompts, blocks[0].Text)
	}
	if !equalStrings(prompts, []string{"q0", "q1"}) {
		t.Errorf("the CLI was sent %q, want q0 then only q1", prompts)
	}
}

// TestWithToolNameNote_OnlyOnATurnThatCanCallTools covers the envelopes that
// must go out as they are.
func TestWithToolNameNote_OnlyOnATurnThatCanCallTools(t *testing.T) {
	text := []anthropic.APIContentBlock{{Type: "text", Text: "hello"}}
	if got := withToolNameNote(text, false); len(got) != 1 {
		t.Errorf("a session with no tools was told how to name them: %+v", got)
	}
	results := []anthropic.APIContentBlock{{Type: "tool_result", ToolUseID: "t1"}}
	if got := withToolNameNote(results, true); len(got) != 1 {
		t.Errorf("a round of tool results got the note: %+v", got)
	}

	// The tail belongs to the caller's plan, so spare capacity in it must not
	// be written to.
	backing := [2]anthropic.APIContentBlock{text[0]}
	withToolNameNote(backing[:1], true)
	if backing[1].Text != "" {
		t.Errorf("the note was written into the caller's array: %+v", backing[1])
	}
}
