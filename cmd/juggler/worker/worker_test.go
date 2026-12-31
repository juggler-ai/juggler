//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// msgChan wraps a buffered channel for use as a worker send callback.
// It provides deterministic waiting without sleeps.
type msgChan struct {
	ch chan []byte
}

func newMsgChan() *msgChan { return &msgChan{ch: make(chan []byte, 1000)} }

func (m *msgChan) callback(msg []byte) { m.ch <- msg }

// frameLog is the sequence of message types one client received.
type frameLog []string

// saw reports whether a frame of this type is in the log.
func (f frameLog) saw(msgType string) bool {
	for _, frame := range f {
		if frame == msgType {
			return true
		}
	}
	return false
}

// barrierSeq numbers the barriers. A barrier's ack is broadcast to every
// client, so a stream can hold acks belonging to barriers run against another
// client, and a drain that stopped at the first ack it saw would stop short of
// the traffic it was there to read.
var barrierSeq atomic.Int64

const barrierAckPrefix = "test-barrier-"

// barrierBudget bounds how long a barrier waits for its own ack. The ack is
// produced by the run loop and the batcher on their own goroutines, so the wait
// measures the scheduler, not the worker: on a CI box running every package's
// tests at once under -race, losing those goroutines the CPU for several
// seconds is ordinary. It is spent only by a run that is already failing, and
// stays well inside the package's `-timeout 5m` so a blown barrier is reported
// as the named test it belongs to rather than as a killed package.
const barrierBudget = 20 * time.Second

// framesUntilBarrier returns the type of every frame a client received up to
// the point where the worker had dealt with everything queued before this call
// — the frames the test's last action caused, and nothing else. It drains the
// traffic still owed to that client, so the next call reports only what
// happened after this one.
//
// The barrier is the test-harness ping: it runs on the run loop behind every
// message queued ahead of it, flushes the outbound sync batcher inline, and
// only then sends its ack, which each client's mailbox delivers in that same
// order. So what a client did or did not receive is decided by ordering. A
// quiet window cannot decide it: the broadcast a client is owed is produced by
// the run loop and the batcher on their own goroutines, and a loaded machine
// starves those for longer than any window worth waiting for — which is how a
// document push that never happened came to be reported as one that did.
func framesUntilBarrier(t *testing.T, w *ConversationWorker, mc *msgChan) frameLog {
	t.Helper()
	var seen frameLog
	for _, raw := range rawFramesUntilBarrier(t, w, mc) {
		var msg struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(raw, &msg)
		seen = append(seen, msg.Type)
	}
	return seen
}

// rawFramesUntilBarrier is framesUntilBarrier returning each frame whole, for a
// test that has to read what a frame carried rather than only its type.
func rawFramesUntilBarrier(t *testing.T, w *ConversationWorker, mc *msgChan) [][]byte {
	t.Helper()
	ackID := fmt.Sprintf("%s%d", barrierAckPrefix, barrierSeq.Add(1))
	payload, err := json.Marshal(map[string]string{"ackId": ackID})
	if err != nil {
		t.Fatalf("marshalling the barrier ping: %v", err)
	}
	w.Send("ping", payload)

	var seen [][]byte
	deadline := time.After(barrierBudget)
	for {
		select {
		case raw := <-mc.ch:
			var msg struct {
				Type  string `json:"type"`
				AckID string `json:"ackId"`
			}
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			switch {
			case msg.AckID == ackID:
				return seen
			case strings.HasPrefix(msg.AckID, barrierAckPrefix):
				// Another client's barrier passing through this stream.
			default:
				seen = append(seen, raw)
			}
		case <-deadline:
			t.Fatalf("barrier %s never came back; the worker's outbound path is stuck", ackID)
			return nil
		}
	}
}

// quiesce drains every named client of the traffic already owed to it, so a
// later assertion cannot be answered by a frame from before it.
func quiesce(t *testing.T, w *ConversationWorker, clients ...*msgChan) {
	t.Helper()
	for _, mc := range clients {
		framesUntilBarrier(t, w, mc)
	}
}

// waitForType blocks until a message with the given "type" field arrives or timeout.
func (m *msgChan) waitForType(t *testing.T, msgType string) map[string]any {
	t.Helper()
	deadline := time.NewTimer(barrierBudget)
	defer deadline.Stop()
	for {
		select {
		case raw := <-m.ch:
			var msg map[string]any
			if json.Unmarshal(raw, &msg) == nil && msg["type"] == msgType {
				return msg
			}
		case <-deadline.C:
			t.Fatalf("timeout waiting for message type %q", msgType)
			return nil
		}
	}
}

