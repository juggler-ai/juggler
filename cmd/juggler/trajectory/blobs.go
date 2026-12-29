//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package trajectory reads what a conversation actually sent to its models and
// what came back: the transaction blobs under <conversationDir>/txns/, one per
// LLM round-trip (worker.TransactionStore.SaveBlob). It totals them for
// `juggler run --json` and turns them into an ATIF trajectory for benchmark
// harnesses (atif.go).
//
// The blobs, not the Yjs document, are the record of the wire: the system
// prompt and the tool list are rendered at turn time and exist nowhere else.
// A blob nothing references any more is swept, so read them before a
// conversation is edited or binned.
package trajectory

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"juggler/cmd/juggler/core"
)

// Blob is one transaction blob: one LLM round-trip.
type Blob struct {
	ID          string        `json:"id"`
	Timestamp   string        `json:"timestamp"`
	DurationMs  int64         `json:"duration"`
	ModelConfig core.ModelRef `json:"modelConfig"`
	Input       struct {
		SystemPrompt string            `json:"systemPrompt"`
		Messages     []json.RawMessage `json:"messages"`
		Tools        []json.RawMessage `json:"tools"`
	} `json:"input"`
	Output struct {
		Blocks []json.RawMessage `json:"blocks"`
		Error  string            `json:"error"`
	} `json:"output"`
	// InputTokens includes the cached ones; CachedTokens is the cache-read
	// subset. Either cache field is nil when the provider did not report it.
	InputTokens      int    `json:"inputTokens"`
	OutputTokens     int    `json:"outputTokens"`
	CachedTokens     *int   `json:"cachedTokens"`
	CacheWriteTokens *int   `json:"cacheWriteTokens"`
	StopReason       string `json:"stopReason"`
}

// Failed reports whether the round-trip ended in an error rather than a
// response.
func (b Blob) Failed() bool { return b.Output.Error != "" }

// Start is when the round-trip was sent, or the zero time if the blob does not
// say. The id, txn_<unixMillis>_<counter>, gives it to the millisecond; the
// timestamp field only to the second, so it is the fallback for an id of
// another shape.
func (b Blob) Start() time.Time {
	if parts := strings.Split(b.ID, "_"); len(parts) == 3 && parts[0] == "txn" {
		if ms, err := strconv.ParseInt(parts[1], 10, 64); err == nil && ms > 0 {
			return time.UnixMilli(ms).UTC()
		}
	}
	t, _ := time.Parse(time.RFC3339, b.Timestamp)
	return t
}

// End is when the round-trip's response finished, which is when the model's
// step happened: Start plus the recorded duration.
func (b Blob) End() time.Time {
	start := b.Start()
	if start.IsZero() {
		return start
	}
	return start.Add(time.Duration(b.DurationMs) * time.Millisecond)
}

// LoadBlobs reads every transaction blob of the conversation in convDir, in
// the order they were sent. A conversation that never reached a model has no
// txns folder, which reads as no blobs.
func LoadBlobs(convDir string) ([]Blob, error) {
	dir := core.ConvTxnsDir(convDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var blobs []Blob
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return nil, err
		}
		var b Blob
		if err := json.Unmarshal(data, &b); err != nil {
			return nil, fmt.Errorf("%s: %w", entry.Name(), err)
		}
		if b.ID == "" {
			b.ID = strings.TrimSuffix(entry.Name(), ".json")
		}
		blobs = append(blobs, b)
	}
	sortBlobs(blobs)
	return blobs, nil
}

// sortBlobs puts blobs in the order they were sent: by start time, then by id,
// which is txn_<unixMillis>_<counter> and so breaks a tie within one second.
func sortBlobs(blobs []Blob) {
	sort.SliceStable(blobs, func(i, j int) bool {
		ti, tj := blobs[i].Start(), blobs[j].Start()
		if !ti.Equal(tj) {
			return ti.Before(tj)
		}
		return txnOrder(blobs[i].ID) < txnOrder(blobs[j].ID)
	})
}

// txnOrder makes a transaction id sortable: the millisecond stamp and counter
// zero-padded, so txn_9 does not sort after txn_10.
func txnOrder(id string) string {
	parts := strings.Split(id, "_")
	for i, p := range parts {
		if p != "" && strings.Trim(p, "0123456789") == "" {
			parts[i] = fmt.Sprintf("%020s", p)
		}
	}
	return strings.Join(parts, "_")
}

// Usage is what a conversation's round-trips cost, in tokens.
type Usage struct {
	// InputTokens includes CachedTokens.
	InputTokens      int `json:"inputTokens"`
	OutputTokens     int `json:"outputTokens"`
	CachedTokens     int `json:"cachedTokens"`
	CacheWriteTokens int `json:"cacheWriteTokens"`
	// LLMCalls counts the round-trips that got a response; FailedCalls the ones
	// that ended in an error, which carry no token counts.
	LLMCalls    int `json:"llmCalls"`
	FailedCalls int `json:"failedCalls"`
}

// Add counts one round-trip.
func (u *Usage) Add(b Blob) {
	if b.Failed() {
		u.FailedCalls++
		return
	}
	u.LLMCalls++
	u.InputTokens += b.InputTokens
	u.OutputTokens += b.OutputTokens
	if b.CachedTokens != nil {
		u.CachedTokens += *b.CachedTokens
	}
	if b.CacheWriteTokens != nil {
		u.CacheWriteTokens += *b.CacheWriteTokens
	}
}

// Total sums the round-trips' usage.
func Total(blobs []Blob) Usage {
	var u Usage
	for _, b := range blobs {
		u.Add(b)
	}
	return u
}
