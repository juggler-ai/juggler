//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	ycrdt "github.com/skyterra/y-crdt"
)

// handleInit: what a worker reconstructs, resets, and deliberately leaves alone
// when it attaches to an already-persisted conversation.

// TestInitResetsStaleProcessingState verifies that handleInit clears stale
// processingState metadata from the Yjs doc (e.g., after loading from disk).
func TestInitResetsStaleProcessingState(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")

	// Manually set stale processingState (simulates state loaded from disk)
	w.doc.SetMetadata("processingState", map[string]any{
		"status":       "streaming",
		"message":      "",
		"threadItemId": "",
	})

	// Verify it's set
	ps := w.doc.GetMetadata("processingState")
	psMap, _ := ps.(map[string]any)
	if psMap == nil || psMap["status"] != "streaming" {
		t.Fatal("processingState not set to streaming")
	}

	// Call handleInit directly (worker not started, same-package access)
	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID: "test-conv",
		},
		Config: WorkerConfig{
			ProjectPath: t.TempDir(),
		},
	})
	w.currentRun().handleInit(initPayload)

	// Verify processingState is now idle
	ps = w.doc.GetMetadata("processingState")
	psMap, _ = ps.(map[string]any)
	if psMap == nil {
		t.Fatal("processingState is nil after init")
	}
	if psMap["status"] != "idle" {
		t.Errorf("Expected processingState status 'idle', got %q", psMap["status"])
	}

	w.doc.Destroy()
}

// TestInitCancelsStaleToolActions verifies that handleInit cancels tool-action
// items that were left running when the app was killed.
func TestInitCancelsStaleToolActions(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")

	// Insert a stale tool-action: approved, running, no result (simulates crash mid-execution)
	w.doc.InsertMessage(0, ConversationItem{
		Type:      ItemTypeToolAction,
		ItemID:    "ta-stale",
		ToolUseID: "tu-stale",
		ToolName:  "bash",
		State:     StateRunning,
	})

	// Verify no result before init
	items := w.doc.GetItems()
	if len(items[0].Result) != 0 {
		t.Fatal("Expected no result before handleInit")
	}

	// The repair / stale-tool cleanup pass in handleInit only runs on the
	// load-from-disk path, so we need a real on-disk doc.yjs reachable
	// through the worker's path provider. Wire a tmpdir-backed provider
	// and seed the file with the worker's current Yjs state so the
	// inserted stale tool-action is re-applied on load.
	tmpDir := t.TempDir()
	convDir := filepath.Join(tmpDir, ".juggler", "test--test-conv")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatalf("mkdir conv dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(convDir, "doc.yjs"), w.doc.ToState(), 0o644); err != nil {
		t.Fatalf("seed doc.yjs: %v", err)
	}
	w.SetPathProvider(func(string) (string, bool) { return convDir, true })

	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID:           "test-conv",
			LoadFromDisk: true,
		},
		Config: WorkerConfig{
			ProjectPath: tmpDir,
		},
	})
	w.currentRun().handleInit(initPayload)

	// Verify the stale tool-action was cancelled
	items = w.doc.GetItems()
	if len(items) != 1 {
		t.Fatalf("Expected 1 item, got %d", len(items))
	}
	if len(items[0].Result) == 0 {
		t.Fatal("Expected stale tool-action to have interrupted result after init")
	}
	var r map[string]any
	if err := json.Unmarshal(items[0].Result, &r); err != nil {
		t.Fatalf("Failed to unmarshal result: %v", err)
	}
	if r["content"] != "Interrupted" {
		t.Errorf("Expected content 'Interrupted', got %v", r["content"])
	}
	if r["cancelled"] != true {
		t.Errorf("Expected cancelled=true, got %v", r["cancelled"])
	}

	w.doc.Destroy()
}