func TestConversationDocument(t *testing.T) {
	doc := NewConversationDocument("test-conv", "user:test")

	// Test inserting messages
	msg := ConversationItem{
		Type:    ItemTypeUser,
		ItemID:  "msg1",
		Content: "Hello",
	}
	doc.InsertMessage(0, msg)

	items := doc.GetItems()
	if len(items) != 1 {
		t.Errorf("Expected 1 item, got %d", len(items))
	}
	if items[0].Content != "Hello" {
		t.Errorf("Expected content 'Hello', got '%s'", items[0].Content)
	}

	// Test appending
	msg2 := ConversationItem{
		Type:    ItemTypeAssistant,
		ItemID:  "msg2",
		Content: "Hi there!",
	}
	doc.AppendMessage(msg2)

	items = doc.GetItems()
	if len(items) != 2 {
		t.Errorf("Expected 2 items, got %d", len(items))
	}

	// Test deleting
	doc.DeleteMessages([]int{0})
	items = doc.GetItems()
	if len(items) != 1 {
		t.Errorf("Expected 1 item after delete, got %d", len(items))
	}
	if items[0].Content != "Hi there!" {
		t.Errorf("Expected remaining content 'Hi there!', got '%s'", items[0].Content)
	}

	// Test context items (items with an itemId in items array)
	contextItem := ConversationItem{
		Type:   "rule",
		ItemID: "ci1",
		Data:   []byte(`{"type":"test"}`),
	}
	doc.AppendMessage(contextItem)

	items = doc.GetItems()
	if len(items) != 2 {
		t.Errorf("Expected 2 items (message + context item), got %d", len(items))
	}
	if items[1].ItemID != "ci1" {
		t.Errorf("Expected context item with ID 'ci1', got '%s'", items[1].ItemID)
	}

	doc.Destroy()
}

func TestOperationTracker(t *testing.T) {
	doc := NewConversationDocument("test-conv", "user:test")
	tracker := NewOperationTracker(doc)

	// Insert a message via tracker
	msg := ConversationItem{
		Type:    ItemTypeUser,
		ItemID:  "msg1",
		Content: "Test message",
	}
	tracker.InsertMessage(0, msg)

	// Verify message was inserted
	items := doc.GetItems()
	if len(items) != 1 {
		t.Errorf("Expected 1 item, got %d", len(items))
	}

	// Test undo
	if !tracker.CanUndo() {
		t.Error("Expected to be able to undo")
	}

	tracker.Undo()
	items = doc.GetItems()
	if len(items) != 0 {
		t.Errorf("Expected 0 items after undo, got %d", len(items))
	}

	// Test redo
	if !tracker.CanRedo() {
		t.Error("Expected to be able to redo")
	}

	tracker.Redo()
	items = doc.GetItems()
	if len(items) != 1 {
		t.Errorf("Expected 1 item after redo, got %d", len(items))
	}

	doc.Destroy()
}

func TestWorkerManager(t *testing.T) {
	manager := NewManager()

	// Create an init message
	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID:   "conv1",
			Name: "Test",
		},
		Config: WorkerConfig{
			ProjectPath: "/test",
		},
	})

	// Track sent messages
	var sentMessages [][]byte
	sendCallback := func(msg []byte) {
		sentMessages = append(sentMessages, msg)
	}

	// Handle init message - should create worker
	handled := manager.HandleMessage("conv1", "init", initPayload, sendCallback)
	if !handled {
		t.Error("Expected message to be handled")
	}

	// HandleMessage is synchronous with the manager; Count/Get are also serialized
	// through the manager ops channel, so they reflect the current state immediately.
	if manager.Count() != 1 {
		t.Errorf("Expected 1 worker, got %d", manager.Count())
	}

	// Get the worker
	w := manager.Get("conv1")
	if w == nil {
		t.Error("Expected to get worker")
	}

	// Shutdown
	manager.Shutdown()
	if manager.Count() != 0 {
		t.Errorf("Expected 0 workers after shutdown, got %d", manager.Count())
	}
}

