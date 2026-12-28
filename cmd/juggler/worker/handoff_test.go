//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	ycrdt "github.com/skyterra/y-crdt"
)

// handoffResultItem is the meta-tool-result a handoff call leaves: the note is
// the call's input, the result a short acknowledgement.
func handoffResultItem(id, note string) ConversationItem {
	input, _ := json.Marshal(map[string]string{"note": note})
	return ConversationItem{
		Type: ItemTypeMetaToolResult, ItemID: id, ToolUseID: "tu-" + id, ToolName: freshContextToolName,
		ToolInput: input, Result: json.RawMessage(`"Your context will be replaced by your note."`),
	}
}

// newHandoffWorker is a worker mid-run with a model configured, as every fold
// test needs.
func newHandoffWorker(t *testing.T) *ConversationWorker {
	t.Helper()
	w := NewConversationWorker("test-conv", "user:test")
	t.Cleanup(w.doc.Destroy)
	w.currentRun().storeState(StateProcessing)
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
	return w
}

// handoffSubthread adds a delegated session holding nested to the root and
// makes it the turn's thread.
func handoffSubthread(t *testing.T, w *ConversationWorker, nested []ConversationItem) (string, *ycrdt.YArray) {
	t.Helper()
	threadID := generateItemID()
	w.doc.ycrdtMu.Lock()
	w.doc.doc.Transact(func(_ *ycrdt.Transaction) {
		thread := conversationItemToYMap(ConversationItem{
			Type: ItemTypeThread, ItemID: threadID, Goal: "Research", SessionName: "explore-1",
		})
		thread.Set("items", ycrdt.NewYArray())
		w.doc.ensureItems().Push(ycrdt.ArrayAny{thread})
	}, w.doc.authorID)
	w.doc.ycrdtMu.Unlock()
	arr := w.doc.GetThreadItemsArray(threadID)
	w.doc.InsertMessageIntoArray(arr, 0, nested...)
	w.turn.thread.itemID = threadID
	return threadID, arr
}

// openInvocation is an invocation message whose run has not settled yet.
func openInvocation(id, toolUseID string) ConversationItem {
	it := invocationItemForTest(id, toolUseID, "")
	it.RunStatus = ""
	return it
}

// threadByID returns the root item with itemID.
func threadByID(t *testing.T, w *ConversationWorker, itemID string) ConversationItem {
	t.Helper()
	for _, it := range w.doc.GetItems() {
		if it.ItemID == itemID {
			return it
		}
	}
	t.Fatalf("no root item %q", itemID)
	return ConversationItem{}
}

// foldNested decodes a fold's nested items.
func foldNested(t *testing.T, fold ConversationItem) []ConversationItem {
	t.Helper()
	var nested []ConversationItem
	if err := json.Unmarshal(fold.Items, &nested); err != nil {
		t.Fatalf("fold nested items do not decode: %v", err)
	}
	return nested
}

