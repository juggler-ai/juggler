//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"
)

// followFile reads a file for a viewer that keeps showing it as it changes —
// a pinned log above all — sending only what it has not already got.
//
// The viewer hands back the cursor the last answer gave it: how many bytes it
// holds, and a hash of them (see hashStart for how many). When the file is longer and still starts with exactly
// those bytes, the answer is the rest alone ("append"); when it is the same
// length and the same bytes, it is nothing ("same"). Anything else — a
// rewrite, a truncation, a rotation, an edit anywhere but the end — is the
// file whole again ("reset"), so the viewer can never be left showing a
// mixture of two versions. A same-length rewrite is caught by the hash, not
// by the size.
//
// A reset of a file over MaxFileSize is not refused, as a whole-file read is:
// it is its last followTailBytes, starting at a line, numbered from where that
// line really is in the file. A log grows past any size, and the end of it is
// what a viewer following it wants.
//
// Text is what a viewer is shown by loadFile: UTF-8, LF line endings, every
// line held to MaxLineLength. An append never ends partway through a character
// or between a CR and its LF; what is held back is sent with the next one.
// Anything that is not appendable text — an image, a binary, a UTF-16 file —
// is answered as loadFile answers it, as a reset with no cursor.
type followFileParams struct {
	Path          string `param:"path,required,max=4096"`
	UserInitiated bool   `param:"userInitiated"`
	Cursor        string `param:"cursor,max=256"`
}

// followTailBytes is how much of the end of a file over MaxFileSize a reset
// sends, and how much of the end of what a viewer holds of one its cursor
// hashes.
const followTailBytes = 1 << 20

// hashStart is where the hash in a cursor for a file's first size bytes
// starts: at the beginning for any file a whole read returns, so a rewrite
// anywhere in it is a reset; and followTailBytes from the end for a longer
// one, whose start nobody is shown. Only a function of size, so whoever
// checks a cursor hashes what whoever wrote it hashed. The short window is
// what makes following a big log cheap: each read of one hashes twice, and
// at ten reads a second a hash of MaxFileSize would be a tenth of a core.
func hashStart(size int64) int64 {
	if size > MaxFileSize {
		return size - followTailBytes
	}
	return 0
}

// followCursor is what a viewer holds of a file: its first size bytes, and
// their hash (from hashStart).
type followCursor struct {
	size int64
	hash string
}

// String is the cursor as the wire carries it.
func (c followCursor) String() string {
	return strconv.FormatInt(c.size, 10) + ":" + c.hash
}

// parseFollowCursor reads a cursor off the wire; ok is false for none, or for
// one this op did not write.
func parseFollowCursor(s string) (followCursor, bool) {
	size, hash, found := strings.Cut(s, ":")
	if !found || len(hash) != sha256.Size*2 {
		return followCursor{}, false
	}
	n, err := strconv.ParseInt(size, 10, 64)
	if err != nil || n < 0 {
		return followCursor{}, false
	}
	return followCursor{size: n, hash: hash}, true
}

// cursorAt is the cursor for the first size bytes of f, and the hash it was
// taken from, still open to more of the file when it began at the start.
func cursorAt(f *os.File, size int64) (followCursor, hash.Hash, error) {
	start := hashStart(size)
	h := sha256.New()
	if _, err := io.Copy(h, io.NewSectionReader(f, start, size-start)); err != nil {
		return followCursor{}, nil, err
	}
	return followCursor{size: size, hash: hex.EncodeToString(h.Sum(nil))}, h, nil
}

