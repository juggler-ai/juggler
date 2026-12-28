//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// A save replaces doc.yjs by renaming a new file over it, which Windows refuses
// while any handle without delete sharing holds the file — and Go opens files
// without it. A viewer on a slow link takes seconds over each piece it fetches,
// so the state route must hold the file only for its disk reads, never while
// the body goes out.

// savedDocFixture writes a document a few read windows long and returns its
// path and bytes.
func savedDocFixture(t *testing.T, seed byte) (string, []byte) {
	t.Helper()
	doc := make([]byte, 2*savedDocWindow+savedDocWindow/3)
	for i := range doc {
		doc[i] = byte(i*7) ^ seed
	}
	path := filepath.Join(t.TempDir(), "doc.yjs")
	if err := os.WriteFile(path, doc, 0o644); err != nil {
		t.Fatal(err)
	}
	return path, doc
}

// onWrite is a response recorder that calls hook before each body write.
type onWrite struct {
	*httptest.ResponseRecorder
	hook func()
}

func (w *onWrite) Write(p []byte) (int, error) {
	w.hook()
	return w.ResponseRecorder.Write(p)
}

func serveSavedDocWith(t *testing.T, path, rangeHeader string, hook func()) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/state", nil)
	if rangeHeader != "" {
		req.Header.Set("Range", rangeHeader)
	}
	w := &onWrite{ResponseRecorder: httptest.NewRecorder(), hook: hook}
	if err := serveSavedDoc(w, req, path); err != nil {
		t.Fatalf("serveSavedDoc: %v", err)
	}
	return w.ResponseRecorder
}

func TestSavedDocIsClosedWhileTheBodyGoesOut(t *testing.T) {
	path, doc := savedDocFixture(t, 0)
	var opened []*os.File
	t.Cleanup(func() { openSavedDoc = os.Open })
	openSavedDoc = func(name string) (*os.File, error) {
		f, err := os.Open(name)
		if err == nil {
			opened = append(opened, f)
		}
		return f, err
	}
	held := 0
	// A read reports os.ErrClosed for a closed file on every platform; Stat on
	// Windows queries the raw handle and fails with "invalid handle" instead.
	probe := make([]byte, 1)
	assertClosed := func() {
		for _, f := range opened {
			if _, err := f.ReadAt(probe, 0); !errors.Is(err, os.ErrClosed) {
				held++
			}
		}
	}

	piece := serveSavedDocWith(t, path, "bytes=1000-2098151", assertClosed)
	if piece.Code != http.StatusPartialContent || !bytes.Equal(piece.Body.Bytes(), doc[1000:2098152]) {
		t.Fatalf("Range GET: got %d with %d bytes, want 206 with bytes 1000-2098151", piece.Code, piece.Body.Len())
	}
	whole := serveSavedDocWith(t, path, "", assertClosed)
	if whole.Code != http.StatusOK || !bytes.Equal(whole.Body.Bytes(), doc) {
		t.Fatalf("GET: got %d with %d bytes, want 200 with the whole file", whole.Code, whole.Body.Len())
	}
	if held > 0 {
		t.Fatalf("doc.yjs was open during %d body writes; a save's rename fails on Windows meanwhile", held)
	}
}

func TestSavedDocReplacedMidBodyIsCutShortNotSpliced(t *testing.T) {
	path, doc := savedDocFixture(t, 0)
	next, _ := savedDocFixture(t, 0xff)
	replaced := false
	whole := serveSavedDocWith(t, path, "", func() {
		if !replaced {
			replaced = true
			if err := os.Rename(next, path); err != nil {
				t.Fatalf("replace doc.yjs mid-body: %v", err)
			}
		}
	})
	body := whole.Body.Bytes()
	if len(body) >= len(doc) || !bytes.Equal(body, doc[:len(body)]) {
		t.Fatalf("a body whose file was replaced partway gave %d of %d bytes (prefix of the old version: %v); want it cut short at the replacement, holding only the old version",
			len(body), len(doc), bytes.Equal(body, doc[:min(len(body), len(doc))]))
	}
}