// TestHandoffFoldRoot pins the root shape of a handoff fold: everything up to
// and including the handoff result folds into one thread whose result is the
// note, the run's own request with it (the root keeps no message verbatim);
// standing items stay, those inside the range closing up after the fold; what
// was appended after the result stays below them untouched; the wire reads the
// note as the model's own, not as an inert record; and one undo restores the
// whole array.
func TestHandoffFoldRoot(t *testing.T) {
	w := newHandoffWorker(t)
	w.tracker.EnsureInitialized()
	before := []ConversationItem{
		{Type: "rule", ItemID: "rule-0", Content: "always answer tersely"},
		{Type: ItemTypeUser, ItemID: "u-old", Content: "an earlier request"},
		{Type: ItemTypeAssistant, ItemID: "a-old", Content: "an earlier answer"},
		{Type: "file-content", ItemID: "pin-0", Content: "a file pinned mid-conversation"},
		{Type: ItemTypeUser, ItemID: "u-open", Content: "the request this run answers"},
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "working on it"},
		{Type: ItemTypeSystemReminder, ItemID: "meter-1", Content: "meter: call 2"},
		{Type: ItemTypeAssistant, ItemID: "a-2", Content: "handing off now"},
		handoffResultItem("h-1", "the note"),
		{Type: ItemTypeSystemReminder, ItemID: "notice-after", Content: "a notice the boundary appended"},
		{Type: ItemTypeUser, ItemID: "u-after", Content: "a message promoted after the call"},
	}
	for _, it := range before {
		w.tracker.InsertMessage(w.doc.GetItemsLength(), it)
		w.tracker.StopCapturing()
	}

	if got := w.ownedRun(t).foldForHandoff("h-1", "the note", nil); got != "" {
		t.Fatalf("foldForHandoff refused: %s", got)
	}

	got := w.doc.GetItems()
	want := []string{"rule-0", "", "pin-0", "notice-after", "u-after"}
	if len(got) != len(want) {
		t.Fatalf("after the handoff: %s, want the leading standing item, the fold, the standing item from inside the range, then what came after", itemIDs(got))
	}
	for i, id := range want {
		if id != "" && got[i].ItemID != id {
			t.Fatalf("items[%d] = %q, want %q: %s", i, got[i].ItemID, id, itemIDs(got))
		}
	}
	fold := got[1]
	if fold.Type != ItemTypeThread || !fold.BoundedCompaction || !fold.HandedOff || fold.FoldedBy != freshContextToolName {
		t.Fatalf("items[1] = %s (bounded=%v handedOff=%v foldedBy=%q), want the handoff fold", fold.Type, fold.BoundedCompaction, fold.HandedOff, fold.FoldedBy)
	}
	if threadResultString(fold) != "the note" {
		t.Errorf("fold result = %q, want the note verbatim", threadResultString(fold))
	}
	if fold.Goal == "Compacted conversation history" || fold.Goal == "" {
		t.Errorf("fold goal = %q, want a handoff's own goal", fold.Goal)
	}
	if !threadRunSettled(fold) {
		t.Error("a handoff fold must read as settled, or the thread parks on it and summarizes it")
	}

	// The folded thread carries the history, in order, ending in its prompt item.
	nested := foldNested(t, fold)
	wantNested := []string{"u-old", "a-old", "u-open", "a-1", "meter-1", "a-2", "h-1"}
	if len(nested) != len(wantNested)+1 {
		t.Fatalf("fold nested = %s, want the folded history plus the prompt item", itemIDs(nested))
	}
	for i, id := range wantNested {
		if nested[i].ItemID != id {
			t.Fatalf("nested[%d] = %q, want %q: %s", i, nested[i].ItemID, id, itemIDs(nested))
		}
	}
	if last := nested[len(nested)-1]; last.ItemID != fold.CompactionPromptItemID {
		t.Fatalf("nested ends in %q, want the prompt item %q", last.ItemID, fold.CompactionPromptItemID)
	}

	// The wire: the note as a user message under the handoff header.
	wire := buildThreadResultMap(fold)
	content, _ := wire["content"].(string)
	if wire["type"] != "user" || !strings.HasPrefix(content, handoffNoteWireHeader) || !strings.HasSuffix(content, "the note") {
		t.Fatalf("wire = %v, want the note as a user message under the handoff header", wire)
	}
	if strings.Contains(content, compactionSummaryWireHeader) {
		t.Fatal("the note is framed as an inert record: the model would be told not to follow its own instructions")
	}

	// One undo restores everything.
	if !w.tracker.Undo() {
		t.Fatal("the handoff fold left nothing to undo")
	}
	restored := w.doc.GetItems()
	if len(restored) != len(before) {
		t.Fatalf("after undo: %s, want the pre-handoff array", itemIDs(restored))
	}
	for i, it := range before {
		if restored[i].ItemID != it.ItemID {
			t.Fatalf("after undo, items[%d] = %q, want %q: %s", i, restored[i].ItemID, it.ItemID, itemIDs(restored))
		}
	}
}