// TestInitPreservesAwaitingLLMForPendingTool verifies that handleInit does NOT
// clobber processingState.activity to idle when the on-disk doc still has a
// pending tool-action awaiting approval. If activity is cleared, then after the
// user approves and the tool completes, the thread reducer sees activity=""
// and returns ActionNone instead of dispatching the next LLM turn — the bash
// command runs but the conversation hangs without a follow-up LLM response.
func TestInitPreservesAwaitingLLMForPendingTool(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")

	// Seed a pending tool-action and an awaiting-LLM activity marker — the
	// state we'd be in at restart while the user has an approval dialog open.
	w.doc.InsertMessage(0, ConversationItem{
		Type:      ItemTypeUser,
		ItemID:    "u-1",
		Content:   "run bash",
		Timestamp: time.Now().Format(time.RFC3339),
	})
	w.doc.InsertMessage(1, ConversationItem{
		Type:      ItemTypeAssistant,
		ItemID:    "a-1",
		Content:   "I'll run that.",
		Timestamp: time.Now().Format(time.RFC3339),
	})
	w.doc.InsertMessage(2, ConversationItem{
		Type:      ItemTypeToolAction,
		ItemID:    "ta-pending",
		ToolUseID: "tu-pending",
		ToolName:  "bash",
		State:     StatePending,
	})
	w.doc.SetMetadata("processingState", map[string]any{
		"activity":     ActivityAwaitingLLM,
		"threadItemId": "",
		"status":       "processing_tools",
	})

	// Stage doc.yjs on disk so the load-from-disk path replays the seeded state.
	tmpDir := t.TempDir()
	convDir := filepath.Join(tmpDir, ".juggler", "test--test-conv")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatalf("mkdir conv dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(convDir, "doc.yjs"), w.doc.ToState(), 0o644); err != nil {
		t.Fatalf("seed doc.yjs: %v", err)
	}
	w.SetPathProvider(func(string) (string, bool) { return convDir, true })

	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID:           "test-conv",
			LoadFromDisk: true,
		},
		Config: WorkerConfig{ProjectPath: tmpDir},
	})
	w.currentRun().handleInit(initPayload)

	// The pending tool must NOT have been cancelled — CancelStaleToolActions
	// skips StatePending, but cross-check here so a regression in that path
	// shows up as a clear failure on this test rather than silent drift.
	items := w.doc.GetItems()
	if len(items) != 3 || items[2].State != StatePending {
		t.Fatalf("Expected pending tool-action preserved, got items=%+v", items)
	}

	// The activity marker must still be awaiting_llm so that when the user
	// approves and the tool completes, decideNextAction dispatches CallLLM.
	if got := w.getActivity(); got != ActivityAwaitingLLM {
		t.Errorf("Expected activity %q after init with pending tool, got %q",
			ActivityAwaitingLLM, got)
	}

	w.doc.Destroy()
}

// TestInitLeavesUnsummarisedThreadAlone verifies that a thread carrying no
// summary survives a reload / server restart untouched. A thread with no
// summary is an ordinary resting state — a thread is running or stopped — so
// the load path must NOT stamp a result on it, as the old "Thread was
// interrupted" crash-repair did.
func TestInitLeavesUnsummarisedThreadAlone(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")

	w.doc.AppendMessage(ConversationItem{Type: ItemTypeUser, ItemID: "u-1", Content: "Hello"})
	threadArr := w.doc.InsertThread(1, "Open thread")
	// A thread that ended its turn on plain assistant text: stopped, carrying no
	// summary, with no live tool. This is the state the old repair stamped.
	w.doc.InsertMessageIntoArray(threadArr, 0, ConversationItem{
		Type:    ItemTypeAssistant,
		ItemID:  "a-1",
		Content: "I did some work.",
	})

	var threadItemID string
	for _, item := range w.doc.GetItems() {
		if item.Type == ItemTypeThread {
			threadItemID = item.ItemID
			break
		}
	}
	if threadItemID == "" {
		t.Fatal("thread item not found")
	}

	// Stage doc.yjs on disk so the load-from-disk path replays the seeded state.
	tmpDir := t.TempDir()
	convDir := filepath.Join(tmpDir, ".juggler", "test--test-conv")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatalf("mkdir conv dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(convDir, "doc.yjs"), w.doc.ToState(), 0o644); err != nil {
		t.Fatalf("seed doc.yjs: %v", err)
	}
	w.SetPathProvider(func(string) (string, bool) { return convDir, true })

	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID:           "test-conv",
			LoadFromDisk: true,
		},
		Config: WorkerConfig{ProjectPath: tmpDir},
	})
	w.currentRun().handleInit(initPayload)

	threadYMap := w.doc.GetThreadYMap(threadItemID)
	if threadYMap == nil {
		t.Fatal("thread Y.Map not found after init")
	}
	if result, _ := threadYMap.Get("result").(string); result != "" {
		t.Errorf("a summary was stamped on reload (result=%q) — a stopped thread must survive a restart unchanged", result)
	}

	w.doc.Destroy()
}

