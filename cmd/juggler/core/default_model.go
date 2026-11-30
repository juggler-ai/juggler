//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"path/filepath"

	"juggler/internal/userpaths"
)

// DefaultModelStore persists the single model a new conversation is seeded
// with, in ~/.juggler/default-model.json (0600, owner-only). An absent file
// means "automatic" — the server computes a preferred model from the live
// provider list instead.
type DefaultModelStore struct {
	filePath string
}

// NewDefaultModelStore creates a store rooted at ~/.juggler.
func NewDefaultModelStore() (*DefaultModelStore, error) {
	return &DefaultModelStore{
		filePath: filepath.Join(userpaths.ConfigDir(), "default-model.json"),
	}, nil
}

// Load reads the stored default model. Returns an empty ModelRef (Provider and
// Model both "") when the file does not exist or is empty — i.e. automatic.
func (s *DefaultModelStore) Load() (ModelRef, error) {
	return s.file().load()
}

// Save persists the default model. An empty ref (either field blank) clears the
// stored value, reverting to automatic selection by deleting the file.
func (s *DefaultModelStore) Save(ref ModelRef) error {
	if ref.Provider == "" || ref.Model == "" {
		return s.file().clear()
	}
	return s.file().save(ref)
}

func (s *DefaultModelStore) file() jsonFile[ModelRef] {
	return jsonFile[ModelRef]{path: s.filePath, what: "default model"}
}