// TestHandoffFoldSecondRunSubthread is the case the manual fold gets wrong: a
// session on its second run, [invoc-1, run 1, invoc-2, run 2]. The handoff
// folds both runs — the current one is what the model asked to be rid of — and
// steps around the latest invocation message, which closes up after the fold.
// It must still be what lastInvocationIndex finds, the run must still read as
// live, and when the run ends it must settle there with the right outcome and
// reach the caller as the second call's result.
func TestHandoffFoldSecondRunSubthread(t *testing.T) {
	w := newHandoffWorker(t)
	nested := []ConversationItem{invocationItemForTest("invoc-1", "tu-1", "first answer")}
	for i := 0; i < 2; i++ {
		nested = append(nested, ConversationItem{Type: ItemTypeAssistant, ItemID: fmt.Sprintf("run1-%d", i), Content: "run one work"})
	}
	nested = append(nested, openInvocation("invoc-2", "tu-2"))
	for i := 0; i < 2; i++ {
		nested = append(nested, ConversationItem{Type: ItemTypeAssistant, ItemID: fmt.Sprintf("run2-%d", i), Content: "run two work"})
	}
	nested = append(nested, handoffResultItem("h-1", "the note"))
	threadID, arr := handoffSubthread(t, w, nested)

	if starter := w.currentRunStarterID(threadID); starter != "invoc-2" {
		t.Fatalf("run starter before the handoff = %q, want invoc-2", starter)
	}
	if got := w.ownedRun(t).foldForHandoff("h-1", "the note", []string{"invoc-2"}); got != "" {
		t.Fatalf("foldForHandoff refused: %s", got)
	}

	items := w.doc.GetItemsFromArray(arr)
	if len(items) != 2 || !items[0].HandedOff || items[1].ItemID != "invoc-2" {
		t.Fatalf("after the handoff: %s, want the fold, then the open run's invocation", itemIDs(items))
	}
	for _, it := range items {
		if strings.HasPrefix(it.ItemID, "run2-") {
			t.Fatalf("the current run's work still stands: %s", itemIDs(items))
		}
	}
	if idx := lastInvocationIndex(items); idx != 1 {
		t.Fatalf("lastInvocationIndex = %d, want 1 (invoc-2)", idx)
	}
	if starter := w.currentRunStarterID(threadID); starter != "invoc-2" {
		t.Fatalf("run starter after the handoff = %q, want invoc-2", starter)
	}
	fold := items[0]
	if len(fold.FoldedRuns) != 1 || fold.FoldedRuns[0].ToolUseID != "tu-1" || fold.FoldedRuns[0].Result != "first answer" {
		t.Fatalf("the fold dropped the record of the call it swallowed: %+v", fold.FoldedRuns)
	}
	if threadRunSettled(threadByID(t, w, threadID)) {
		t.Fatal("the session reads as settled mid-run: its open run was lost in the fold")
	}

	// The run carries on after the handoff and ends.
	w.currentRun().appendTargetMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: generateItemID(), Content: "the final answer"})
	w.settleThreadRun(threadID, false)

	w.doc.ycrdtMu.Lock()
	status, result := latestRunOutcomeLocked(findThreadYMap(w.doc.getItems(), threadID))
	w.doc.ycrdtMu.Unlock()
	if status != runStatusRest || result != "the final answer" {
		t.Fatalf("run record = (%q, %q), want (%q, %q)", status, result, runStatusRest, "the final answer")
	}
	child := threadByID(t, w, threadID)
	if !threadRunSettled(child) {
		t.Error("the session still reads as running after its run settled")
	}
	runs := threadRunRecords(child)
	if len(runs) != 2 || runs[0].call.ToolUseID != "tu-1" || runs[1].call.ToolUseID != "tu-2" {
		t.Fatalf("run records = %+v, want tu-1 then tu-2", runs)
	}
	wire, _ := json.Marshal(appendThreadMessages(nil, child, nil))
	if !strings.Contains(string(wire), "first answer") || !strings.Contains(string(wire), "the final answer") {
		t.Errorf("the caller's wire lost a call's result: %s", wire)
	}
}

