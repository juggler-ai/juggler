//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/worker"
)

// The conversations tool: the Search pin's reads of the project's
// conversations, as operations of the tool "conversations" in the server's
// ops table (Server.opsTable). ClientOnly — it reads every conversation in
// the project on the user's behalf, which no tool call of the agent's may —
// so it costs the agent nothing in tool definitions. Its operations:
//
//   - search {query, regex, caseSensitive, toolOutput, conv, cursor}: one
//     page of matches (conversationSearchPage). Nothing is indexed: each
//     page reads the next few conversations, newest first, from their live
//     documents or what they stored, and the pin asks for pages until it has
//     enough or there are none left.
//   - edited {conv}: the files a conversation's completed edit and write
//     calls wrote, relative to the tree the call names (conversationEdits).

// conversationsToolID is the conversations tool's id on the wire.
const conversationsToolID = "conversations"

// What one page of a conversation search reads and returns. A page ends
// after convSearchPageConversations conversations, or sooner once it holds
// convSearchPageHits hits, so a page costs about the same however the
// matches fall; the pin asks for the next one with the cursor it was given.
const (
	convSearchPageConversations = 20
	convSearchPageHits          = 200
	// convSearchHitsPerConversation caps the hits one conversation lists;
	// the rest are only counted.
	convSearchHitsPerConversation = 30
	// convSearchHitsPerField caps the hits taken from one piece of text — a
	// long command output that matches on every line is one place to look,
	// not a hundred.
	convSearchHitsPerField = 3
	// How much text a hit shows either side of the match, in bytes.
	convSnippetBefore = 60
	convSnippetAfter  = 120
	// convSnippetMatch caps the match itself, which a loose regex can make
	// as long as the text.
	convSnippetMatch = 200
	// convSearchMaxQuery is the longest query accepted, as grep's.
	convSearchMaxQuery = 1000
)

// conversationSearchRequest is a search's parameters. Query is literal unless
// Regex; matching ignores case unless CaseSensitive. ToolOutput adds what
// tool calls returned to what is searched, which by default is what was
// said and what the tools were asked to do. Conv, when set, searches that
// conversation alone. Cursor is the previous page's Next (convSearchCursor),
// ” for the first.
type conversationSearchRequest struct {
	Query         string `json:"query"`
	Regex         bool   `json:"regex"`
	CaseSensitive bool   `json:"caseSensitive"`
	ToolOutput    bool   `json:"toolOutput"`
	Conv          string `json:"conv"`
	Cursor        string `json:"cursor"`
}

// conversationSearchPage is one page of a search: the conversations on it
// that matched, newest first, and the cursor of the next page — ” when every
// conversation has been read. Scanned and Total say how far through the
// project's conversations the search is, counting this page.
type conversationSearchPage struct {
	Conversations []conversationHits `json:"conversations"`
	Next          string             `json:"next"`
	Scanned       int                `json:"scanned"`
	Total         int                `json:"total"`
}

// conversationHits is one conversation's matches, in transcript order. Count
// is every match found in it, of which Hits lists the first few.
type conversationHits struct {
	Conv    string            `json:"conv"`
	Title   string            `json:"title"`
	Updated int64             `json:"updated"`
	Hits    []conversationHit `json:"hits"`
	Count   int               `json:"count"`
}

// conversationHit is one match: the item it is in, by id (an item in a
// sub-thread too, which a reveal finds by its id alone), what kind of text it
// matched, and the match with a little of the text either side, whitespace
// collapsed. Kind is user, assistant, thinking, summary (a compaction fold's
// result), thread (a sub-thread's goal), tool (what a tool was asked) or result (what it
// returned). Tool names the tool for those two; Thread is the goal of the
// sub-thread the item is in, ” for the conversation's own.
type conversationHit struct {
	Item   string `json:"item"`
	Kind   string `json:"kind"`
	Tool   string `json:"tool,omitempty"`
	Thread string `json:"thread,omitempty"`
	Before string `json:"before"`
	Match  string `json:"match"`
	After  string `json:"after"`
}

// conversationEdits is the edited operation's answer: the files, sorted,
// each relative to the tree the call named.
type conversationEdits struct {
	Files []string `json:"files"`
}

// registerConversationsTool adds the conversations tool to the server's ops
// table.
func (s *Server) registerConversationsTool(table *ops.Table) {
	table.Register(conversationsToolID, ops.Registration{
		Factory:    func(scope ops.PathScope) ops.Operations { return conversationsTool{s: s, scope: scope} },
		ClientOnly: true,
	})
}

