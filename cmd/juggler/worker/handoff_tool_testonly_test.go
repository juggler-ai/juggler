//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !production

package worker

import (
	"encoding/json"
	"strings"
	"testing"

	ycrdt "github.com/skyterra/y-crdt"

	"juggler/cmd/juggler/providers/provider"
)

// feedEngineOffering answers the engine's context and tools requests until stop
// closes, offering the named tools, so a scripted response may call them.
func feedEngineOffering(w *ConversationWorker, stop chan struct{}, names ...string) {
	ctxResp, _ := json.Marshal(map[string]any{
		"type": "render-context-items-result", "systemPrompt": "sys", "contexts": []any{},
	})
	tools := make([]any, 0, len(names))
	for _, name := range names {
		tools = append(tools, map[string]any{
			"name": name, "description": name, "input_schema": map[string]any{"type": "object"},
		})
	}
	toolsResp, _ := json.Marshal(map[string]any{"type": "tools-result", "tools": tools})
	go func() {
		for w.engine.contextReply.inject(stop, ctxResp) {
		}
	}()
	go func() {
		for w.engine.toolsReply.inject(stop, toolsResp) {
		}
	}()
}

// shareConversationForTest publishes a second live run, so no run owns the
// conversation exclusively until the test ends.
func shareConversationForTest(t *testing.T, w *ConversationWorker) {
	t.Helper()
	other := newTurnState()
	w.registerLiveRun("other-thread", other)
	t.Cleanup(func() { w.sched.unregister(other) })
}

// freshContextCall is a response that calls fresh_context alone.
func freshContextCall(id, note string) MockResponse {
	input, _ := json.Marshal(map[string]string{keyNote: note})
	return MockResponse{
		Blocks: []LLMResponseBlock{
			{Type: "text", Content: "handing off"},
			{Type: "tool_use", ID: id, Name: freshContextToolName, Input: input},
		},
		StopReason: "tool_use",
	}
}

// acceptedFreshContext is an accepted fresh_context result standing unfolded,
// as it stands between its writing and its fold.
func acceptedFreshContext(id, note string) ConversationItem {
	input, _ := json.Marshal(map[string]string{keyNote: note})
	result, _ := json.Marshal(map[string]any{keyContent: freshContextAccepted, keyIsError: false})
	return ConversationItem{
		Type: ItemTypeMetaToolResult, ItemID: id, ToolUseID: "tu-" + id, ToolName: freshContextToolName,
		ToolInput: input, Result: result,
	}
}

// freshContextInput is a fresh_context call's input carrying note.
func freshContextInput(note string) json.RawMessage {
	input, _ := json.Marshal(map[string]string{keyNote: note})
	return input
}

// requestMessages decodes the messages of a recorded request.
func requestMessages(t *testing.T, raw json.RawMessage) []map[string]any {
	t.Helper()
	var req struct {
		Messages []map[string]any `json:"messages"`
	}
	if err := json.Unmarshal(raw, &req); err != nil || len(req.Messages) == 0 {
		t.Fatalf("request carries no messages (%v): %s", err, raw)
	}
	return req.Messages
}

// resultByID finds itemID among items, then inside each fold's nested items.
func resultByID(t *testing.T, items []ConversationItem, itemID string) ConversationItem {
	t.Helper()
	for _, it := range items {
		if it.ItemID == itemID {
			return it
		}
	}
	for _, it := range items {
		for _, nested := range threadNestedItems(it) {
			if nested.ItemID == itemID {
				return nested
			}
		}
	}
	t.Fatalf("no item %q, standing or folded: %s", itemID, itemIDs(items))
	return ConversationItem{}
}