func TestYjsDocument(t *testing.T) {
	doc := NewConversationDocument("test-conv", "user:test")

	// Test state encoding/decoding
	msg := ConversationItem{
		Type:    ItemTypeUser,
		ItemID:  "msg1",
		Content: "Test",
	}
	doc.InsertMessage(0, msg)

	state := doc.ToState()
	if len(state) == 0 {
		t.Error("Expected non-empty state")
	}

	// Create new doc and load state
	doc2 := NewConversationDocument("test-conv2", "user:test")
	err := doc2.LoadFromState(state)
	if err != nil {
		t.Errorf("LoadFromState failed: %v", err)
	}

	items := doc2.GetItems()
	if len(items) != 1 {
		t.Errorf("Expected 1 item in loaded doc, got %d", len(items))
	}

	doc.Destroy()
	doc2.Destroy()
}

// TestCompletedTurnsSurvivesPersistence proves the durable turn fence lives in
// its own top-level `completedTurns` metadata key (not the ephemeral
// processingState blob) and survives a save/load round-trip. The ephemeral
// processingState is left in the persisted bytes by design — handleInit rebuilds
// it to idle on load — so the only correctness requirement here is that the
// counter, the one value deliberately read back across a load, round-trips.
func TestCompletedTurnsSurvivesPersistence(t *testing.T) {
	doc := NewConversationDocument("persist-conv", "user:test")
	defer doc.Destroy()

	doc.SetMetadata("completedTurns", int64(7))

	state := doc.ToState()
	if len(state) == 0 {
		t.Fatal("ToState returned empty bytes")
	}

	fresh := NewConversationDocument("persist-conv2", "user:test")
	defer fresh.Destroy()
	if err := fresh.LoadFromState(state); err != nil {
		t.Fatalf("LoadFromState failed: %v", err)
	}

	switch v := fresh.GetMetadata("completedTurns").(type) {
	case int64:
		if v != 7 {
			t.Errorf("completedTurns = %d, want 7", v)
		}
	case float64:
		if v != 7 {
			t.Errorf("completedTurns = %v, want 7", v)
		}
	case int:
		if v != 7 {
			t.Errorf("completedTurns = %d, want 7", v)
		}
	default:
		t.Errorf("completedTurns did not survive persistence (got %T: %#v)", v, v)
	}
}

// TestClientCallbackCleanup tests the full client lifecycle:
// 1. Single client connects and receives messages
// 2. Client reloads (disconnect + reconnect with new callback) - old callback should stop receiving
// 3. Multiple clients - each should receive messages
// 4. One client disconnects - only that client's callback is removed
//
// This is critical for multi-tab scenarios and page reloads.
func TestClientCallbackCleanup(t *testing.T) {
	manager := NewManager()
	defer manager.Shutdown()

	// Create init message
	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID:   "conv1",
			Name: "Test",
		},
		Config: WorkerConfig{
			ProjectPath: "/test",
		},
	})

	// --- Scenario 1: Single client connects ---
	recA1 := newMsgChan()
	handled := manager.HandleMessageWithClient("conv1", "client-A", "init", initPayload, recA1.callback)
	if !handled {
		t.Fatal("Expected first init message to be handled")
	}
	// "ready" is the last message sent by init; waiting for it drains all prior messages
	// (yjs-sync, status, undoState) so the channel is empty when we disconnect.
	recA1.waitForType(t, "ready")
	t.Logf("Scenario 1: Client A connected and received messages")

	// --- Scenario 2: Client A reloads (disconnect + reconnect) ---
	// ClientDisconnected is synchronous with the manager ops channel; the callback
	// is removed before HandleMessageWithClient registers the new one, so no
	// messages from the reconnect can reach recA1.
	manager.ClientDisconnected("client-A")

	recA2 := newMsgChan()
	handled = manager.HandleMessageWithClient("conv1", "client-A", "init", initPayload, recA2.callback)
	if !handled {
		t.Fatal("Expected reconnect init to be handled")
	}
	recA2.waitForType(t, "ready") // drain all reconnect messages

	// Old callback must NOT have received "ready" from the reconnect.
	// (Batch-timer yjs-sync messages from before disconnect may still be buffered —
	// they're background noise from the init flow. "ready" is only sent on init, so
	// its presence here means the wrong callback was called.)
	for len(recA1.ch) > 0 {
		raw := <-recA1.ch
		var msg map[string]any
		if json.Unmarshal(raw, &msg) == nil && msg["type"] == "ready" {
			t.Fatal("BUG: old callback received 'ready' from reconnect — callback was not removed")
		}
	}
	t.Logf("Scenario 2: Client A reloaded, old callback got no reconnect messages")

	// --- Scenario 3: Second client connects (multi-tab) ---
	recB := newMsgChan()
	handled = manager.HandleMessageWithClient("conv1", "client-B", "init", initPayload, recB.callback)
	if !handled {
		t.Fatal("Expected client B init to be handled")
	}
	recB.waitForType(t, "ready")
	t.Logf("Scenario 3: Client B connected and received messages")

	// --- Scenario 4: Client A disconnects, Client B should still work ---
	manager.ClientDisconnected("client-A")

	// Trigger a ping; recB must receive the pong
	manager.HandleMessageWithClient("conv1", "client-B", "ping", nil, recB.callback)
	recB.waitForType(t, "pong")

	// Disconnected client-A must NOT have received the pong.
	// Background yjs-sync batch-timer messages may still be buffered from prior inits —
	// those are fine. "pong" is only sent in response to a ping sent AFTER disconnect.
	for len(recA2.ch) > 0 {
		raw := <-recA2.ch
		var msg map[string]any
		if json.Unmarshal(raw, &msg) == nil && msg["type"] == "pong" {
			t.Fatal("BUG: disconnected client received pong — callback was not removed")
		}
	}
	t.Logf("Scenario 4: Client A disconnected, Client B still receiving")

	// Verify worker still exists
	if manager.Count() != 1 {
		t.Errorf("Expected exactly 1 worker, got %d", manager.Count())
	}

	t.Log("SUCCESS: All client lifecycle scenarios passed")
}