// conversationsTool is the conversations tool, called in one tree.
type conversationsTool struct {
	s     *Server
	scope ops.PathScope
}

// Execute runs one of the conversations tool's operations.
func (c conversationsTool) Execute(ctx context.Context, operation string, params map[string]any) (any, error) {
	switch operation {
	case "search":
		req, err := paramsAs[conversationSearchRequest](params)
		if err != nil {
			return nil, err
		}
		return c.s.searchConversations(ctx, req)
	case "edited":
		p, err := paramsAs[struct{ Conv string }](params)
		if err != nil {
			return nil, err
		}
		return c.s.conversationEdits(p.Conv, c.scope.Root())
	}
	return nil, fmt.Errorf("unknown conversations operation: %s", operation)
}

// convSearchMatcher compiles a search's query: literal unless regex, case
// ignored unless asked to match it.
func convSearchMatcher(req conversationSearchRequest) (*regexp.Regexp, error) {
	if strings.TrimSpace(req.Query) == "" {
		return nil, msg.NewError("Nothing to search for.")
	}
	if len(req.Query) > convSearchMaxQuery {
		return nil, msg.NewError("The search is too long.")
	}
	pattern := req.Query
	if !req.Regex {
		pattern = regexp.QuoteMeta(pattern)
	}
	if !req.CaseSensitive {
		pattern = "(?i)" + pattern
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, msg.NewError("Not a regular expression: {detail}", "detail", err.Error())
	}
	return re, nil
}

// convSearchEntry is a conversation in the order a search reads them.
type convSearchEntry struct {
	id, dir string
	// updated is when its document was last stored, in Unix milliseconds,
	// as the order and the answer have it; stored is the same in
	// nanoseconds, as a cursor's checked is compared with it.
	updated, stored int64
}

// key is the entry as a cursor names its place.
func (e convSearchEntry) key() string { return strconv.FormatInt(e.updated, 10) + "/" + e.id }

// convSearchCursor is where a search has got to: the place in the order of
// the last conversation it read (convSearchEntry.key), and when the page that
// read it looked at the folders, in Unix nanoseconds. A conversation stored
// since then has moved ahead of the place, into the part of the order already
// passed, so the next page reads it there — whether or not an earlier page
// read it before it changed.
type convSearchCursor struct {
	place   string
	checked int64
}

// String is the cursor on the wire: "checked|place".
func (c convSearchCursor) String() string {
	return strconv.FormatInt(c.checked, 10) + "|" + c.place
}

// parseConvSearchCursor reads a cursor; ok is false for ” and for one it
// cannot read, which starts the search from the newest.
func parseConvSearchCursor(s string) (convSearchCursor, bool) {
	at, place, found := strings.Cut(s, "|")
	if !found {
		return convSearchCursor{}, false
	}
	checked, err := strconv.ParseInt(at, 10, 64)
	if err != nil {
		return convSearchCursor{}, false
	}
	return convSearchCursor{place: place, checked: checked}, true
}

// after reports whether e comes after the place a cursor names, in the order
// newest first, then by id.
func (e convSearchEntry) after(place string) bool {
	at, id, ok := strings.Cut(place, "/")
	if !ok {
		return true
	}
	updated, err := strconv.ParseInt(at, 10, 64)
	if err != nil {
		return true
	}
	return e.updated < updated || (e.updated == updated && e.id > id)
}