// TestHandoffRunRecordsKeepCallOrder: a handoff keeps the latest invocation and
// folds the earlier calls' records into the fold. The records — which number
// each call and order the caller's tool_use/tool_result pairs — are read in
// transcript order, so the fold must stand ahead of the invocation it kept, or
// the calls would swap: through a later run and a second handoff that nests the
// first.
func TestHandoffRunRecordsKeepCallOrder(t *testing.T) {
	w := newHandoffWorker(t)
	nested := []ConversationItem{
		invocationItemForTest("invoc-1", "tu-1", "first answer"),
		{Type: ItemTypeAssistant, ItemID: "run1-0", Content: "run one work"},
		openInvocation("invoc-2", "tu-2"),
		{Type: ItemTypeAssistant, ItemID: "run2-0", Content: "run two work"},
		handoffResultItem("h-1", "first note"),
	}
	threadID, arr := handoffSubthread(t, w, nested)
	callOrder := func(want ...string) {
		t.Helper()
		runs := threadRunRecords(threadByID(t, w, threadID))
		got := make([]string, len(runs))
		for i, run := range runs {
			got[i] = run.call.ToolUseID
		}
		if strings.Join(got, ",") != strings.Join(want, ",") {
			t.Fatalf("run records = %v, want %v in call order: %s", got, want, itemIDs(w.doc.GetItemsFromArray(arr)))
		}
	}

	if got := w.ownedRun(t).foldForHandoff("h-1", "first note", []string{"invoc-2"}); got != "" {
		t.Fatalf("first handoff refused: %s", got)
	}
	callOrder("tu-1", "tu-2")
	w.currentRun().appendTargetMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: "run2-1", Content: "second answer"})
	w.settleThreadRun(threadID, false)

	// A third call, which hands off in turn: the second fold swallows the first
	// fold and invoc-2, which stood after it.
	w.currentRun().appendTargetMessage(openInvocation("invoc-3", "tu-3"))
	w.currentRun().appendTargetMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: "run3-0", Content: "run three work"})
	w.currentRun().appendTargetMessage(handoffResultItem("h-2", "second note"))
	callOrder("tu-1", "tu-2", "tu-3")
	if got := w.ownedRun(t).foldForHandoff("h-2", "second note", []string{"invoc-3"}); got != "" {
		t.Fatalf("second handoff refused: %s", got)
	}
	items := w.doc.GetItemsFromArray(arr)
	live := liveFolds(items)
	if len(items) != 3 || items[0].Superseded == "" || len(live) != 1 || items[1].ItemID != live[0].ItemID || !live[0].HandedOff || items[2].ItemID != "invoc-3" {
		t.Fatalf("after the second handoff: %s, want the superseded first fold, the live fold, then invoc-3", itemIDs(items))
	}
	requireSupersededBy(t, items, items[0].ItemID, live[0], "run one work")
	carried := live[0].FoldedRuns
	if len(carried) != 2 || carried[0].ToolUseID != "tu-1" || carried[1].ToolUseID != "tu-2" {
		t.Fatalf("second fold carries %+v, want tu-1 then tu-2", carried)
	}
	callOrder("tu-1", "tu-2", "tu-3")
}

// TestHandoffFoldErroredOnlySessionNotBusy: a session whose runs have only
// errored must still read as at rest once its current run errors after a
// handoff. Fold the run's starter away and the newest user item left would be
// an earlier errored invocation — or none — and liveness would be read off the
// wrong run.
func TestHandoffFoldErroredOnlySessionNotBusy(t *testing.T) {
	w := newHandoffWorker(t)
	first := invocationItemForTest("invoc-1", "tu-1", "")
	first.RunStatus, first.RunResult = runStatusError, "it broke"
	nested := []ConversationItem{
		first,
		{Type: ItemTypeError, ItemID: "err-1", Content: "it broke"},
		openInvocation("invoc-2", "tu-2"),
		{Type: ItemTypeAssistant, ItemID: "run2-0", Content: "trying again"},
		handoffResultItem("h-1", "the note"),
	}
	threadID, _ := handoffSubthread(t, w, nested)

	if got := w.ownedRun(t).foldForHandoff("h-1", "the note", []string{"invoc-2"}); got != "" {
		t.Fatalf("foldForHandoff refused: %s", got)
	}
	w.currentRun().appendTargetMessage(ConversationItem{Type: ItemTypeError, ItemID: "err-2", Content: "it broke again"})
	w.settleThreadRun(threadID, false)

	w.doc.ycrdtMu.Lock()
	status, _ := latestRunOutcomeLocked(findThreadYMap(w.doc.getItems(), threadID))
	w.doc.ycrdtMu.Unlock()
	if status != runStatusError {
		t.Fatalf("run status = %q, want %q", status, runStatusError)
	}
	if !threadRunSettled(threadByID(t, w, threadID)) {
		t.Fatal("a session whose runs have only errored reads as busy after a handoff")
	}
}

