//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/worker"
)

// hitLine renders a hit as "kind[tool][@thread]: before[match]after" for
// comparison.
func hitLine(h conversationHit) string {
	where := h.Kind
	if h.Tool != "" {
		where += "(" + h.Tool + ")"
	}
	if h.Thread != "" {
		where += "@" + h.Thread
	}
	return fmt.Sprintf("%s: %s[%s]%s", where, h.Before, h.Match, h.After)
}

func searchPage(t *testing.T, s *Server, req conversationSearchRequest) conversationSearchPage {
	t.Helper()
	page, err := s.searchConversations(t.Context(), req)
	if err != nil {
		t.Fatalf("search %+v: %v", req, err)
	}
	return page
}

// A search reads what was said and asked for — the user's messages, the
// agent's text, what tools were asked, sub-threads' goals and everything in
// them — and not the standing context a conversation was seeded with. What a
// tool returned is searched only when asked for. A literal query is literal
// and ignores case unless told otherwise; a regex is a regex.
func TestConversationSearchFindsWhatWasSaid(t *testing.T) {
	s := newTestServerStateWithProject(t)
	done := worker.StateCompleted
	result, _ := json.Marshal(map[string]any{"output": "the parser.go test passed"})
	tool := toolItem(t, "tu1", "mcp__juggler__bash", done, map[string]any{"command": "go test ./parser/...", "timeout": 30})
	tool.ItemID, tool.Result = "i_tool", result
	nestedUser := userItem("look at the PARSER tables")
	nestedUser.ItemID = "i_nested"
	id := storedTranscript(t, s, "Parser work",
		[]worker.ConversationItem{
			{Type: worker.ItemTypeSystemPrompt, ItemID: "i_sys", Content: "You know about the parser."},
			{Type: worker.ItemTypeUser, ItemID: "i_user", Content: "Fix the parser,\n  please"},
			{Type: worker.ItemTypeAssistant, ItemID: "i_asst", Content: "Looking at the parser."},
			tool,
		},
		[]worker.ConversationItem{nestedUser},
		nil)

	page := searchPage(t, s, conversationSearchRequest{Query: "parser"})
	if len(page.Conversations) != 1 || page.Conversations[0].Conv != id || page.Conversations[0].Title != "Parser work" {
		t.Fatalf("conversations = %+v, want only %s", page.Conversations, id)
	}
	var got []string
	var items []string
	for _, h := range page.Conversations[0].Hits {
		got = append(got, hitLine(h))
		items = append(items, h.Item)
	}
	want := []string{
		"user: Fix the [parser], please",
		"assistant: Looking at the [parser].",
		"tool(bash): go test ./[parser]/...",
		"user@a sub-task: look at the [PARSER] tables",
	}
	if !slices.Equal(got, want) {
		t.Errorf("hits:\n got %q\nwant %q", got, want)
	}
	if wantItems := []string{"i_user", "i_asst", "i_tool", "i_nested"}; !slices.Equal(items, wantItems) {
		t.Errorf("items = %v, want %v", items, wantItems)
	}
	if page.Next != "" || page.Scanned != 1 || page.Total != 1 {
		t.Errorf("page = next %q, scanned %d of %d; want the last page, 1 of 1", page.Next, page.Scanned, page.Total)
	}

	page = searchPage(t, s, conversationSearchRequest{Query: "parser.go", ToolOutput: true})
	if len(page.Conversations) != 1 || len(page.Conversations[0].Hits) != 1 ||
		hitLine(page.Conversations[0].Hits[0]) != "result(bash): the [parser.go] test passed" {
		t.Errorf("with tool output = %+v, want the result's hit alone", page.Conversations)
	}
	if page := searchPage(t, s, conversationSearchRequest{Query: "parser.go"}); len(page.Conversations) != 0 {
		t.Errorf("without tool output = %+v, want nothing: the literal dot matches no message", page.Conversations)
	}
	if page := searchPage(t, s, conversationSearchRequest{Query: "PARSER", CaseSensitive: true}); len(page.Conversations) != 1 ||
		len(page.Conversations[0].Hits) != 1 || page.Conversations[0].Hits[0].Item != "i_nested" {
		t.Errorf("case-sensitive = %+v, want the nested message alone", page.Conversations)
	}
	if page := searchPage(t, s, conversationSearchRequest{Query: `pars\w+ tables`, Regex: true}); len(page.Conversations) != 1 ||
		len(page.Conversations[0].Hits) != 1 || page.Conversations[0].Hits[0].Match != "PARSER tables" {
		t.Errorf("regex = %+v, want the nested message's match", page.Conversations)
	}
	if page := searchPage(t, s, conversationSearchRequest{Query: "know about"}); len(page.Conversations) != 0 {
		t.Errorf("system prompt = %+v, want it not searched", page.Conversations)
	}
	if _, err := s.searchConversations(t.Context(), conversationSearchRequest{Query: "("}); err != nil {
		t.Errorf("a literal ( is refused (%v), want it searched as text", err)
	}
	if _, err := s.searchConversations(t.Context(), conversationSearchRequest{Query: "(", Regex: true}); err == nil {
		t.Error("an invalid regex searched, want it refused")
	}
	if _, err := s.searchConversations(t.Context(), conversationSearchRequest{Query: "  "}); err == nil {
		t.Error("a blank query searched, want it refused")
	}
}