// searchConversations reads one page of a search (see the conversations
// tool). Conversations are taken newest first by when their document was
// last stored, which a loaded one does every few seconds while it changes;
// binned ones are not searched. A page first reads every conversation stored
// since the last page looked (convSearchCursor) — the few being worked in, not
// counted against the page's size — then carries on from the cursor's place.
// One read again is answered again, and the caller keeps the later answer.
func (s *Server) searchConversations(ctx context.Context, req conversationSearchRequest) (conversationSearchPage, error) {
	re, err := convSearchMatcher(req)
	if err != nil {
		return conversationSearchPage{}, err
	}
	cursor, resumed := parseConvSearchCursor(req.Cursor)
	page := conversationSearchPage{Conversations: []conversationHits{}}
	dir := conversationDirectory{s}
	// Taken before any folder is looked at: a conversation stored after it
	// carries a later time, and the next page reads it.
	checked := time.Now().UnixNano()
	idx := dir.scan()
	if idx == nil {
		return page, nil
	}
	entries := make([]convSearchEntry, 0, len(idx.ByID))
	for id, folder := range idx.ByID {
		if req.Conv != "" && id != req.Conv {
			continue
		}
		e := convSearchEntry{id: id, dir: folder}
		if info, err := os.Stat(core.ConvDocPath(folder)); err == nil {
			e.stored = info.ModTime().UnixNano()
		} else if info, err := os.Stat(folder); err == nil {
			e.stored = info.ModTime().UnixNano()
		}
		e.updated = e.stored / int64(time.Millisecond)
		entries = append(entries, e)
	}
	slices.SortFunc(entries, func(a, b convSearchEntry) int {
		if a.updated != b.updated {
			if a.updated > b.updated {
				return -1
			}
			return 1
		}
		return strings.Compare(a.id, b.id)
	})
	page.Total = len(entries)

	hits := 0
	read := 0
	place := cursor.place
	for i, e := range entries {
		passed := resumed && !e.after(cursor.place)
		// Stored since the last page looked: moved into the part passed, and
		// read again.
		if passed && e.stored <= cursor.checked {
			page.Scanned = i + 1
			continue
		}
		if ctx.Err() != nil {
			return page, ctx.Err()
		}
		if !passed {
			// A page reads at least one conversation from its place onwards,
			// so ones stored on every page cannot fill each with their hits
			// and hold the search where it is.
			if read == convSearchPageConversations || (hits >= convSearchPageHits && read > 0) {
				page.Next = convSearchCursor{place: place, checked: checked}.String()
				return page, nil
			}
			read++
			place = e.key()
		}
		page.Scanned = i + 1
		found := searchTranscript(dir.itemsOf(e.id, e.dir), re, req.ToolOutput)
		if found.Count == 0 {
			continue
		}
		found.Conv, found.Title, found.Updated = e.id, idx.Names[e.id], e.updated
		page.Conversations = append(page.Conversations, found)
		hits += len(found.Hits)
	}
	return page, nil
}

// searchTranscript finds the matches in one conversation's items (see
// conversationHits), leaving its Conv, Title and Updated to the caller.
// What is searched is what someone said or asked for: the user's messages,
// the agent's text and thinking, compaction summaries, sub-threads' goals and
// everything inside them, and what tools were asked — and, with toolOutput,
// what they returned. System prompts, reminders and the files a conversation
// was seeded with are standing context, not the conversation, and are not.
func searchTranscript(items []worker.ConversationItem, re *regexp.Regexp, toolOutput bool) conversationHits {
	found := conversationHits{Hits: []conversationHit{}}
	var walk func(items []worker.ConversationItem, thread string)
	walk = func(items []worker.ConversationItem, thread string) {
		for _, item := range items {
			add := func(kind, text string) {
				for _, at := range re.FindAllStringIndex(text, convSearchHitsPerField) {
					if at[0] == at[1] {
						continue
					}
					found.Count++
					if len(found.Hits) >= convSearchHitsPerConversation {
						continue
					}
					hit := snippetAt(text, at[0], at[1])
					hit.Item, hit.Kind, hit.Thread = item.ItemID, kind, thread
					if kind == "tool" || kind == "result" {
						hit.Tool = toolDisplayName(item.ToolName)
					}
					found.Hits = append(found.Hits, hit)
				}
			}
			switch item.Type {
			case worker.ItemTypeUser, worker.ItemTypeAssistant, worker.ItemTypeThinking:
				add(item.Type, item.Content)
			case worker.ItemTypeToolAction:
				add("tool", jsonText(item.ToolInput))
				if toolOutput {
					add("result", jsonText(item.Result))
				}
			case worker.ItemTypeThread:
				add("thread", item.Goal)
				// A compaction fold's result is its summary. A stub (FoldRef)
				// repeats the summary of the fold it stands for, which is
				// searched where that fold is.
				if item.BoundedCompaction && item.FoldRef == "" {
					add("summary", jsonText(item.Result))
				}
				if item.AliasOf != "" {
					continue
				}
				var nested []worker.ConversationItem
				if json.Unmarshal(item.Items, &nested) == nil {
					walk(nested, item.Goal)
				}
			}
		}
	}
	walk(items, "")
	return found
}

// toolDisplayName is a tool's name without the MCP server prefix it may carry
// ("mcp__juggler__edit" is edit).
func toolDisplayName(name string) string {
	if at := strings.LastIndex(name, "__"); at >= 0 {
		return name[at+2:]
	}
	return name
}