// TestHandoffFoldKeepsAContinueStarter: a run begun by Continue opens on a
// marker, not an invocation, so the run's starter and the latest invocation
// are different items. Both stay — the invocation where it stood, ahead of the
// range, and the marker after the fold — and the run settles on the marker.
func TestHandoffFoldKeepsAContinueStarter(t *testing.T) {
	w := newHandoffWorker(t)
	marker := continuationMarker()
	marker.ItemID = "marker"
	nested := []ConversationItem{
		invocationItemForTest("invoc-1", "tu-1", "first answer"),
		{Type: ItemTypeAssistant, ItemID: "run1-0", Content: "run one work"},
		marker,
		{Type: ItemTypeAssistant, ItemID: "run2-0", Content: "run two work"},
		handoffResultItem("h-1", "the note"),
	}
	threadID, arr := handoffSubthread(t, w, nested)
	starter := w.currentRunStarterID(threadID)
	if starter != "marker" {
		t.Fatalf("run starter = %q, want the Continue marker", starter)
	}

	if got := w.ownedRun(t).foldForHandoff("h-1", "the note", []string{starter}); got != "" {
		t.Fatalf("foldForHandoff refused: %s", got)
	}
	items := w.doc.GetItemsFromArray(arr)
	if len(items) != 3 || items[0].ItemID != "invoc-1" || !items[1].HandedOff || items[2].ItemID != "marker" {
		t.Fatalf("after the handoff: %s, want the latest invocation, the fold, then the run's starter", itemIDs(items))
	}

	w.currentRun().appendTargetMessage(ConversationItem{Type: ItemTypeAssistant, ItemID: generateItemID(), Content: "continued answer"})
	w.settleThreadRun(threadID, false)
	items = w.doc.GetItemsFromArray(arr)
	if items[2].RunStatus != runStatusRest || items[2].RunResult != "continued answer" {
		t.Fatalf("marker record = (%q, %q), want the run settled on it", items[2].RunStatus, items[2].RunResult)
	}
	if items[0].RunResult != "first answer" {
		t.Errorf("the earlier invocation's record was rewritten: %q", items[0].RunResult)
	}
}

// TestHandoffFoldIsSwallowedWithItsFlag: a later fold nests a stub for a
// handoff fold it supersedes, which must still say it was a handoff.
func TestHandoffFoldIsSwallowedWithItsFlag(t *testing.T) {
	w := NewConversationWorker("conv-handoff-stub", "user:test")
	t.Cleanup(w.doc.Destroy)
	w.doc.InsertMessage(0, ConversationItem{
		Type: ItemTypeThread, ItemID: "h-fold", Goal: handoffFoldGoal,
		BoundedCompaction: true, HandedOff: true, FoldedBy: freshContextToolName, Result: json.RawMessage(`"the note"`),
	})
	w.doc.ycrdtMu.Lock()
	m, _ := w.doc.ensureItems().Get(0).(*ycrdt.YMap)
	c := foldStubLocked(m)
	w.doc.ycrdtMu.Unlock()
	if !c.HandedOff || c.FoldedBy != freshContextToolName || c.FoldRef != "h-fold" {
		t.Fatalf("the stub dropped the handoff flags (handedOff=%v foldedBy=%q foldRef=%q): the nested tile would read as a summary", c.HandedOff, c.FoldedBy, c.FoldRef)
	}
}

