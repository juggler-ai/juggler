//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"encoding/json"
	"testing"
	"time"

	"juggler/cmd/juggler/providers/provider"
)

func loadBlobMap(t *testing.T, s *TransactionStore, convID, txnID string) map[string]any {
	t.Helper()
	data, err := s.Load(convID, txnID)
	if err != nil {
		t.Fatalf("Load(%s): %v", txnID, err)
	}
	var blob map[string]any
	if err := json.Unmarshal(data, &blob); err != nil {
		t.Fatalf("parse blob: %v", err)
	}
	return blob
}

// TestSaveBlobCacheUsagePresence pins the blob contract for cache usage:
// nil pointers (provider reported nothing) leave the keys out entirely, while
// provider-reported values — including an explicit 0 — are written verbatim.
// An absent key means "unknown", so a backend that omits usage details can
// never masquerade as a 0-token cache miss in the transaction log.
func TestSaveBlobCacheUsagePresence(t *testing.T) {
	dir := t.TempDir()
	s := NewTransactionStore(func(string) (string, bool) { return dir, true })

	save := func(txnID string, resp *LLMResponse) {
		t.Helper()
		if err := s.SaveBlob(TransactionBlobInput{
			ConversationID: "conv-blob",
			TxnID:          txnID,
			Response:       resp,
			StartTime:      time.Now(),
		}); err != nil {
			t.Fatalf("SaveBlob(%s): %v", txnID, err)
		}
	}

	// Unreported: keys must be absent.
	save("txn-unreported", &LLMResponse{InputTokens: 100, OutputTokens: 5, StopReason: "end_turn"})
	blob := loadBlobMap(t, s, "conv-blob", "txn-unreported")
	if v, ok := blob["cachedTokens"]; ok {
		t.Fatalf("cachedTokens = %v, want key absent when the provider reported no cache usage", v)
	}
	if v, ok := blob["cacheWriteTokens"]; ok {
		t.Fatalf("cacheWriteTokens = %v, want key absent when the provider reported no cache usage", v)
	}

	// Explicit zero: a real report, preserved as 0.
	save("txn-zero", &LLMResponse{
		InputTokens: 100, OutputTokens: 5, StopReason: "end_turn",
		CachedTokens:     provider.Reported(0),
		CacheWriteTokens: provider.Reported(0),
	})
	blob = loadBlobMap(t, s, "conv-blob", "txn-zero")
	if v, ok := blob["cachedTokens"].(float64); !ok || v != 0 {
		t.Fatalf("cachedTokens = %v, want explicit 0", blob["cachedTokens"])
	}
	if v, ok := blob["cacheWriteTokens"].(float64); !ok || v != 0 {
		t.Fatalf("cacheWriteTokens = %v, want explicit 0", blob["cacheWriteTokens"])
	}

	// Non-zero report: written verbatim.
	save("txn-hit", &LLMResponse{
		InputTokens: 172485, OutputTokens: 9, StopReason: "end_turn",
		CachedTokens: provider.Reported(168448),
	})
	blob = loadBlobMap(t, s, "conv-blob", "txn-hit")
	if v, ok := blob["cachedTokens"].(float64); !ok || v != 168448 {
		t.Fatalf("cachedTokens = %v, want 168448", blob["cachedTokens"])
	}
}

// TestSaveBlobSpeedFields pins what the response-speed readers (the Usage card
// and View Transaction, via response-speed.js) find in a blob: the attempt's
// measured timing and the engine's own speeds when there are any, and no key
// at all when there is nothing — an absent key is "unknown", never a zero
// speed.
func TestSaveBlobSpeedFields(t *testing.T) {
	dir := t.TempDir()
	s := NewTransactionStore(func(string) (string, bool) { return dir, true })

	prefill, decode := 812.5, 41.25
	if err := s.SaveBlob(TransactionBlobInput{
		ConversationID: "conv-speed",
		TxnID:          "txn-timed",
		Response: &LLMResponse{
			InputTokens: 2000, OutputTokens: 300, StopReason: "end_turn",
			PrefillTPS: &prefill, DecodeTPS: &decode,
		},
		StartTime: time.Now(),
		Duration:  9 * time.Second,
		Timing: &ResponseTiming{
			Attempt:     8750 * time.Millisecond,
			FirstOutput: 1500 * time.Millisecond,
		},
	}); err != nil {
		t.Fatalf("SaveBlob: %v", err)
	}
	blob := loadBlobMap(t, s, "conv-speed", "txn-timed")
	for key, want := range map[string]float64{
		"attemptMs":     8750,
		"firstOutputMs": 1500,
		"prefillTps":    812.5,
		"decodeTps":     41.25,
	} {
		if got, ok := blob[key].(float64); !ok || got != want {
			t.Errorf("%s = %v, want %v", key, blob[key], want)
		}
	}

	if err := s.SaveBlob(TransactionBlobInput{
		ConversationID: "conv-speed",
		TxnID:          "txn-untimed",
		Response:       &LLMResponse{InputTokens: 2000, OutputTokens: 300, StopReason: "end_turn"},
		StartTime:      time.Now(),
	}); err != nil {
		t.Fatalf("SaveBlob: %v", err)
	}
	blob = loadBlobMap(t, s, "conv-speed", "txn-untimed")
	for _, key := range []string{"attemptMs", "firstOutputMs", "prefillTps", "decodeTps"} {
		if v, ok := blob[key]; ok {
			t.Errorf("%s = %v, want key absent with no timing and no engine speeds", key, v)
		}
	}

	// A reply of tool calls alone streams no text, so its call is timed but
	// it has no first token.
	if err := s.SaveBlob(TransactionBlobInput{
		ConversationID: "conv-speed",
		TxnID:          "txn-tools-only",
		Response:       &LLMResponse{InputTokens: 2000, OutputTokens: 90, StopReason: "tool_use"},
		StartTime:      time.Now(),
		Timing:         &ResponseTiming{Attempt: 2 * time.Second},
	}); err != nil {
		t.Fatalf("SaveBlob: %v", err)
	}
	blob = loadBlobMap(t, s, "conv-speed", "txn-tools-only")
	if got, ok := blob["attemptMs"].(float64); !ok || got != 2000 {
		t.Errorf("attemptMs = %v, want 2000", blob["attemptMs"])
	}
	if v, ok := blob["firstOutputMs"]; ok {
		t.Errorf("firstOutputMs = %v, want key absent when no text or thinking streamed", v)
	}
}