// initBudget bounds how long the reconnect test waits for the worker to answer.
// A patience limit, not a timing this proves anything about: an init is answered
// from the run loop in milliseconds, so the whole budget is only ever spent by a
// run that is going to fail — and on CI, where every package's tests share two
// cores, a several-second stall of the whole process is ordinary.
const initBudget = 20 * time.Second

// TestInitDuringProcessingCancelsAndResetsState verifies that receiving an init
// message while the strategy loop is running cancels the operation and resets state.
func TestInitDuringProcessingDoesNotCancel(t *testing.T) {
	manager := NewManager()
	defer manager.Shutdown()

	tmpDir := t.TempDir()

	// Set up a blocking LLM call that waits on a channel
	blockChan := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-blockChan:
		default:
			close(blockChan)
		}
	})

	manager.SetLLMCaller(func(ctx context.Context, req json.RawMessage, streamCB func(StreamChunk)) (*LLMResponse, error) {
		select {
		case <-blockChan:
			return &LLMResponse{StopReason: "end_turn"}, nil
		case <-ctx.Done():
			return nil, ErrCancelled
		}
	})

	// Init with model config so send-message passes validation
	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID:          "conv1",
			Name:        "Test",
			ModelConfig: &ModelConfig{Provider: "test", Model: "test-model"},
		},
		Config: WorkerConfig{
			ProjectPath: tmpDir,
		},
	})

	readyChan := make(chan struct{}, 2)
	sendCallback := func(msg []byte) {
		var parsed map[string]any
		if err := json.Unmarshal(msg, &parsed); err == nil {
			if parsed["type"] == "ready" {
				select {
				case readyChan <- struct{}{}:
				default:
				}
			}
		}
	}

	// First init
	manager.HandleMessage("conv1", "init", initPayload, sendCallback)
	select {
	case <-readyChan:
	case <-time.After(initBudget):
		t.Fatal("Timeout waiting for ready")
	}

	w := manager.Get("conv1")
	if w == nil {
		t.Fatal("Worker not found")
	}

	// Send a message to start processing
	sendPayload, _ := json.Marshal(SendMessageMessage{
		Type: "send-message",
		Text: "Hello",
	})
	manager.HandleMessage("conv1", "send-message", sendPayload, nil)

	// Wait for worker to enter processing state
	deadline := time.Now().Add(initBudget)
	for time.Now().Before(deadline) {
		if w.State() == StateProcessing {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if w.State() != StateProcessing {
		t.Fatalf("Expected StateProcessing, got %s", w.State())
	}

	// Send second init (simulates viewer reconnect) — this should NOT cancel
	manager.HandleMessage("conv1", "init", initPayload, sendCallback)

	// Wait for the reconnect init to be processed (it sends "ready")
	select {
	case <-readyChan:
	case <-time.After(initBudget):
		t.Fatalf("Timeout waiting for ready after reconnect (state=%s): the reconnect init is "+
			"answered from the run loop, which a turn's LLM call must not occupy", w.State())
	}

	// Worker should still be processing — reconnect does not cancel
	if w.State() != StateProcessing {
		t.Fatalf("Expected StateProcessing after reconnect init, got %s", w.State())
	}

	// Verify processingState metadata is NOT idle (still actively processing)
	ps := w.Document().GetMetadata("processingState")
	psMap, _ := ps.(map[string]any)
	if psMap != nil && psMap["status"] == "idle" {
		t.Error("processingState should not be idle during active processing")
	}
}

// A document saved by a y-crdt that deleted a Y.Map without deleting what it
// held: the file's delete set names the map alone, so every value it held is
// still in the file. Every compaction left a copy of the folded history behind
// like this, and conversations grew to hundreds of megabytes. Such a file has
// to heal by being opened: the load deletes the orphaned values, and the save
// the load leads to writes the document without them. Nothing else ever
// rewrites the file.
func TestInitHealsADocumentSavedWithADeletedMapsValues(t *testing.T) {
	const held = 1 << 20

	legacy := ycrdt.NewDoc("", true, ycrdt.DefaultGCFilter, nil, false)
	legacy.ClientID = 7
	root := legacy.GetMap("legacy").(*ycrdt.YMap)
	legacy.Transact(func(_ *ycrdt.Transaction) { root.Set("folded", ycrdt.NewYMap(nil)) }, nil) // clock 0
	legacy.Transact(func(_ *ycrdt.Transaction) {
		root.Get("folded").(*ycrdt.YMap).Set("history", strings.Repeat("h", held)) // clock 1
	}, nil)
	state := ycrdt.EncodeStateAsUpdate(legacy, nil)
	legacy.Destroy()
	if state[len(state)-1] != 0 {
		t.Fatal("precondition: the encoded state should end with an empty delete set")
	}
	// The delete set the old y-crdt wrote: one client (7), one range, clock 0
	// length 1 — the map, and nothing it held.
	file := slices.Concat(state[:len(state)-1], []byte{1, 7, 1, 0, 1})
	if len(file) < held {
		t.Fatalf("precondition: the file should hold the map's values, but is %d bytes", len(file))
	}

	tmpDir := t.TempDir()
	convDir := filepath.Join(tmpDir, ".juggler", "test--test-conv")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatalf("mkdir conv dir: %v", err)
	}
	docPath := filepath.Join(convDir, "doc.yjs")
	if err := os.WriteFile(docPath, file, 0o644); err != nil {
		t.Fatalf("seed doc.yjs: %v", err)
	}

	w := NewConversationWorker("test-conv", "user:test")
	t.Cleanup(func() { w.doc.Destroy() })
	w.SetPathProvider(func(string) (string, bool) { return convDir, true })
	w.SetSaveBinary(func(_ string, data []byte) error { return os.WriteFile(docPath, data, 0o644) })
	initPayload, _ := json.Marshal(InitMessage{
		Type:         "init",
		Conversation: SerializedConversation{ID: "test-conv", LoadFromDisk: true},
		Config:       WorkerConfig{ProjectPath: tmpDir},
	})
	w.currentRun().handleInit(initPayload)

	if !w.saver.isUnsaved() {
		t.Fatal("opening the conversation asked for no save, so its file is never rewritten")
	}
	if err := w.currentRun().saveStateToDisk(); err != nil {
		t.Fatalf("save: %v", err)
	}
	saved, err := os.ReadFile(docPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved) > held/10 {
		t.Errorf("the saved file is %d bytes, from %d; the deleted map's values are still in it", len(saved), len(file))
	}
}

