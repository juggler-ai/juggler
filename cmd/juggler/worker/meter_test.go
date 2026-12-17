//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"slices"
	"testing"
)

// TestMeterLine: what the model reads. An unknown window is left out rather
// than shown as zero, and an estimate is marked as one.
func TestMeterLine(t *testing.T) {
	for _, tc := range []struct {
		name string
		in   meterReading
		want string
	}{
		{"window known", meterReading{Context: 48_210, Window: 200_000}, "meter: context 48,210 / 200,000 tokens"},
		{"window unknown", meterReading{Context: 5_000}, "meter: context 5,000 tokens"},
		{"context estimated", meterReading{Context: 5_000, ContextApproximate: true, Window: 200_000},
			"meter: context ~5,000 / 200,000 tokens"},
	} {
		if got := meterLine(tc.in); got != tc.want {
			t.Errorf("%s:\n got %q\nwant %q", tc.name, got, tc.want)
		}
	}
}

// TestMeterContextReadsTheFootersAnchor: the meter's context figure is the one
// the footer's pill draws (conversation-usage.js, contextReadingFromBlob over
// findRoundTripTxnIds): the prompt size of the thread's newest round-trip that
// measured one, read from its transaction blob, walking back past a call that
// failed before its provider reported usage. The input side of a round-trip —
// the user message stamped with its id — is not an anchor.
func TestMeterContextReadsTheFootersAnchor(t *testing.T) {
	w := NewConversationWorker("conv-meter-anchor", "user:test")
	defer w.doc.Destroy()
	dir := t.TempDir()
	w.txnStore = NewTransactionStore(func(string) (string, bool) { return dir, true })
	r := w.currentRun()

	save := func(txnID string, resp *LLMResponse) {
		t.Helper()
		if err := w.txnStore.SaveBlob(TransactionBlobInput{ConversationID: w.conversationID, TxnID: txnID, Response: resp}); err != nil {
			t.Fatal(err)
		}
	}
	if tokens, _ := r.meterContext(); tokens != 0 {
		t.Fatalf("before any round-trip: context %d, want none", tokens)
	}

	save("txn-a", &LLMResponse{InputTokens: 1000})
	save("txn-b", &LLMResponse{InputTokens: 2000, InputTokensApproximate: true})
	save("txn-c", nil) // failed before its provider reported usage
	for i, it := range []ConversationItem{
		{Type: ItemTypeUser, ItemID: "u-1", Content: "go", TransactionID: "txn-a"},
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "first", TransactionID: "txn-a"},
		{Type: ItemTypeToolAction, ItemID: "ta-1", ToolUseID: "tu-1", ToolName: "bash", State: StateCompleted, TransactionID: "txn-b"},
		{Type: ItemTypeUser, ItemID: "u-2", Content: "and", TransactionID: "txn-c"},
		{Type: ItemTypeAssistant, ItemID: "a-2", Content: "cut off", TransactionID: "txn-c"},
	} {
		w.doc.InsertMessage(i, it)
	}

	if tokens, approx := r.meterContext(); tokens != 2000 || !approx {
		t.Errorf("meterContext() = (%d, %v), want (2000, true)", tokens, approx)
	}
}

// TestMeterContextIgnoresWhatAFoldLeftBehind: a fold that keeps the recent
// turns verbatim leaves their round-trips after it, and each of those measured
// a prompt that still held the history the fold took away. Read as the
// context, they would state the size the fold just undid, until the next call
// measured again. So nothing is stated between the fold and that call, and the
// call's own measurement is read once it lands.
func TestMeterContextIgnoresWhatAFoldLeftBehind(t *testing.T) {
	w := NewConversationWorker("conv-meter-fold", "user:test")
	defer w.doc.Destroy()
	dir := t.TempDir()
	w.txnStore = NewTransactionStore(func(string) (string, bool) { return dir, true })
	r := w.currentRun()

	for txnID, tokens := range map[string]int{"txn-a": 100_000, "txn-b": 120_000, "txn-c": 30_000} {
		if err := w.txnStore.SaveBlob(TransactionBlobInput{ConversationID: w.conversationID, TxnID: txnID, Response: &LLMResponse{InputTokens: tokens}}); err != nil {
			t.Fatal(err)
		}
	}
	for i, it := range []ConversationItem{
		{Type: ItemTypeUser, ItemID: "u-1", Content: "go", TransactionID: "txn-a"},
		{Type: ItemTypeAssistant, ItemID: "a-1", Content: "first", TransactionID: "txn-a"},
		{Type: ItemTypeUser, ItemID: "u-2", Content: "more", TransactionID: "txn-b"},
		{Type: ItemTypeAssistant, ItemID: "a-2", Content: "second", TransactionID: "txn-b"},
	} {
		w.doc.InsertMessage(i, it)
	}
	if tokens, _ := r.meterContext(); tokens != 120_000 {
		t.Fatalf("before the fold: context %d, want 120000", tokens)
	}

	const promptID = "fold-prompt"
	records, err := canonicalCompactionRecords(w.doc.GetItems(), promptID)
	if err != nil {
		t.Fatal(err)
	}
	nested, err := foldPromptItems(ConversationItem{Type: ItemTypeUser, ItemID: promptID, Content: "summarize"})
	if err != nil {
		t.Fatal(err)
	}
	summary := ConversationItem{Type: ItemTypeThread, ItemID: "sum", BoundedCompaction: true, CompactionPromptItemID: promptID, Items: nested}
	if !w.doc.FoldPrefixIntoSummaryIfUnchanged(w.doc.ensureItems(), 0, 2, summary, promptID, compactionSourceFingerprint(records)) {
		t.Fatal("the fold did not commit")
	}
	if tokens, _ := r.meterContext(); tokens != 0 {
		t.Errorf("after the fold, before any call: context %d, want none — txn-b measured the history the fold took", tokens)
	}

	n := len(w.doc.GetItems())
	w.doc.InsertMessage(n, ConversationItem{Type: ItemTypeUser, ItemID: "u-3", Content: "next", TransactionID: "txn-c"})
	w.doc.InsertMessage(n+1, ConversationItem{Type: ItemTypeAssistant, ItemID: "a-3", Content: "third", TransactionID: "txn-c"})
	if tokens, _ := r.meterContext(); tokens != 30_000 {
		t.Errorf("after the next call: context %d, want 30000", tokens)
	}
}