// A search reads the conversations a page at a time, and the cursor of one
// page starts the next where it stopped: every conversation is read exactly
// once, and Conv narrows the search to one.
func TestConversationSearchPages(t *testing.T) {
	s := newTestServerStateWithProject(t)
	total := convSearchPageConversations*2 + 3
	ids := map[string]bool{}
	for i := range total {
		id := storedTranscript(t, s, fmt.Sprintf("Chat %d", i), []worker.ConversationItem{userItem("find the needle")}, nil, nil)
		ids[id] = true
	}

	seen := map[string]int{}
	cursor := ""
	pages := 0
	for {
		page := searchPage(t, s, conversationSearchRequest{Query: "needle", Cursor: cursor})
		pages++
		if page.Total != total {
			t.Fatalf("page %d total = %d, want %d", pages, page.Total, total)
		}
		for _, c := range page.Conversations {
			seen[c.Conv]++
		}
		if page.Next == "" {
			if page.Scanned != total {
				t.Errorf("last page scanned %d, want %d", page.Scanned, total)
			}
			break
		}
		if pages > total {
			t.Fatal("the search never ended")
		}
		cursor = page.Next
	}
	if pages != 3 {
		t.Errorf("pages = %d, want 3 of at most %d conversations", pages, convSearchPageConversations)
	}
	for id := range ids {
		if seen[id] != 1 {
			t.Errorf("conversation %s found %d times, want once", id, seen[id])
		}
	}

	var one string
	for id := range ids {
		one = id
		break
	}
	page := searchPage(t, s, conversationSearchRequest{Query: "needle", Conv: one})
	if len(page.Conversations) != 1 || page.Conversations[0].Conv != one || page.Total != 1 {
		t.Errorf("narrowed to %s = %+v (total %d), want it alone", one, page.Conversations, page.Total)
	}
}