// TestFreshContextRequestAfterHandoff: the request after a handoff is the note
// and nothing of what it replaced. It ends in a user-role message, so every
// provider accepts it, and carries no fresh_context tool_use: the call and its
// result fold with the history, leaving one copy of the note on the wire. At
// the root no user message is kept verbatim.
func TestFreshContextRequestAfterHandoff(t *testing.T) {
	w := idleWorkerOn(t, "conv-fresh-context", newFakeClock())
	w.setMockResponses([]MockResponse{
		freshContextCall("tu-fc", "NOTE: carry on with step two"),
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "done"}}, StopReason: "end_turn"},
	})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	feedEngineOffering(w, stop, freshContextToolName)

	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "ORIGINAL REQUEST"})
	w.quiesce(t)

	requests := w.mock().sentRequests()
	if len(requests) != 2 {
		t.Fatalf("sent %d requests, want 2", len(requests))
	}
	messages := requestMessages(t, requests[1])
	lastRole := ""
	for _, m := range messages {
		msgType, _ := m["type"].(string)
		if role := provider.MessageTypeToRole(msgType); role != "" {
			lastRole = role
		}
	}
	if lastRole != "user" {
		t.Fatalf("request after the handoff ends in a %q message, want user: %v", lastRole, messages)
	}
	wire, _ := json.Marshal(messages)
	if strings.Contains(string(wire), freshContextToolName) {
		t.Fatalf("request after the handoff still carries the fresh_context call: %s", wire)
	}
	if strings.Contains(string(wire), "ORIGINAL REQUEST") {
		t.Fatalf("the root kept a user message verbatim: %s", wire)
	}
	if !strings.Contains(string(wire), "NOTE: carry on with step two") {
		t.Fatalf("request after the handoff lacks the note: %s", wire)
	}

	items := w.doc.GetItems()
	folds := handoffFolds(items)
	if len(folds) != 1 {
		t.Fatalf("%d handoff folds, want 1: %s", len(folds), itemIDs(items))
	}
	if threadResultString(folds[0]) != "NOTE: carry on with step two" {
		t.Errorf("fold result = %q, want the note", threadResultString(folds[0]))
	}
}

// TestFreshContextWithSiblingsIsRefused: a note written beside other calls was
// written before their results existed. Only fresh_context is refused; its
// sibling runs, and nothing folds.
func TestFreshContextWithSiblingsIsRefused(t *testing.T) {
	w := idleWorkerOn(t, "conv-fresh-context-siblings", newFakeClock())
	note, _ := json.Marshal(map[string]string{keyNote: "a note"})
	w.setMockResponses([]MockResponse{
		{
			Blocks: []LLMResponseBlock{
				{Type: "tool_use", ID: "tu-fc", Name: freshContextToolName, Input: note},
				{Type: "tool_use", ID: "tu-drop", Name: "drop_context_items", Input: json.RawMessage(`{"itemIds":[]}`)},
			},
			StopReason: "tool_use",
		},
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "done"}}, StopReason: "end_turn"},
	})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	feedEngineOffering(w, stop, freshContextToolName, "drop_context_items")

	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "go"})
	w.quiesce(t)

	items := w.doc.GetItems()
	if folds := handoffFolds(items); len(folds) != 0 {
		t.Fatalf("a refused handoff folded: %s", itemIDs(items))
	}
	var fc, drop *ConversationItem
	for i := range items {
		switch items[i].ToolUseID {
		case "tu-fc":
			fc = &items[i]
		case "tu-drop":
			drop = &items[i]
		}
	}
	if fc == nil || !fc.IsError || !strings.Contains(string(fc.Result), "on its own") {
		t.Fatalf("fresh_context result = %+v, want a refusal saying to call it on its own", fc)
	}
	if drop == nil || drop.IsError {
		t.Fatalf("the sibling did not run: %+v", drop)
	}
}

// TestFreshContextNothingToFold: a sub-thread's first call keeps its run
// starter, so a handoff there would replace nothing but itself.
func TestFreshContextNothingToFold(t *testing.T) {
	w := newHandoffWorker(t)
	_, arr := handoffSubthread(t, w, []ConversationItem{
		openInvocation("invoc-1", "tu-1"),
		{Type: ItemTypeSystemReminder, ItemID: "meter-1", Source: meterSource, Content: "meter: context 1,000 tokens"},
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "handing off at once"},
	})
	r := w.ownedRun(t)
	r.t.attemptOutput = []string{"a-1"}
	input, _ := json.Marshal(map[string]string{keyNote: "a note"})
	if err := r.executeMetaTool("tu-fc", freshContextToolName, input); err != nil {
		t.Fatal(err)
	}
	items := w.doc.GetItemsFromArray(arr)
	last := items[len(items)-1]
	if last.Type != ItemTypeMetaToolResult || !last.IsError || !strings.Contains(string(last.Result), "nothing to replace") {
		t.Fatalf("last item = %+v, want a refusal: nothing to replace", last)
	}
	if folds := handoffFolds(w.doc.GetItemsFromArray(arr)); len(folds) != 0 {
		t.Fatal("a refused handoff folded")
	}
}

