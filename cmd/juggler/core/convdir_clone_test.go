//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// TestCopyFileIfExists covers the server-side duplicate's file copy: a present
// source is copied byte-for-byte, and a missing source is a no-op (a source
// that has never persisted yields a legitimately empty clone, not an error).
func TestCopyFileIfExists(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "doc.yjs")
	dst := filepath.Join(dir, "clone", "doc.yjs")
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		t.Fatal(err)
	}

	want := []byte("yjs-binary-state-\x00\x01\x02")
	if err := os.WriteFile(src, want, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := copyFileIfExists(t.Context(), src, dst); err != nil {
		t.Fatalf("copyFileIfExists: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatalf("read dst: %v", err)
	}
	if string(got) != string(want) {
		t.Errorf("copied %q, want %q", got, want)
	}

	// Missing source is a no-op (no error, no dst created).
	missingDst := filepath.Join(dir, "clone", "absent.yjs")
	if err := copyFileIfExists(t.Context(), filepath.Join(dir, "absent.yjs"), missingDst); err != nil {
		t.Errorf("missing source should be a no-op, got %v", err)
	}
	if _, err := os.Stat(missingDst); !os.IsNotExist(err) {
		t.Error("no-op copy should not create the destination")
	}
}

// TestCopyDirContents covers the txns/ blob copy: every flat file is copied and
// a missing source directory is a no-op.
func TestCopyDirContents(t *testing.T) {
	dir := t.TempDir()
	srcTxns := filepath.Join(dir, "src", "txns")
	dstTxns := filepath.Join(dir, "clone", "txns")
	if err := os.MkdirAll(srcTxns, 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"txn_1.json": `{"a":1}`,
		"txn_2.json": `{"b":2}`,
		"txn_3.json": `{"c":3}`,
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(srcTxns, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	if err := copyDirContents(t.Context(), srcTxns, dstTxns); err != nil {
		t.Fatalf("copyDirContents: %v", err)
	}
	for name, body := range files {
		got, err := os.ReadFile(filepath.Join(dstTxns, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if string(got) != body {
			t.Errorf("%s = %q, want %q", name, got, body)
		}
	}

	// Missing source directory is a no-op (source had no txns).
	if err := copyDirContents(t.Context(), filepath.Join(dir, "nope"), filepath.Join(dir, "clone2", "txns")); err != nil {
		t.Errorf("missing source dir should be a no-op, got %v", err)
	}
}

// TestCloneConvFolder covers the whole clone: the document, every transaction
// blob and every attachment arrive, a supplied document replaces the source's
// on-disk one, and what belongs to the source alone stays behind.
func TestCloneConvFolder(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src")
	write := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(ConvDocPath(src), "on-disk-doc")
	write(filepath.Join(ConvTxnsDir(src), "txn_1.json"), `{"t":1}`)
	write(filepath.Join(ConvAssetsDir(src), "abc.png"), "png-bytes")
	// Neither of these may reach a clone. The claudecode provider's session
	// sidecar names the CLI session the source resumes: a clone holding it would
	// resume the source's session, and the two would write into one transcript.
	// A program snapshot resumes one program, which two conversations would each
	// re-run from its stop.
	write(filepath.Join(src, "claude_session.json"), `{"sessionUUID":"source-session"}`)
	write(filepath.Join(ConvProgramsDir(src), "toolu_1.json"), `{}`)

	read := func(t *testing.T, path string) string {
		t.Helper()
		got, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		return string(got)
	}

	for _, tc := range []struct {
		name    string
		doc     []byte
		wantDoc string
	}{
		{"copies the on-disk doc", nil, "on-disk-doc"},
		{"writes the supplied doc", []byte("live-snapshot"), "live-snapshot"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dst := filepath.Join(t.TempDir(), "dst")
			if err := os.MkdirAll(dst, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := CloneConvFolder(t.Context(), src, dst, tc.doc); err != nil {
				t.Fatalf("CloneConvFolder: %v", err)
			}
			if got := read(t, ConvDocPath(dst)); got != tc.wantDoc {
				t.Errorf("doc = %q, want %q", got, tc.wantDoc)
			}
			if got := read(t, filepath.Join(ConvTxnsDir(dst), "txn_1.json")); got != `{"t":1}` {
				t.Errorf("txn blob = %q", got)
			}
			if got := read(t, filepath.Join(ConvAssetsDir(dst), "abc.png")); got != "png-bytes" {
				t.Errorf("asset = %q", got)
			}
			for _, carried := range []string{filepath.Join(dst, "claude_session.json"), ConvProgramsDir(dst)} {
				if _, err := os.Stat(carried); !os.IsNotExist(err) {
					t.Errorf("the clone carries %s (stat err = %v): only the doc, txns and assets are a clone's", filepath.Base(carried), err)
				}
			}
		})
	}

	// A source that has never saved anything clones to an empty folder.
	empty := filepath.Join(dir, "empty-dst")
	if err := os.MkdirAll(empty, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := CloneConvFolder(t.Context(), filepath.Join(dir, "never-saved"), empty, nil); err != nil {
		t.Fatalf("clone of an unsaved source: %v", err)
	}
	if _, err := os.Stat(ConvDocPath(empty)); !os.IsNotExist(err) {
		t.Errorf("an unsaved source must not produce a doc, stat err = %v", err)
	}
}

// TestAnAbandonedCloneStops: a clone whose caller has gone — the viewer that
// asked for the copy closed, or cancelled — copies nothing more and says why.
// On a slow disk a large conversation takes minutes to copy, and nothing else
// can stop it.
func TestAnAbandonedCloneStops(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src")
	if err := os.MkdirAll(ConvTxnsDir(src), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ConvDocPath(src), []byte("on-disk-doc"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ConvTxnsDir(src), "txn_1.json"), []byte(`{"t":1}`), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, doc := range [][]byte{nil, []byte("live-snapshot")} {
		dst := filepath.Join(t.TempDir(), "dst")
		if err := os.MkdirAll(dst, 0o755); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if err := CloneConvFolder(ctx, src, dst, doc); !errors.Is(err, context.Canceled) {
			t.Errorf("an abandoned clone returned %v, want context.Canceled", err)
		}
		for _, path := range []string{ConvDocPath(dst), ConvTxnsDir(dst)} {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Errorf("an abandoned clone wrote %s (stat err %v)", filepath.Base(path), err)
			}
		}
	}
}