// A conversation stored again between two pages has moved ahead of the
// cursor, into the part of the order already read: the next page reads it
// there, whether or not an earlier page had, so a search that runs while
// conversations change still reads every one of them.
func TestConversationSearchPagesWhileStored(t *testing.T) {
	s := newTestServerStateWithProject(t)
	total := convSearchPageConversations*2 + 3
	for i := range total {
		storedTranscript(t, s, fmt.Sprintf("Chat %d", i), []worker.ConversationItem{userItem("find the needle")}, nil, nil)
	}
	idx := conversationDirectory{s}.scan()
	store := func(id string) {
		t.Helper()
		// Now, as a store would: after the first page looked, before the next.
		now := time.Now()
		if err := os.Chtimes(core.ConvDocPath(idx.ByID[id]), now, now); err != nil {
			t.Fatal(err)
		}
	}

	first := searchPage(t, s, conversationSearchRequest{Query: "needle"})
	seen := map[string]int{}
	for _, c := range first.Conversations {
		seen[c.Conv]++
	}
	var unread, read string
	for id := range idx.ByID {
		if seen[id] == 0 && unread == "" {
			unread = id
		}
		if seen[id] == 1 && read == "" {
			read = id
		}
	}
	store(unread)
	store(read)

	for cursor, pages := first.Next, 1; cursor != ""; pages++ {
		if pages > total {
			t.Fatal("the search never ended")
		}
		page := searchPage(t, s, conversationSearchRequest{Query: "needle", Cursor: cursor})
		for _, c := range page.Conversations {
			seen[c.Conv]++
		}
		cursor = page.Next
	}
	for id := range idx.ByID {
		if seen[id] == 0 {
			t.Errorf("conversation %s was never read (stored mid-search: %v)", id, id == unread)
		}
	}
	if seen[read] != 2 {
		t.Errorf("a conversation read and then stored again was found %d times, want twice (once as it changed)", seen[read])
	}
}

// A hit shows a little text either side of the match, cut on a character
// boundary and marked where it was cut, and one long text that matches on
// every line gives a few hits, not hundreds — though every match is counted.
func TestConversationSearchSnippets(t *testing.T) {
	long := strings.Repeat("é", 100) + " needle " + strings.Repeat("ü", 100)
	h := snippetAt(long, strings.Index(long, "needle"), strings.Index(long, "needle")+len("needle"))
	if !strings.HasPrefix(h.Before, "…") || !strings.HasSuffix(h.After, "…") || h.Match != "needle" {
		t.Errorf("snippet = %q[%q]%q, want both sides cut and marked", h.Before, h.Match, h.After)
	}
	for _, part := range []string{h.Before, h.After} {
		if strings.ContainsRune(part, '\uFFFD') {
			t.Errorf("snippet part %q was cut inside a character", part)
		}
	}

	var lines []string
	for range 50 {
		lines = append(lines, "needle")
	}
	output, _ := json.Marshal(strings.Join(lines, "\n"))
	item := worker.ConversationItem{Type: worker.ItemTypeToolAction, ItemID: "i", ToolName: "bash", Result: output}
	found := searchTranscript([]worker.ConversationItem{item}, mustMatcher(t, "needle"), true)
	if len(found.Hits) != convSearchHitsPerField || found.Count != convSearchHitsPerField {
		t.Errorf("one long output gave %d hits (count %d), want %d", len(found.Hits), found.Count, convSearchHitsPerField)
	}

	var many []worker.ConversationItem
	for i := range convSearchHitsPerConversation + 5 {
		many = append(many, worker.ConversationItem{Type: worker.ItemTypeUser, ItemID: fmt.Sprint(i), Content: "needle"})
	}
	found = searchTranscript(many, mustMatcher(t, "needle"), false)
	if len(found.Hits) != convSearchHitsPerConversation || found.Count != convSearchHitsPerConversation+5 {
		t.Errorf("many messages gave %d hits (count %d), want %d listed of %d", len(found.Hits), found.Count,
			convSearchHitsPerConversation, convSearchHitsPerConversation+5)
	}
}

// A tool's input is searched as the strings in it — not its keys, numbers or
// punctuation — so a query for a key name finds nothing and one for a value
// finds it, however deep.
func TestConversationSearchToolInputText(t *testing.T) {
	raw := json.RawMessage(`{"command":"make check","options":{"env":["A=1","B=2"],"command":7},"note":null}`)
	if got, want := jsonText(raw), "make check\nA=1\nB=2"; got != want {
		t.Errorf("jsonText = %q, want %q", got, want)
	}
	if got := jsonText(json.RawMessage(`not json`)); got != "not json" {
		t.Errorf("jsonText of text = %q, want it as it is", got)
	}
}