// TestFreshContextNothingToFoldBesideItsOwnProviderState: a response may write
// provider-state between its thinking and its text. That is the response's own
// output, as its thinking is, so a sub-thread's first call is still refused:
// folding would replace nothing the model had read before it wrote the note.
func TestFreshContextNothingToFoldBesideItsOwnProviderState(t *testing.T) {
	w := newHandoffWorker(t)
	_, arr := handoffSubthread(t, w, []ConversationItem{
		openInvocation("invoc-1", "tu-1"),
		{Type: ItemTypeSystemReminder, ItemID: "meter-1", Source: meterSource, Content: "meter: context 1,000 tokens"},
		{Type: ItemTypeThinking, ItemID: "think-1", Content: "weighing it"},
		{Type: ItemTypeProviderState, ItemID: "state-1", ProviderData: map[string]any{"signature": "x"}},
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "handing off at once"},
	})
	r := w.ownedRun(t)
	r.t.attemptOutput = []string{"think-1", "state-1", "a-1"}
	if err := r.executeMetaTool("tu-fc", freshContextToolName, freshContextInput("a note")); err != nil {
		t.Fatal(err)
	}
	items := w.doc.GetItemsFromArray(arr)
	if folds := handoffFolds(items); len(folds) != 0 {
		t.Fatalf("folded a response's own output: %s", itemIDs(items))
	}
	if last := items[len(items)-1]; !last.IsError || !strings.Contains(string(last.Result), "nothing to replace") {
		t.Fatalf("last item = %+v, want a refusal: nothing to replace", last)
	}
}

// unsettledThread is a child thread whose run has not settled.
func unsettledThread(t *testing.T, w *ConversationWorker, threadID string) {
	t.Helper()
	w.doc.ycrdtMu.Lock()
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		thread := conversationItemToYMap(ConversationItem{Type: ItemTypeThread, ItemID: threadID, Goal: "Explore"})
		thread.Set("items", ycrdt.NewYArray())
		w.doc.ensureItems().Push(ycrdt.ArrayAny{thread})
	}, w.doc.authorID)
	w.doc.ycrdtMu.Unlock()
	w.doc.InsertMessageIntoArray(w.doc.GetThreadItemsArray(threadID), 0, openInvocation("child-invoc", "tu-child"))
}

// TestFreshContextRefusedWhileAThreadInRangeRuns: a fold whose range holds a
// running thread would move that thread's tile into the fold under it. The
// call is refused at call time.
func TestFreshContextRefusedWhileAThreadInRangeRuns(t *testing.T) {
	w := newHandoffWorker(t)
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeUser, ItemID: "u-1", Content: "go"})
	unsettledThread(t, w, "child")
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: "a-1", Content: "handing off"})
	r := w.ownedRun(t)
	input, _ := json.Marshal(map[string]string{keyNote: "a note"})
	if err := r.executeMetaTool("tu-fc", freshContextToolName, input); err != nil {
		t.Fatal(err)
	}
	items := w.doc.GetItems()
	last := items[len(items)-1]
	if !last.IsError || !strings.Contains(string(last.Result), "still running") {
		t.Fatalf("last item = %+v, want a refusal: a thread is still running", last)
	}
}

