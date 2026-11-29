//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"net/http"

	"juggler/cmd/juggler/server/handlers"
	"juggler/cmd/juggler/worker"
)

// defaultMaxBodyBytes caps incoming request bodies on every route bodyCapFor
// names no cap of its own for. Generous enough for file uploads (large
// patches, screenshots) but small enough that a malicious or stuck client
// cannot pin server memory by sending an unbounded stream.
const defaultMaxBodyBytes = 32 << 20 // 32 MiB

// withBodyLimit wraps a handler so every request reads at most bodyCapFor's
// cap of body, or any amount when it names none.
func withBodyLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n := bodyCapFor(r); r.Body != nil && n > 0 {
			r.Body = http.MaxBytesReader(w, r.Body, n)
		}
		next.ServeHTTP(w, r)
	})
}

// bodyCapFor is the most body the server reads for r, or 0 for no cap here.
// A route whose handler caps its body above the default is given that cap, so
// the handler's own limit is the one that decides:
//   - An asset upload (handlers.HandleUploadAsset): the largest asset, a video.
//   - A conversation import (handlers.HandleImportConversation).
//
// And two are not capped here at all:
//   - WebSocket upgrades: the upgrader hijacks the connection and any further
//     reads bypass the http.Request body. The "Upgrade: websocket" header is
//     the standard way to detect that case before the upgrade happens.
//   - A dropped-file upload (handlers.HandleUploadDrop), which streams its
//     body to disk rather than into memory, under its own larger cap.
func bodyCapFor(r *http.Request) int64 {
	if r.Header.Get("Upgrade") == "websocket" {
		return 0
	}
	if r.Method != http.MethodPost {
		return defaultMaxBodyBytes
	}
	switch p := r.URL.Path; {
	case handlers.IsDropUploadPath(p):
		return 0
	case handlers.IsAssetUploadPath(p):
		return handlers.MaxAssetUploadBody
	case p == worker.ImportPath:
		return worker.MaxImportBytes
	}
	return defaultMaxBodyBytes
}