// A compaction's summary is the result of the fold thread that holds the
// history it summarised, and a search finds it there as a summary hit on that
// thread. A stub standing in a later fold for an earlier one carries the same
// summary and gives no second hit.
func TestConversationSearchFindsCompactionSummaries(t *testing.T) {
	s := newTestServerStateWithProject(t)
	summary, _ := json.Marshal("Earlier we rewrote the lexer tables.")
	fold := worker.ConversationItem{
		Type: worker.ItemTypeThread, ItemID: "i_fold", Goal: "Compacted conversation history",
		BoundedCompaction: true, Result: summary,
	}
	stub := fold
	stub.ItemID, stub.FoldRef = "i_stub", "i_fold"
	storedTranscript(t, s, "Compacted",
		[]worker.ConversationItem{fold, {Type: worker.ItemTypeUser, ItemID: "i_user", Content: "now the lexer tests"}},
		[]worker.ConversationItem{stub}, nil)

	page := searchPage(t, s, conversationSearchRequest{Query: "lexer"})
	if len(page.Conversations) != 1 {
		t.Fatalf("conversations = %+v, want one", page.Conversations)
	}
	var got, items []string
	for _, h := range page.Conversations[0].Hits {
		got = append(got, hitLine(h))
		items = append(items, h.Item)
	}
	if want := []string{"summary: Earlier we rewrote the [lexer] tables.", "user: now the [lexer] tests"}; !slices.Equal(got, want) {
		t.Errorf("hits:\n got %q\nwant %q", got, want)
	}
	if want := []string{"i_fold", "i_user"}; !slices.Equal(items, want) {
		t.Errorf("items = %v, want %v", items, want)
	}
}

func mustMatcher(t *testing.T, query string) *regexp.Regexp {
	t.Helper()
	re, err := convSearchMatcher(conversationSearchRequest{Query: query})
	if err != nil {
		t.Fatal(err)
	}
	return re
}

// A conversation's edits are the files its completed edits and writes wrote,
// in sub-threads too, relative to the tree asked about; a cancelled edit, a
// file outside the tree and a conversation the project lacks give nothing.
func TestConversationEdits(t *testing.T) {
	s := newTestServerStateWithProject(t)
	root := t.TempDir()
	done := worker.StateCompleted
	id := storedTranscript(t, s, "Edits",
		[]worker.ConversationItem{
			toolItem(t, "tu1", "edit", done, map[string]any{"path": filepath.Join(root, "pkg", "a.go")}),
			toolItem(t, "tu2", "write", done, map[string]any{"file_path": "docs/readme.md"}),
			toolItem(t, "tu3", "edit", worker.StateCancelled, map[string]any{"path": "pkg/denied.go"}),
			toolItem(t, "tu4", "write", done, map[string]any{"path": filepath.Join(t.TempDir(), "elsewhere.go")}),
			toolItem(t, "tu5", "bash", done, map[string]any{"command": "touch pkg/b.go"}),
		},
		[]worker.ConversationItem{
			toolItem(t, "tu6", "mcp__juggler__edit", done, map[string]any{"path": "./pkg/../pkg/a.go"}),
			toolItem(t, "tu7", "edit", done, map[string]any{"path": "pkg/c.go"}),
		},
		nil)

	got, err := s.conversationEdits(id, root)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"docs/readme.md", "pkg/a.go", "pkg/c.go"}; !slices.Equal(got.Files, want) {
		t.Errorf("edits = %v, want %v", got.Files, want)
	}
	if _, err := s.conversationEdits("conv_nobody", root); err == nil {
		t.Error("a conversation the project lacks gave edits, want it refused")
	}

	reg, err := s.opsTable().Lookup(conversationsToolID)
	if err != nil || !reg.ClientOnly {
		t.Errorf("conversations tool = %+v, %v; want a ClientOnly registration, never one of the agent's", reg, err)
	}
}