// TestHandoffRefusedWhenAThreadStartsRunningBeforeTheFold: the fold is built
// from one read and committed in another hold. A message sent into an idle
// child in the range between the two starts it running without moving the
// fingerprint, which holds only the child's call and result; the commit must
// still see it and refuse, and the call's acceptance must become that refusal.
func TestHandoffRefusedWhenAThreadStartsRunningBeforeTheFold(t *testing.T) {
	w := newHandoffWorker(t)
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeUser, ItemID: "u-1", Content: "go"})
	w.doc.ycrdtMu.Lock()
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		thread := conversationItemToYMap(ConversationItem{Type: ItemTypeThread, ItemID: "child", Goal: "Explore"})
		thread.Set("items", ycrdt.NewYArray())
		w.doc.ensureItems().Push(ycrdt.ArrayAny{thread})
	}, w.doc.authorID)
	w.doc.ycrdtMu.Unlock()
	childArr := w.doc.GetThreadItemsArray("child")
	w.doc.InsertMessageIntoArray(childArr, 0, invocationItemForTest("child-invoc", "tu-child", "the child's answer"))
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: "a-1", Content: "handing off"})
	w.doc.AppendMessage(ConversationItem{Type: ItemTypeThinking, ItemID: "log-1", Content: freshContextAccepted})
	w.doc.AppendMessage(acceptedFreshContext("h-1", "the note"))
	r := w.ownedRun(t)

	prepared, refusal := r.prepareHandoffFold("h-1", "the note", nil)
	if refusal != "" {
		t.Fatalf("prepare refused while the child was at rest: %s", refusal)
	}
	startChild := func() {
		w.doc.InsertMessageIntoArray(childArr, 1, ConversationItem{Type: ItemTypeUser, ItemID: "child-send", Content: "one more thing"})
	}
	startChild()
	if threadRunSettled(threadByID(t, w, "child")) {
		t.Fatal("the child still reads as at rest after a message was sent into it")
	}
	if got := r.commitHandoffFold(prepared); got != freshContextRunningRefusal {
		t.Fatalf("commit = %q, want the running-thread refusal", got)
	}
	if folds := handoffFolds(w.doc.GetItems()); len(folds) != 0 {
		t.Fatalf("folded a running thread's tile: %s", itemIDs(w.doc.GetItems()))
	}

	// Through handOff, the acceptance the model would read becomes the refusal.
	r.handOff("the note", "log-1", "h-1")
	result := resultByID(t, w.doc.GetItems(), "h-1")
	if !result.IsError || !strings.Contains(string(result.Result), "still running") {
		t.Fatalf("result after a refused fold = %+v, want a refusal saying a thread is still running", result)
	}
	if log := resultByID(t, w.doc.GetItems(), "log-1"); log.Content != freshContextRunningRefusal {
		t.Fatalf("log line = %q, want the refusal", log.Content)
	}
}

// TestSubthreadHandoffFoldsBesideALiveSibling: a sub-thread's fold rewrites only
// its own transcript, which no sibling reads, so a sibling running beside it
// does not hold it back.
func TestSubthreadHandoffFoldsBesideALiveSibling(t *testing.T) {
	w := newHandoffWorker(t)
	threadID, arr := handoffSubthread(t, w, []ConversationItem{
		openInvocation("invoc-1", "tu-1"),
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "work"},
		{Type: ItemTypeUser, ItemID: "u-steer", Content: "a steering message"},
		{Type: ItemTypeAssistant, ItemID: "a-2", Content: "handing off"},
	})
	r := w.ownedRun(t)
	shareConversationForTest(t, w)

	if err := r.executeMetaTool("tu-fc", freshContextToolName, freshContextInput("the note")); err != nil {
		t.Fatal(err)
	}
	items := w.doc.GetItemsFromArray(arr)
	if len(items) != 2 || items[0].ItemID != "invoc-1" || !items[1].HandedOff {
		t.Fatalf("after the handoff: %s, want the run starter then the fold", itemIDs(items))
	}
	// The run still settles and reports.
	r.appendTargetMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: "a-final", Content: "the answer"})
	w.settleThreadRun(threadID, false)
	w.doc.ycrdtMu.Lock()
	status, result := latestRunOutcomeLocked(findThreadYMap(w.doc.getItems(), threadID))
	w.doc.ycrdtMu.Unlock()
	if status != runStatusRest || result != "the answer" {
		t.Fatalf("run record = (%q, %q), want it settled with the answer", status, result)
	}
}

// TestUndoneHandoffStaysUndone: undo brings the folded history back, the
// accepted call among it, and the next turn leaves it alone — nothing reads an
// accepted call as owed a fold.
func TestUndoneHandoffStaysUndone(t *testing.T) {
	w := idleWorkerOn(t, "conv-fresh-context-undo", newFakeClock())
	w.setMockResponses([]MockResponse{
		freshContextCall("tu-fc", "THE NOTE"),
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "done"}}, StopReason: "end_turn"},
		{Blocks: []LLMResponseBlock{{Type: "text", Content: "and again"}}, StopReason: "end_turn"},
	})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	feedEngineOffering(w, stop, freshContextToolName)

	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "ORIGINAL REQUEST"})
	w.quiesce(t)
	if folds := handoffFolds(w.doc.GetItems()); len(folds) != 1 {
		t.Fatalf("the handoff did not fold: %s", itemIDs(w.doc.GetItems()))
	}
	for i := 0; len(handoffFolds(w.doc.GetItems())) > 0; i++ {
		if i == 10 || !w.tracker.Undo() {
			t.Fatalf("undo never took the fold back: %s", itemIDs(w.doc.GetItems()))
		}
	}

	sendMsg(t, w, SendMessageMessage{Type: "send-message", Text: "NEXT"})
	w.quiesce(t)
	if folds := handoffFolds(w.doc.GetItems()); len(folds) != 0 {
		t.Fatalf("an undone handoff folded again: %s", itemIDs(w.doc.GetItems()))
	}
	requests := w.mock().sentRequests()
	wire, _ := json.Marshal(requestMessages(t, requests[len(requests)-1]))
	if !strings.Contains(string(wire), "ORIGINAL REQUEST") {
		t.Fatalf("the request after the undo lacks the restored history: %s", wire)
	}
}

