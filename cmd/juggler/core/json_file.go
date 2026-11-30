//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"juggler/internal/atomicio"
)

// jsonFile is one small owner-only JSON document holding a T: the file
// discipline the user-level stores (default, cheap and decision model, recent
// models, credentials) share. Which values count as "nothing stored" is each
// store's own rule; clear is how a store spells it.
//
// what names the document in error messages ("failed to read <what> file").
type jsonFile[T any] struct {
	path string
	what string
}

// load reads the document. A missing or empty file is the zero T, not an
// error. The read retries Windows' transient sharing-violation window, which a
// concurrent save's rename-replace can open under a racing reader.
func (f jsonFile[T]) load() (T, error) {
	var zero T
	data, err := atomicio.RobustReadFile(f.path)
	if errors.Is(err, fs.ErrNotExist) {
		return zero, nil
	}
	if err != nil {
		return zero, fmt.Errorf("failed to read %s file: %w", f.what, err)
	}
	if len(data) == 0 {
		return zero, nil
	}
	var v T
	if err := json.Unmarshal(data, &v); err != nil {
		return zero, fmt.Errorf("failed to parse %s file: %w", f.what, err)
	}
	return v, nil
}

// save writes v as indented JSON with mode 0600, creating the directory (0700)
// if need be. The write is atomic: a reader, a crash or a racing save sees the
// old document or the new one whole, never a torn mix.
func (f jsonFile[T]) save(v T) error {
	if err := os.MkdirAll(filepath.Dir(f.path), 0700); err != nil {
		return fmt.Errorf("failed to create %s directory: %w", f.what, err)
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to marshal %s: %w", f.what, err)
	}
	if err := atomicio.WriteFile(f.path, data, 0600); err != nil {
		return fmt.Errorf("failed to write %s file: %w", f.what, err)
	}
	return nil
}

// clear deletes the document. One that is already absent is not an error.
func (f jsonFile[T]) clear() error {
	if err := os.Remove(f.path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("failed to clear %s file: %w", f.what, err)
	}
	return nil
}