// TestModelValidation verifies that worker rejects messages when modelConfig is nil/empty.
// This test catches Bug 1: "Please choose a model" error even when model is selected.
func TestModelValidation(t *testing.T) {
	manager := NewManager()
	defer manager.Shutdown()

	// Init worker WITHOUT model config
	initPayload, _ := json.Marshal(InitMessage{
		Type: "init",
		Conversation: SerializedConversation{
			ID:   "conv1",
			Name: "Test",
			// ModelConfig is nil - simulating new conversation
		},
		Config: WorkerConfig{
			ProjectPath: "/test",
		},
	})

	rec := newMsgChan()

	// Handle init
	handled := manager.HandleMessage("conv1", "init", initPayload, rec.callback)
	if !handled {
		t.Fatal("Expected init message to be handled")
	}

	// Try to send message without model - should fail validation
	sendPayload, _ := json.Marshal(SendMessageMessage{
		Type:           "send-message",
		Text:           "Test message",
		IsContinuation: false,
	})

	handled = manager.HandleMessage("conv1", "send-message", sendPayload, rec.callback)
	if !handled {
		t.Fatal("Expected send-message to be handled")
	}

	// Wait for the validation-error status message
	msg := rec.waitForType(t, "status")
	for msg["status"] != "validation-error" {
		msg = rec.waitForType(t, "status")
	}
	msgText, ok := msg["message"].(string)
	if !ok {
		t.Fatal("Validation error message should be a string")
	}
	if msgText == "" {
		t.Error("Expected the validation error to say what is wrong")
	}
	// The recoverable divergence code lets the client self-heal (re-broadcast its
	// own model config + retry once) rather than only surfacing a dead-end warning.
	if code, _ := msg["code"].(string); code != "no-model" {
		t.Errorf("Expected validation code 'no-model', got: %q", code)
	}
	// The words travel as a message too, for the client to show translated.
	if key := statusTextKey(msg); key == "" {
		t.Error("status text has no message key, so the client cannot translate it")
	}
	t.Logf("SUCCESS: Got expected validation error: %s", msgText)
}