func (ops *FileOperations) followFile(params map[string]any) (any, error) {
	p, err := decodeParams[followFileParams](params)
	if err != nil {
		return nil, err
	}
	absPath, err := ops.scope.ResolveUserInitiated(p.Path, p.UserInitiated)
	if err != nil {
		return nil, err
	}
	// What loadFile says is what a viewer shows for anything this op does not
	// follow: nothing there, a folder, an image, a binary.
	whole := func() (any, error) {
		res, err := ops.loadFile(map[string]any{
			"path": p.Path, "userInitiated": p.UserInitiated, "maxLines": float64(0), "reportDirectory": true,
		})
		if m, ok := res.(map[string]any); ok && err == nil {
			m["mode"] = "reset"
		}
		return res, err
	}

	f, err := os.Open(absPath)
	if err != nil {
		return whole()
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() || ImageMimeForPath(absPath) != "" {
		return whole()
	}
	if binary, err := IsBinaryFile(absPath); err != nil || binary {
		return whole()
	}
	head := make([]byte, 2)
	if n, _ := f.ReadAt(head, 0); n == 2 && hasUTF16BOM(head) {
		return whole()
	}
	size := info.Size()

	if cur, ok := parseFollowCursor(p.Cursor); ok && cur.size > 0 && size >= cur.size {
		held, h, err := cursorAt(f, cur.size)
		if err != nil {
			return nil, fmt.Errorf("failed to read file: %w", err)
		}
		if held.hash == cur.hash {
			if size == cur.size {
				return map[string]any{"mode": "same", "path": p.Path, "exists": true, "size": size, "cursor": cur.String()}, nil
			}
			return ops.followAppend(f, p.Path, cur, h, size)
		}
	}
	return ops.followReset(f, p.Path, absPath, size)
}

// followAppend answers with what the file holds past the cursor. held is the
// hash the cursor was checked with: while the file is short enough to be
// hashed from its start, the next cursor is that hash carried on over the new
// bytes rather than the file hashed again.
func (ops *FileOperations) followAppend(f *os.File, path string, cur followCursor, held hash.Hash, size int64) (any, error) {
	chunk := make([]byte, size-cur.size)
	if _, err := f.ReadAt(chunk, cur.size); err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("failed to read file: %w", err)
	}
	chunk = chunk[:wholeTextPrefix(chunk)]
	if len(chunk) == 0 {
		return map[string]any{"mode": "same", "path": path, "exists": true, "size": size, "cursor": cur.String()}, nil
	}
	nextSize := cur.size + int64(len(chunk))
	var next followCursor
	if hashStart(nextSize) == 0 {
		held.Write(chunk)
		next = followCursor{size: nextSize, hash: hex.EncodeToString(held.Sum(nil))}
	} else {
		var err error
		if next, _, err = cursorAt(f, nextSize); err != nil {
			return nil, fmt.Errorf("failed to read file: %w", err)
		}
	}
	return map[string]any{
		"mode":   "append",
		"path":   path,
		"exists": true,
		"size":   size,
		"text":   viewerText(chunk),
		"cursor": next.String(),
	}, nil
}

// followReset answers with the file whole, or the end of one too long to send
// whole.
func (ops *FileOperations) followReset(f *os.File, path, absPath string, size int64) (any, error) {
	start := int64(0)
	skippedLines := 0
	if size > MaxFileSize {
		start = size - followTailBytes
		// From the first whole line in the window, numbered by the lines before it.
		window := make([]byte, followTailBytes)
		if _, err := f.ReadAt(window, start); err != nil && !errors.Is(err, io.EOF) {
			return nil, fmt.Errorf("failed to read file: %w", err)
		}
		if nl := bytes.IndexByte(window, '\n'); nl >= 0 && nl+1 < len(window) {
			start += int64(nl + 1)
		}
		n, err := countLines(io.NewSectionReader(f, 0, start))
		if err != nil {
			return nil, fmt.Errorf("failed to read file: %w", err)
		}
		skippedLines = n
	}
	raw := make([]byte, size-start)
	if _, err := f.ReadAt(raw, start); err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("failed to read file: %w", err)
	}
	raw = raw[:wholeTextPrefix(raw)]
	cur, _, err := cursorAt(f, start+int64(len(raw)))
	if err != nil {
		return nil, fmt.Errorf("failed to read file: %w", err)
	}
	if start == 0 {
		raw = decodeTextBytes(raw)
	}
	content := viewerText(raw)
	lineCount := strings.Count(content, "\n") + 1
	result := map[string]any{
		"mode":       "reset",
		"content":    content,
		"path":       path,
		"language":   detectLanguage(path),
		"exists":     true,
		"size":       size,
		"mime":       MimeForPath(absPath),
		"isBinary":   false,
		"totalLines": skippedLines + lineCount,
		"lineOffset": skippedLines + 1,
		"lineCount":  lineCount,
		"cursor":     cur.String(),
	}
	if start > 0 {
		result["tail"] = true
	}
	return result, nil
}

// wholeTextPrefix is how much of b ends cleanly: not partway through a UTF-8
// character, and not between a CR and the LF that may follow it.
func wholeTextPrefix(b []byte) int {
	end := len(b)
	// A character's first byte is at most three bytes from the end.
	for i := end - 1; i >= 0 && i >= end-utf8.UTFMax+1; i-- {
		if utf8.RuneStart(b[i]) {
			if !utf8.FullRune(b[i:end]) {
				end = i
			}
			break
		}
	}
	if end > 0 && b[end-1] == '\r' {
		end--
	}
	return end
}

// viewerText is text as a viewer is shown it: LF line endings, and every line
// held to MaxLineLength, as loadFile shows it.
func viewerText(b []byte) string {
	text := strings.ReplaceAll(string(b), "\r\n", "\n")
	if !strings.Contains(text, "\n") && len(text) <= MaxLineLength {
		return text
	}
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		if len(line) > MaxLineLength {
			lines[i] = truncateLineForContext(line)
		}
	}
	return strings.Join(lines, "\n")
}

// countLines counts the line feeds in r.
func countLines(r io.Reader) (int, error) {
	buf := make([]byte, 64<<10)
	n := 0
	for {
		k, err := r.Read(buf)
		n += bytes.Count(buf[:k], []byte{'\n'})
		if errors.Is(err, io.EOF) {
			return n, nil
		}
		if err != nil {
			return n, err
		}
	}
}