// TestResummarizeRefusesAHandoffFold: a handoff fold's result is the note the
// model reads from then on. Re-summarising would put a summarizer's words in
// its place, so the worker refuses, whichever client asked.
func TestResummarizeRefusesAHandoffFold(t *testing.T) {
	w := newHandoffWorker(t)
	w.doc.InsertMessage(0,
		ConversationItem{Type: ItemTypeUser, ItemID: "u-1", Content: "go"},
		ConversationItem{Type: ItemTypeAssistant, ItemID: "a-1", Content: "work"},
	)
	if err := w.ownedRun(t).executeMetaTool("tu-fc", freshContextToolName, freshContextInput("the note")); err != nil {
		t.Fatal(err)
	}
	folds := handoffFolds(w.doc.GetItems())
	if len(folds) != 1 {
		t.Fatalf("the handoff did not fold: %s", itemIDs(w.doc.GetItems()))
	}
	payload, _ := json.Marshal(ResummarizeCompactionThreadMessage{
		Type: "resummarize-compaction-thread", ThreadItemID: folds[0].ItemID,
	})
	w.currentRun().handleResummarizeCompactionThread(payload)
	fold := handoffFolds(w.doc.GetItems())[0]
	if threadResultString(fold) != "the note" || fold.NeedsStrategyRun {
		t.Fatalf("fold after re-summarise = result %q, needsStrategyRun %v; want the note kept and no run armed",
			threadResultString(fold), fold.NeedsStrategyRun)
	}
}

// TestSubthreadHandoffKeepsItsRunStarter: in a sub-thread the handoff keeps the
// current run's starter verbatim beside the fold.
func TestSubthreadHandoffKeepsItsRunStarter(t *testing.T) {
	w := newHandoffWorker(t)
	marker := continuationMarker()
	marker.ItemID = "marker"
	_, arr := handoffSubthread(t, w, []ConversationItem{
		invocationItemForTest("invoc-1", "tu-1", "first answer"),
		{Type: ItemTypeAssistant, ItemID: "run1-0", Content: "run one"},
		marker,
		{Type: ItemTypeAssistant, ItemID: "run2-0", Content: "run two"},
	})
	if err := w.ownedRun(t).executeMetaTool("tu-fc", freshContextToolName, freshContextInput("the note")); err != nil {
		t.Fatal(err)
	}
	items := w.doc.GetItemsFromArray(arr)
	if len(items) != 3 || items[0].ItemID != "invoc-1" || !items[1].HandedOff || items[2].ItemID != "marker" {
		t.Fatalf("after the handoff: %s, want the latest invocation, the fold, then the run's starter", itemIDs(items))
	}
}

// handoffToolDefs are fresh_context and drop_context_items as the engine offers
// them: a child that is to hand off needs a round-trip of its own work first,
// and drop_context_items is one the worker answers without an engine.
func handoffToolDefs() []ToolDefinition {
	return []ToolDefinition{
		{Name: freshContextToolName, Category: "meta", InputSchema: json.RawMessage(`{"type":"object"}`)},
		{Name: "drop_context_items", Category: "meta", InputSchema: json.RawMessage(`{"type":"object"}`)},
	}
}

// childHandsOffThenAnswers is a sub-thread's run that works one round-trip,
// hands off, and answers from its note.
func childHandsOffThenAnswers(answer string) []MockResponse {
	return []MockResponse{
		{Blocks: []LLMResponseBlock{{Type: "tool_use", ID: "tu-child-drop", Name: "drop_context_items", Input: json.RawMessage(`{"itemIds":[]}`)}}, StopReason: "tool_use"},
		freshContextCall("tu-child-fc", "CHILD NOTE: answer from here"),
		{Blocks: []LLMResponseBlock{{Type: "text", Content: answer}}, StopReason: "end_turn"},
	}
}