// TestInitSeedsModelConfigWithBothDials verifies that handleInit seeds the
// conversation default with the serving tier as well as the thinking level.
// The tier is dropped silently otherwise: the stored default still names the
// right model, so the tab looks right while every turn runs on standard
// serving — a choice the user pays for reverting by itself.
func TestInitSeedsModelConfigWithBothDials(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	t.Cleanup(func() { w.doc.Destroy() })

	initPayload, err := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID: "test-conv",
			ModelConfig: &ModelConfig{
				Provider:    "openaicodex",
				Model:       "gpt-5.6-luna",
				Thinking:    "high",
				ServiceTier: "priority",
			},
		},
		Config: WorkerConfig{ProjectPath: t.TempDir()},
	})
	if err != nil {
		t.Fatalf("marshalling init: %v", err)
	}
	w.currentRun().handleInit(initPayload)

	got := w.doc.ResolveEffectiveModelConfig("")
	if got == nil {
		t.Fatal("defaultModelConfig was not seeded")
	}
	if got.Provider != "openaicodex" || got.Model != "gpt-5.6-luna" {
		t.Fatalf("seeded wrong pair: %+v", got)
	}
	if got.Thinking != "high" {
		t.Errorf("seed lost the thinking level: %+v", got)
	}
	if got.ServiceTier != "priority" {
		t.Errorf("seed lost the serving tier: %+v", got)
	}
}