// TestHandoffPlanStepsAroundPins: the items no fold may take stay where a
// handoff would otherwise fold them — a sticky item and a fold still owed its
// summary — while everything else in the range folds.
func TestHandoffPlanStepsAroundPins(t *testing.T) {
	items := []ConversationItem{
		{Type: ItemTypeUser, ItemID: "u-1", Content: "go"},
		{Type: ItemTypeUser, ItemID: "sticky", Content: "keep me", PreventUserDeletion: true},
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "work"},
		{Type: ItemTypeThread, ItemID: "pending-fold", BoundedCompaction: true},
		{Type: ItemTypeAssistant, ItemID: "a-2", Content: "more work"},
		handoffResultItem("h-1", "the note"),
	}
	plan := planHandoffFold(items, len(items)-1, nil)
	if plan.start != 0 || !slices.Equal(plan.kept, []int{1, 3}) || !slices.Equal(plan.foldedAt, []int{0, 2, 4, 5}) {
		t.Fatalf("plan start=%d kept=%v folded=%v, want start 0, kept [1 3], folded [0 2 4 5]", plan.start, plan.kept, plan.foldedAt)
	}
}

// TestSecondHandoffNestsTheFirst: a second handoff supersedes the first fold,
// whose stub must still read as the model's note inside it, and undoing the
// second brings the first back live and whole.
func TestSecondHandoffNestsTheFirst(t *testing.T) {
	w := newHandoffWorker(t)
	w.tracker.EnsureInitialized()
	for _, it := range []ConversationItem{
		{Type: ItemTypeUser, ItemID: "u-1", Content: "go"},
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "work"},
		handoffResultItem("h-1", "first note"),
	} {
		w.tracker.InsertMessage(w.doc.GetItemsLength(), it)
		w.tracker.StopCapturing()
	}
	r := w.ownedRun(t)
	if got := r.foldForHandoff("h-1", "first note", nil); got != "" {
		t.Fatalf("first handoff refused: %s", got)
	}
	first := handoffFolds(w.doc.GetItems())[0]
	for _, it := range []ConversationItem{
		{Type: ItemTypeAssistant, ItemID: "a-2", Content: "work after the first note"},
		handoffResultItem("h-2", "second note"),
	} {
		w.tracker.InsertMessage(w.doc.GetItemsLength(), it)
		w.tracker.StopCapturing()
	}
	if got := r.foldForHandoff("h-2", "second note", nil); got != "" {
		t.Fatalf("second handoff refused: %s", got)
	}

	items := w.doc.GetItems()
	live := liveFolds(items)
	if len(live) != 1 || threadResultString(live[0]) != "second note" {
		t.Fatalf("after the second handoff: %s, want one live fold carrying the second note", itemIDs(items))
	}
	inner := requireSupersededBy(t, items, first.ItemID, live[0], "")
	if !inner.HandedOff || inner.FoldedBy != freshContextToolName {
		t.Fatalf("the first fold's stub is %+v, want it still a handoff carrying the first note", inner)
	}

	if !w.tracker.Undo() {
		t.Fatal("the second handoff left nothing to undo")
	}
	restored := handoffFolds(w.doc.GetItems())
	if len(restored) != 1 || restored[0].ItemID != first.ItemID || threadResultString(restored[0]) != "first note" || restored[0].Superseded != "" {
		t.Fatalf("after undo: %s, want the first fold back with its note", itemIDs(w.doc.GetItems()))
	}
	if len(foldNested(t, restored[0])) != 4 {
		t.Fatalf("the restored first fold holds %s, want its three items and its prompt", itemIDs(foldNested(t, restored[0])))
	}
}

// handoffFolds lists the handoff folds standing in items.
func handoffFolds(items []ConversationItem) []ConversationItem {
	var folds []ConversationItem
	for _, it := range items {
		if it.Type == ItemTypeThread && it.HandedOff {
			folds = append(folds, it)
		}
	}
	return folds
}