// requireHandedOffAndSettled checks a sub-thread that handed off mid-run: one
// handoff fold carrying its note, and its run settled at rest with answer.
func requireHandedOffAndSettled(t *testing.T, w *ConversationWorker, threadID, answer string) {
	t.Helper()
	items := threadItems(w, threadID)
	folds := handoffFolds(items)
	if len(folds) != 1 || threadResultString(folds[0]) != "CHILD NOTE: answer from here" {
		t.Fatalf("child items %s, want one handoff fold carrying the note", itemIDs(items))
	}
	w.doc.ycrdtMu.Lock()
	status, result := latestRunOutcomeLocked(findThreadYMap(w.doc.getItems(), threadID))
	w.doc.ycrdtMu.Unlock()
	if status != runStatusRest || result != answer {
		t.Fatalf("child run record = (%q, %q), want it settled at rest with %q", status, result, answer)
	}
}

// TestDelegatedChildHandsOffAndReports drives a handoff through the reducer
// walk that dispatches delegated children: the child folds its own run mid-way,
// still settles once, and the parent's call is paired with the answer it gave
// after the fold.
func TestDelegatedChildHandsOffAndReports(t *testing.T) {
	spec := &SubthreadSpec{Goal: "Find page answer", Prompt: "Fetch https://example.com and answer."}
	mocks := []MockResponse{{
		Blocks:     []LLMResponseBlock{{Type: "tool_use", ID: "tu-wf-1", Name: "WebFetch", Input: json.RawMessage(`{"url":"https://example.com","prompt":"what is the answer?"}`)}},
		StopReason: "tool_use",
	}}
	mocks = append(mocks, childHandsOffThenAnswers("The answer is 42.")...)
	mocks = append(mocks, MockResponse{Blocks: []LLMResponseBlock{{Type: "text", Content: "Done."}}, StopReason: "end_turn"})
	webFetch := ToolDefinition{
		Name: "WebFetch", Category: "read", DelegatesToSubthread: true,
		InputSchema: json.RawMessage(`{"type":"object","properties":{"url":{"type":"string"},"prompt":{"type":"string"}},"required":["url"]}`),
	}
	w := newDelegationHarnessTools(t, []*SubthreadSpec{spec}, mocks, append([]ToolDefinition{webFetch}, handoffToolDefs()...)...)

	w.driveStrategyLoop(t, "Find the answer", false)

	thread := onlyThread(t, w)
	requireHandedOffAndSettled(t, w, thread.ItemID, "The answer is 42.")
	var results []string
	for _, m := range w.currentRun().buildMessages(nil) {
		if m["type"] == "tool-result" && m["toolUseId"] == "tu-wf-1" {
			content, _ := m["content"].(string)
			results = append(results, content)
		}
	}
	if len(results) != 1 || !strings.Contains(results[0], "The answer is 42.") {
		t.Fatalf("parent's results for tu-wf-1 = %q, want exactly one carrying the child's answer", results)
	}
}

// TestPickedUpThreadHandsOff drives a handoff through the other dispatch path,
// the needsStrategyRun pickup (checkForNewThreads): the thread folds its own
// run, keeps the message it was started with, and settles with its answer.
func TestPickedUpThreadHandsOff(t *testing.T) {
	w := NewConversationWorker("conv-pickup-handoff", "user:test")
	t.Cleanup(w.doc.Destroy)
	w.currentRun().storeState(StateIdle)
	w.setMockResponses(childHandsOffThenAnswers("Summary after the handoff"))
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	feedEngineOffering(w, stop, freshContextToolName, "drop_context_items")

	threadID := insertThreadWithOpts(w, threadOpts{goal: "Strategy thread", needsStrategyRun: true, userMessage: "START MESSAGE"})
	w.quiesce(t)

	requireHandedOffAndSettled(t, w, threadID, "Summary after the handoff")
	items := threadItems(w, threadID)
	kept := false
	for _, it := range items {
		if it.Type == ItemTypeUser && it.Content == "START MESSAGE" {
			kept = true
		}
	}
	if !kept {
		t.Fatalf("the message that started the run was folded: %s", itemIDs(items))
	}
}
