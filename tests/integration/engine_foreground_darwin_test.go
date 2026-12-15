//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build darwin

package integration_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"juggler/internal/srcroot"
	"juggler/tests/helpers"
)

// TestEngineWebViewHeldInForegroundBand checks that a production server (no
// --test, so the engine window of window.go rather than the test pool's) keeps
// its engine page out of WebKit's background band. Nothing else would notice
// it going: the engine works either way, and only crawls once the Mac is busy,
// because WebKit puts a hidden page's web process on the efficiency cores. It
// fails when the call is dropped (no line) and when a macOS update takes the
// WebKit switches away (the error line instead).
func TestEngineWebViewHeldInForegroundBand(t *testing.T) {
	if testing.Short() {
		t.Skip("spawns the juggler binary; skipped in -short mode")
	}
	root, err := srcroot.Find(".")
	if err != nil {
		t.Fatalf("find project root: %v", err)
	}
	binary := helpers.ServerBinary(root)
	if _, err := os.Stat(binary); err != nil {
		t.Fatalf("server binary not built at %s (run make go-build): %v", binary, err)
	}

	logFile := filepath.Join(t.TempDir(), "server.log")
	t.Setenv("JUGGLER_ENGINE_HOST", "webview")
	srv := startHeadlessServer(t, binary, t.TempDir(), logFile)
	defer srv.stop()

	const held = "[engine] engine page held in the foreground band"
	// The host logs which, one way or the other, before it starts waiting for
	// the engine to connect.
	content := waitForLogContains(t, logFile, "[engine] connected", 60*time.Second)
	if !strings.Contains(content, held) {
		t.Errorf("the engine page was not held in the foreground band; want %q\n%s", held, tailLog(content))
	}
}
