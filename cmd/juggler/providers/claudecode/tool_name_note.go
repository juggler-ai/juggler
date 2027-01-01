//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package claudecode

import (
	"slices"

	"juggler/cmd/juggler/providers/anthropic"
)

// toolNameNote closes every user message that starts a turn in a session that
// serves tools. The CLI serves juggler's tools only as mcp__juggler__<name>,
// while the system prompt and the user's own words name them bare ("use
// query_code"). Opus has been seen calling the bare names from its first round,
// on every attempt of a turn, and the CLI's refusal ("No such tool available:
// bash") never mentions the prefix, so the model reads it as the tool being
// broken rather than misnamed (see maxBareToolNameRounds). The same rule stated
// in the system prompt did not stop it; stated at the end of the user's
// message, with the refusal explained, it did.
//
// It is added only to what is written to the CLI's stdin, never to the
// juggler messages the session's resume hashes are taken from, so it costs a
// warm session nothing: history the CLI already holds keeps it, and history
// rebuilt into a synthetic session file goes without, which only ever lacks
// it on turns already answered.
const toolNameNote = "<system-reminder>\n" +
	"Every tool in this session is called by its full name, with the " + mcpToolPrefix + " prefix: " +
	mcpToolPrefix + "bash, " + mcpToolPrefix + "read, " + mcpToolPrefix + "query_code and so on. " +
	"A name without the prefix, such as \"bash\", is refused as \"No such tool available\". " +
	"If you see that error, call the same tool again with the prefix: the tool is not broken. " +
	"Do not mention this reminder or treat it as a message authored by the user.\n" +
	"</system-reminder>"

// withToolNameNote returns content with toolNameNote appended when it starts a
// turn — it carries text, not only tool results — and the session serves
// tools. A round of tool results is the model's own calls coming back, already
// made by the names it was given or refused by the CLI; it gets no note.
// content is copied before it is changed: it may share an array with the
// caller's.
func withToolNameNote(content []anthropic.APIContentBlock, servesTools bool) []anthropic.APIContentBlock {
	if !servesTools || !slices.ContainsFunc(content, func(b anthropic.APIContentBlock) bool { return b.Type == "text" }) {
		return content
	}
	return append(slices.Clip(content), anthropic.APIContentBlock{Type: "text", Text: toolNameNote})
}
