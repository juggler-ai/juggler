//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
)

// openSavedDoc opens doc.yjs for reading. A test substitutes it to see when the
// file is open.
var openSavedDoc = os.Open

// savedDocWindow is the most of doc.yjs one disk read takes. It is at least the
// viewer's piece (STATE_PIECE_BYTES in state-fetch.js), so a piece costs one
// open and one read.
const savedDocWindow = 4 << 20

// errSavedDocReplaced ends a body whose file a save replaced partway through.
var errSavedDocReplaced = errors.New("doc.yjs was replaced while it was being served")

// serveSavedDoc serves the file at path with Range, If-Range and HEAD support.
// It returns an error, before anything is written, only when the file cannot be
// opened or inspected.
//
// The file is held open only for each disk read, never while the body goes out:
// a save renames a new file over it, which Windows refuses while a handle
// without delete sharing is open — and Go opens files without it — so holding
// it across a slow viewer's transfer would fail every save made meanwhile.
func serveSavedDoc(w http.ResponseWriter, r *http.Request, path string) error {
	f, err := openSavedDoc(path)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	f.Close()
	if err != nil {
		return err
	}
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	// Each piece is pinned to its version by If-Range, so nothing is gained by a
	// cache keeping one, and a cached piece of a replaced file could be served
	// against the wrong ETag.
	h.Set("Cache-Control", "no-store")
	h.Set("ETag", fmt.Sprintf(`"%x-%x"`, info.Size(), info.ModTime().UnixNano()))
	http.ServeContent(w, r, "", info.ModTime(), &savedDocReader{path: path, version: info})
	return nil
}

// savedDocReader reads one version of doc.yjs a window at a time, opening the
// file for each window and closing it before any of it is handed on. A window
// that finds the path holding a different file fails with errSavedDocReplaced,
// so a body is cut short at a save rather than spliced from two versions; the
// viewer resumes from the byte it reached, and its If-Range brings it the new
// version whole.
type savedDocReader struct {
	path    string
	version os.FileInfo // from the open handle, so it identifies the file, not the path
	pos     int64
	buf     []byte
	bufAt   int64
}

func (d *savedDocReader) Read(p []byte) (int, error) {
	if d.pos >= d.version.Size() {
		return 0, io.EOF
	}
	if d.pos < d.bufAt || d.pos >= d.bufAt+int64(len(d.buf)) {
		if err := d.fill(); err != nil {
			return 0, err
		}
	}
	n := copy(p, d.buf[d.pos-d.bufAt:])
	d.pos += int64(n)
	return n, nil
}

// fill reads the window starting at pos.
func (d *savedDocReader) fill() error {
	f, err := openSavedDoc(d.path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(info, d.version) {
		return errSavedDocReplaced
	}
	n := min(savedDocWindow, d.version.Size()-d.pos)
	if int64(cap(d.buf)) < n {
		d.buf = make([]byte, n)
	}
	d.buf = d.buf[:n]
	if _, err := f.ReadAt(d.buf, d.pos); err != nil {
		d.buf = d.buf[:0]
		return err
	}
	d.bufAt = d.pos
	return nil
}

func (d *savedDocReader) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
	case io.SeekCurrent:
		offset += d.pos
	case io.SeekEnd:
		offset += d.version.Size()
	default:
		return 0, errors.New("savedDocReader.Seek: invalid whence")
	}
	if offset < 0 {
		return 0, errors.New("savedDocReader.Seek: negative position")
	}
	d.pos = offset
	return offset, nil
}