// TestDeleteRangeBasic verifies delete-range deletes from fromIndex to end.
// This test catches Bug 2: "Revise from here" broken - loop condition bug.
func TestDeleteRangeBasic(t *testing.T) {
	doc := NewConversationDocument("test-conv", "user:test")
	tracker := NewOperationTracker(doc)

	// Insert 5 messages
	for i := range 5 {
		msg := ConversationItem{
			Type:    ItemTypeUser,
			ItemID:  fmt.Sprintf("msg%d", i),
			Content: fmt.Sprintf("Message %d", i),
		}
		doc.AppendMessage(msg)
	}

	// Verify we have 5 messages
	items := doc.GetItems()
	if len(items) != 5 {
		t.Fatalf("Expected 5 items initially, got %d", len(items))
	}

	// Delete from index 2 onwards (should delete messages 2, 3, 4)
	indices := []int{2, 3, 4}
	tracker.DeleteMessages(indices)

	items = doc.GetItems()
	if len(items) != 2 {
		t.Errorf("Expected 2 items remaining, got %d", len(items))
	}
	if items[0].Content != "Message 0" || items[1].Content != "Message 1" {
		t.Error("Wrong messages remained after delete-range")
	}

	// Verify undo restores all 3 deleted messages
	if !tracker.CanUndo() {
		t.Fatal("Should be able to undo")
	}
	tracker.Undo()
	items = doc.GetItems()
	if len(items) != 5 {
		t.Errorf("Expected 5 items after undo, got %d", len(items))
	}

	doc.Destroy()
}

// TestDeleteRangeEdgeCases tests delete-range edge cases.
func TestDeleteRangeEdgeCases(t *testing.T) {
	doc := NewConversationDocument("test-conv", "user:test")
	tracker := NewOperationTracker(doc)

	// Insert 3 messages
	for i := range 3 {
		doc.AppendMessage(ConversationItem{
			Type:    ItemTypeUser,
			ItemID:  fmt.Sprintf("msg%d", i),
			Content: fmt.Sprintf("Message %d", i),
		})
	}

	// Test 1: Delete from 0 (delete all)
	tracker.DeleteMessages([]int{0, 1, 2})
	if len(doc.GetItems()) != 0 {
		t.Error("Expected empty after deleting all messages")
	}

	// Undo
	tracker.Undo()
	if len(doc.GetItems()) != 3 {
		t.Error("Expected 3 items after undo")
	}

	// Test 2: Delete empty range (should be no-op)
	tracker.DeleteMessages([]int{})
	if len(doc.GetItems()) != 3 {
		t.Error("Delete empty range should not delete anything")
	}

	doc.Destroy()
}

// TestMetaToolsContinueLoop verifies that when an LLM response contains ONLY
// meta tools (drop_context_items), the strategy loop continues.
func TestMetaToolsContinueLoop(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")

	// Add a context item so drop_context_items has something to drop
	w.tracker.InsertMessage(0, ConversationItem{
		Type:   "rule",
		ItemID: "ci-test",
		Data:   []byte(`{"type":"test"}`),
	})

	response := &LLMResponse{
		Blocks: []LLMResponseBlock{
			{
				Type:  "tool_use",
				ID:    "tool-1",
				Name:  "drop_context_items",
				Input: json.RawMessage(`{"itemIds": ["ci-test"]}`),
			},
		},
		StopReason: "tool_use",
	}

	shouldContinue, err := w.currentRun().processLLMResponse(response)
	if err != nil {
		t.Fatalf("processLLMResponse failed: %v", err)
	}

	// CRITICAL: Meta tools should continue the loop
	if !shouldContinue {
		t.Error("BUG: processLLMResponse returned false for meta tools - loop stopped!")
	}

	w.doc.Destroy()
}

// TestFailedToolCallHasResult checks that a call the worker runs itself and
// cannot carry out is answered with its error, not left without a result.
func TestFailedToolCallHasResult(t *testing.T) {
	cases := []struct{ name, tool, input, want string }{
		{"create_thread without a prompt", "create_thread", `{"task":"x"}`, "prompt is required"},
		{"meta tool input not an object", "drop_context_items", `[]`, "failed to parse"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := NewConversationWorker("test-conv", "user:test")
			defer w.doc.Destroy()

			if _, err := w.currentRun().processLLMResponse(&LLMResponse{
				Blocks: []LLMResponseBlock{
					{Type: "tool_use", ID: "tool-1", Name: tc.tool, Input: json.RawMessage(tc.input)},
				},
				StopReason: "tool_use",
			}); err != nil {
				t.Fatalf("processLLMResponse failed: %v", err)
			}

			for _, m := range w.currentRun().buildMessages(nil) {
				if m["type"] == "tool-result" && m["toolUseId"] == "tool-1" {
					if content := fmt.Sprint(m["content"]); !strings.Contains(content, tc.want) {
						t.Errorf("result = %q, want %q", content, tc.want)
					}
					return
				}
			}
			t.Error("the failed call has no tool result")
		})
	}
}