// jsonText is the text a tool's input or result holds: every string in it,
// one per line, in the order they were written — a command, a path, a file's
// new text — without the keys or the punctuation around them. Anything that
// is not JSON is taken as it is.
func jsonText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	if !json.Valid(raw) {
		return string(raw)
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	// One frame per open object or array; an object's frame says whether the
	// next token in it is a key.
	type frame struct{ object, wantKey bool }
	var stack []frame
	// valueDone records that a value has been read in the innermost frame,
	// so an object's next token is a key again.
	valueDone := func() {
		if n := len(stack); n > 0 && stack[n-1].object {
			stack[n-1].wantKey = true
		}
	}
	var parts []string
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		if d, ok := tok.(json.Delim); ok {
			switch d {
			case '{':
				if n := len(stack); n > 0 && stack[n-1].object {
					stack[n-1].wantKey = false
				}
				stack = append(stack, frame{object: true, wantKey: true})
			case '[':
				if n := len(stack); n > 0 && stack[n-1].object {
					stack[n-1].wantKey = false
				}
				stack = append(stack, frame{})
			default:
				stack = stack[:max(len(stack)-1, 0)]
				valueDone()
			}
			continue
		}
		if n := len(stack); n > 0 && stack[n-1].object && stack[n-1].wantKey {
			stack[n-1].wantKey = false
			continue
		}
		if s, ok := tok.(string); ok {
			parts = append(parts, s)
		}
		valueDone()
	}
	return strings.Join(parts, "\n")
}

// snippetAt is the hit for the match text[start:end]: the match, capped, and
// a little of the text either side, each cut on a character boundary and
// marked where it was cut, whitespace collapsed to single spaces.
func snippetAt(text string, start, end int) conversationHit {
	from := max(start-convSnippetBefore, 0)
	for from > 0 && !utf8.RuneStart(text[from]) {
		from++
	}
	to := min(end+convSnippetAfter, len(text))
	for to < len(text) && !utf8.RuneStart(text[to]) {
		to--
	}
	matchEnd := min(end, start+convSnippetMatch)
	for matchEnd < end && !utf8.RuneStart(text[matchEnd]) {
		matchEnd--
	}
	before := collapseSpace(text[from:start])
	if from > 0 {
		before = "…" + strings.TrimLeftFunc(before, unicode.IsSpace)
	}
	match := collapseSpace(text[start:matchEnd])
	if matchEnd < end {
		match += "…"
	}
	after := collapseSpace(text[end:to])
	if to < len(text) {
		after = strings.TrimRightFunc(after, unicode.IsSpace) + "…"
	}
	return conversationHit{Before: before, Match: match, After: after}
}

// collapseSpace is s with every run of whitespace made one space, so a hit
// reads as one line wherever the match fell.
func collapseSpace(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	space := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !space {
				b.WriteByte(' ')
			}
			space = true
			continue
		}
		space = false
		b.WriteRune(r)
	}
	return b.String()
}

// conversationEdits is the files the conversation's completed edit and write
// calls wrote, in its own thread and its sub-threads, relative to root and
// sorted; a file outside root is left out. A conversation the project does
// not have is refused.
func (s *Server) conversationEdits(conv, root string) (conversationEdits, error) {
	if conv == "" {
		return conversationEdits{}, msg.NewError("Which conversation?")
	}
	_, items, found := conversationDirectory{s}.Transcript(conv)
	if !found {
		return conversationEdits{}, msg.NewError("No such conversation")
	}
	scope := digestScope{root: root}
	seen := map[string]bool{}
	var walk func(items []worker.ConversationItem)
	walk = func(items []worker.ConversationItem) {
		for _, item := range items {
			switch {
			case item.Type == worker.ItemTypeThread && item.AliasOf == "":
				var nested []worker.ConversationItem
				if json.Unmarshal(item.Items, &nested) == nil {
					walk(nested)
				}
			case writesFiles(item):
				var input struct {
					Path     string `json:"path"`
					FilePath string `json:"file_path"`
				}
				if json.Unmarshal(item.ToolInput, &input) != nil {
					continue
				}
				for _, raw := range []string{input.Path, input.FilePath} {
					if p, ok := scope.inRepo(raw); ok {
						seen[p] = true
					}
				}
			}
		}
	}
	walk(items)
	files := make([]string, 0, len(seen))
	for p := range seen {
		files = append(files, p)
	}
	slices.Sort(files)
	return conversationEdits{Files: files}, nil
}
