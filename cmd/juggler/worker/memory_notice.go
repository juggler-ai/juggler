//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"time"

	"juggler/cmd/juggler/msg"
)

// memoryItemType is the type of the project memory's standing item, which the
// memory plugin (web/extensions/juggler-core/context-items/memory-context-item.js)
// seeds into a conversation that starts with a memory file.
const memoryItemType = "memory"

// largeMemoryNoticeChars is the size, in characters of the injected memory
// block, past which a conversation that began with it says so: about 3k tokens
// that every new conversation and sub-thread pays before anyone has typed.
// Lower than the 40,000 at which /doctor and the memory tool's result speak up
// (largeStandingChars, LARGE_MEMORY_CHARS): the user can trim a file long
// before it is worth the agent's attention.
const largeMemoryNoticeChars = 12_000

// largeMemoryNoticeData is the Data of a large-memory notice: the size it
// reported, which also marks the notice as one, and the pin that is its fix,
// which the browser turns into the row's one button (notice-message.js).
type largeMemoryNoticeData struct {
	LargeMemory struct {
		Chars int `json:"chars"`
	} `json:"largeMemory"`
	Pin struct {
		Type string `json:"type"`
	} `json:"pin"`
}

// announceLargeMemory says, at the first turn of a conversation that began
// with a large project memory, how large it is and what the user can do about
// it. It is the transcript's own record, so it stands where the cost was first
// paid: behind the message that turn answers, never before it, where it would
// make a new conversation read as started.
//
// The size is the one the memory item recorded when the conversation was
// seeded (`data.chars`), which is what every request of this conversation
// carries: memory is frozen per conversation, so trimming the file reaches the
// next conversation, not this one, and this one says its piece once. Only the
// root thread speaks — a sub-thread starts with a copy of the same item.
func (r *run) announceLargeMemory() {
	if r.t.thread.itemID != "" {
		return
	}
	chars := 0
	for _, it := range r.doc.GetItems() {
		switch it.Type {
		case ItemTypeAssistant:
			// Past the first turn: the conversation has had its chance to say so.
			return
		case ItemTypeNotice:
			var got largeMemoryNoticeData
			if len(it.Data) > 0 && json.Unmarshal(it.Data, &got) == nil && got.LargeMemory.Chars > 0 {
				return
			}
		case memoryItemType:
			var d struct {
				Chars float64 `json:"chars"`
			}
			if len(it.Data) > 0 && json.Unmarshal(it.Data, &d) == nil {
				chars = int(d.Chars)
			}
		}
	}
	if chars <= largeMemoryNoticeChars {
		return
	}
	var data largeMemoryNoticeData
	data.LargeMemory.Chars = chars
	data.Pin.Type = memoryItemType
	raw, err := json.Marshal(data)
	if err != nil {
		return
	}
	notice := ConversationItem{
		Type:      ItemTypeNotice,
		ItemID:    generateItemID(),
		Source:    memoryItemType,
		Data:      raw,
		Timestamp: r.clock.Now().Format(time.RFC3339),
	}
	setNoticeText(&notice,
		msg.New("Project memory is {chars, plural, other {# characters}}, and every new conversation starts with all of it.",
			"chars", chars),
		msg.New("This conversation began with {chars, plural, other {# characters}} of project memory. Every new "+
			"conversation and sub-thread starts with all of it, which makes each one slower and more expensive.\n\n"+
			"What you can do:\n"+
			"- Open the Memory pin and delete facts that are out of date or only record work in progress.\n"+
			"- Ask the agent to review project memory and forget what it no longer needs.\n"+
			"- Edit MEMORY.md by hand. It is in the project's state folder, .juggler unless you keep that outside the project.\n\n"+
			"Changes reach new conversations; this one keeps the memory it began with.",
			"chars", chars))
	r.appendTargetMessage(notice)
}