// TestLLMResponseBlockJSONCompatibility verifies that LLMResponseBlock correctly
// deserializes JSON from the server format (provider.ContentBlock field names).
//
// This is a regression test for a bug where LLMResponseBlock used different JSON
// field names than provider.ContentBlock:
//   - LLMResponseBlock had: json:"id", json:"name", json:"input"
//   - provider.ContentBlock has: json:"toolUseId", json:"toolName", json:"toolInput"
//
// The mismatch caused toolName to be empty when deserializing server responses,
// leading to "Cannot read properties of undefined (reading 'toLowerCase')" errors
// in the frontend action registry.
func TestLLMResponseBlockJSONCompatibility(t *testing.T) {
	// JSON as server sends it (provider.ContentBlock format)
	serverJSON := `{
		"type": "tool_use",
		"toolUseId": "test-id-123",
		"toolName": "read_file",
		"toolInput": {"path": "test.txt"}
	}`

	var block LLMResponseBlock
	if err := json.Unmarshal([]byte(serverJSON), &block); err != nil {
		t.Fatalf("Failed to unmarshal: %v", err)
	}

	if block.Type != "tool_use" {
		t.Errorf("Expected Type 'tool_use', got %q", block.Type)
	}
	if block.ID != "test-id-123" {
		t.Errorf("Expected ID 'test-id-123', got %q (JSON field mismatch?)", block.ID)
	}
	if block.Name != "read_file" {
		t.Errorf("Expected Name 'read_file', got %q (JSON field mismatch?)", block.Name)
	}

	// Verify Input can be parsed
	var input map[string]any
	if err := json.Unmarshal(block.Input, &input); err != nil {
		t.Fatalf("Failed to parse Input: %v", err)
	}
	if input["path"] != "test.txt" {
		t.Errorf("Expected input.path 'test.txt', got %v", input["path"])
	}
}

// TestInjectedSystemReminderReachesMessages pins the worker-path half of the
// strategy message-injection model: a system-reminder item written into the
// conversation doc (e.g. by a strategy's injectGuidance) must be emitted by
// buildMessages so it actually reaches the LLM.
func TestInjectedSystemReminderReachesMessages(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()

	const reminder = "RESEARCH MODE ACTIVE: read-only this turn."

	w.tracker.InsertMessage(w.doc.GetItemsLength(),
		ConversationItem{Type: ItemTypeUser, Content: "Explain the auth module."},
		ConversationItem{Type: ItemTypeSystemReminder, Content: reminder, Summary: "research-mode"},
	)

	messages := w.currentRun().buildMessages(nil)

	var found bool
	for _, m := range messages {
		if m["type"] == ItemTypeSystemReminder && m["content"] == reminder {
			found = true
		}
	}
	if !found {
		t.Errorf("injected system-reminder did not reach buildMessages output; messages=%+v", messages)
	}
}

// TestInjectedGuidanceReachesMessages is the guidance-typed sibling of the
// above: the worker must also surface a 'guidance' item, matching the
// context-builder fallback which passes both types through.
func TestInjectedGuidanceReachesMessages(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()

	const guidance = "Choose ONE path per response."

	w.tracker.InsertMessage(w.doc.GetItemsLength(),
		ConversationItem{Type: ItemTypeUser, Content: "Fix the bug."},
		ConversationItem{Type: ItemTypeGuidance, Content: guidance},
	)

	messages := w.currentRun().buildMessages(nil)

	var found bool
	for _, m := range messages {
		if m["type"] == ItemTypeGuidance && m["content"] == guidance {
			found = true
		}
	}
	if !found {
		t.Errorf("injected guidance did not reach buildMessages output; messages=%+v", messages)
	}
}

func TestBuildLLMRequest_ExplicitContinuationIsCallScoped(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})

	var first map[string]any
	if err := json.Unmarshal(w.currentRun().buildLLMRequestWithIntent(&ContextResult{}, nil, "txn-continue", false, true), &first); err != nil {
		t.Fatalf("unmarshal continuation request: %v", err)
	}
	if got, ok := first["explicitContinuation"].(bool); !ok || !got {
		t.Fatalf("explicitContinuation = %v, want true", first["explicitContinuation"])
	}

	var second map[string]any
	if err := json.Unmarshal(w.currentRun().buildLLMRequest(&ContextResult{}, nil, "txn-next", false), &second); err != nil {
		t.Fatalf("unmarshal next request: %v", err)
	}
	if _, present := second["explicitContinuation"]; present {
		t.Fatalf("explicitContinuation leaked into the next request: %v", second["explicitContinuation"])
	}
}