// TestReminderNeverStandsAloneInAFold: a system reminder appended at the turn
// boundary — the meter, the date notice — rides with the unit before it.
// Standing alone it became the newest unit the tail keeps, and the cut fell
// between it and the request it followed: a user message too large to keep
// verbatim was then summarized away under the model's feet, and a tool batch it
// followed was no longer "trailing", so an oversized result in it was folded
// instead of shrunk in place.
func TestReminderNeverStandsAloneInAFold(t *testing.T) {
	reminder := ConversationItem{Type: ItemTypeSystemReminder, ItemID: "r", Content: "meter: context 1,000 tokens", Source: meterSource}
	for _, tc := range []struct {
		name  string
		items []ConversationItem
		want  [][2]int
	}{
		{"after a user message",
			[]ConversationItem{{Type: ItemTypeUser, ItemID: "u", Content: "go"}, reminder},
			[][2]int{{0, 2}}},
		{"after a tool batch",
			[]ConversationItem{
				{Type: ItemTypeUser, ItemID: "u", Content: "go"},
				{Type: ItemTypeToolAction, ItemID: "t1", ToolUseID: "a", ToolName: "bash", TransactionID: "x"},
				{Type: ItemTypeToolAction, ItemID: "t2", ToolUseID: "b", ToolName: "bash", TransactionID: "x"},
				reminder, reminder,
			},
			[][2]int{{0, 1}, {1, 5}}},
		{"leading", []ConversationItem{reminder, {Type: ItemTypeUser, ItemID: "u", Content: "go"}},
			[][2]int{{0, 1}, {1, 2}}},
	} {
		var got [][2]int
		for _, u := range recoveryAtomicUnits(tc.items) {
			got = append(got, [2]int{u.start, u.end})
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: units %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestMeterNeverStandsAloneAsAnUndoStep: the meter line has no row, so an undo
// step holding nothing else would be an Undo press that visibly does nothing.
// It belongs with the step below it: when the capture window is already shut —
// a thread's creation shuts it — it joins that step instead of opening one.
func TestMeterNeverStandsAloneAsAnUndoStep(t *testing.T) {
	for _, inThread := range []bool{false, true} {
		w := NewConversationWorker("conv-meter-undo", "user:test")
		dir := t.TempDir()
		w.txnStore = NewTransactionStore(func(string) (string, bool) { return dir, true })
		if err := w.txnStore.SaveBlob(TransactionBlobInput{ConversationID: w.conversationID, TxnID: "txn-a", Response: &LLMResponse{InputTokens: 1000}}); err != nil {
			t.Fatal(err)
		}
		w.tracker.EnsureInitialized()
		r := w.currentRun()
		r.t.offeredTools = map[string]bool{freshContextToolName: true}
		step := []ConversationItem{
			{Type: ItemTypeUser, ItemID: "ask", Content: "do it"},
			{Type: ItemTypeAssistant, ItemID: "answer", Content: "on it", TransactionID: "txn-a"},
		}
		if inThread {
			r.t.thread.itemID = insertThreadReturningID(t, w, "child")
			w.tracker.AppendMessageToThread(r.t.thread.itemID, step...)
		} else {
			w.tracker.AppendMessage(step...)
		}
		w.tracker.StopCapturing()
		height := w.tracker.UndoStackLen()

		r.announceMeter()

		if got := w.tracker.UndoStackLen() - height; got != 0 {
			t.Errorf("inThread=%v: the meter line opened %d undo step(s) of its own, want it to join the step below", inThread, got)
		}
		if items := r.getTargetItems(); len(items) != 3 || items[2].Source != meterSource {
			t.Fatalf("inThread=%v: want the step and its meter line, got %+v", inThread, items)
		}
		w.tracker.Undo()
		if items := r.getTargetItems(); len(items) != 0 {
			t.Errorf("inThread=%v: one undo left %+v, want the step and its meter line gone together", inThread, items)
		}
		w.doc.Destroy()
	}
}

// TestEndsOnToolResultsTakesAFoldForAUserMessage: a fold — a handoff's or a
// summary's — reaches the wire as a user message, so a provider whose cheap
// continuation takes only tool results (ContinuesOnToolResultsOnly) is told the
// meter after one; any other thread's tile is a tool's result.
func TestEndsOnToolResultsTakesAFoldForAUserMessage(t *testing.T) {
	user := ConversationItem{Type: ItemTypeUser, ItemID: "u", Content: "go"}
	for _, tc := range []struct {
		name string
		last ConversationItem
		want bool
	}{
		{"handoff fold", ConversationItem{Type: ItemTypeThread, ItemID: "f", BoundedCompaction: true, HandedOff: true}, false},
		{"thread tile", ConversationItem{Type: ItemTypeThread, ItemID: "t"}, true},
		{"meta-tool result", ConversationItem{Type: ItemTypeMetaToolResult, ItemID: "m"}, true},
		{"user message", user, false},
	} {
		if got := endsOnToolResults([]ConversationItem{user, tc.last}); got != tc.want {
			t.Errorf("%s: endsOnToolResults = %v, want %v", tc.name, got, tc.want)
		}
	}
}