// The automatic-compaction gate reaches the provider as an admission ceiling,
// not as a worker-side branch: disabling it asks for the hard window so the
// conversation runs to the real wall instead of being summarized silently.
func TestBuildLLMRequest_AutoCompactGateSetsContextCeiling(t *testing.T) {
	w := NewConversationWorker("test-conv", "user:test")
	defer w.doc.Destroy()
	w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})

	var enabled map[string]any
	if err := json.Unmarshal(w.currentRun().buildLLMRequest(&ContextResult{}, nil, "txn-enabled", false), &enabled); err != nil {
		t.Fatalf("unmarshal request: %v", err)
	}
	if _, present := enabled["contextCeilingFraction"]; present {
		t.Fatalf("contextCeilingFraction = %v, want absent so admission uses its soft default", enabled["contextCeilingFraction"])
	}

	w.SetAutoCompactGate(func() bool { return false })
	var disabled map[string]any
	if err := json.Unmarshal(w.currentRun().buildLLMRequest(&ContextResult{}, nil, "txn-disabled", false), &disabled); err != nil {
		t.Fatalf("unmarshal request: %v", err)
	}
	if got, ok := disabled["contextCeilingFraction"].(float64); !ok || got != 1 {
		t.Fatalf("contextCeilingFraction = %v, want 1 (hard window)", disabled["contextCeilingFraction"])
	}
}

// TestBuildLLMRequest_ForcedToolChoice verifies the generic forced-tool
// mechanism at the worker boundary: a thread carrying a `forceTool` Yjs field
// (set by a plugin) makes buildLLMRequest emit a provider-agnostic toolChoice on
// the request. A thread WITHOUT the field emits no toolChoice (the model
// decides — the normal case), and neither does a close request: a summarise turn
// is an ordinary turn whose trailing text becomes the summary.
func TestBuildLLMRequest_ForcedToolChoice(t *testing.T) {
	tools := []ToolDefinition{
		{Name: "submit_answer", Description: "Submit the answer", InputSchema: json.RawMessage(`{"type":"object"}`)},
	}
	ctxResult := &ContextResult{SystemPrompt: "sys"}

	t.Run("forced", func(t *testing.T) {
		w := NewConversationWorker("test-conv", "user:test")
		defer w.doc.Destroy()
		w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
		threadID := insertThreadWithOpts(w, threadOpts{goal: "Forced", forceTool: "submit_answer"})
		w.turn.thread.itemID = threadID

		raw := w.currentRun().buildLLMRequest(ctxResult, tools, "txn-1", false)
		var req map[string]any
		if err := json.Unmarshal(raw, &req); err != nil {
			t.Fatalf("unmarshal request: %v", err)
		}
		tc, ok := req["toolChoice"].(map[string]any)
		if !ok {
			t.Fatalf("expected toolChoice object on forced request, got %v (keys: %v)", req["toolChoice"], req)
		}
		if tc["mode"] != "tool" || tc["name"] != "submit_answer" {
			t.Errorf("toolChoice = %v, want {mode:tool, name:submit_answer}", tc)
		}
	})

	t.Run("not forced", func(t *testing.T) {
		w := NewConversationWorker("test-conv", "user:test")
		defer w.doc.Destroy()
		w.doc.SetMetadata("defaultModelConfig", map[string]any{"provider": "test", "model": "test"})
		threadID := insertThreadWithOpts(w, threadOpts{goal: "Plain"})
		w.turn.thread.itemID = threadID

		raw := w.currentRun().buildLLMRequest(ctxResult, tools, "txn-2", false)
		var req map[string]any
		if err := json.Unmarshal(raw, &req); err != nil {
			t.Fatalf("unmarshal request: %v", err)
		}
		if _, present := req["toolChoice"]; present {
			t.Errorf("unforced request must not carry toolChoice, got %v", req["toolChoice"])
		}
	})

}

// buildLLMRequest is buildLLMRequestWithIntent for a request that is not an
// explicit continuation.
func (r *run) buildLLMRequest(ctxResult *ContextResult, tools []ToolDefinition, txnID string, bypassContextGuard bool) json.RawMessage {
	return r.buildLLMRequestWithIntent(ctxResult, tools, txnID, bypassContextGuard, false)
}
