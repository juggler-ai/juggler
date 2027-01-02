//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"path/filepath"

	"juggler/internal/userpaths"
)

// EnrichModelStore persists the model the user chose for the composer's Enrich
// button, which rewrites a typed prompt before it is sent. It lives in
// ~/.juggler/enrich-model.json (0600, owner-only).
//
// An absent file means "Automatic": the user's default model, at its lowest
// reasoning level (server.enrichModelFor). Rewriting a prompt is writing, and
// the small models the cheap tier picks add too little to be worth the click,
// so Automatic deliberately does not follow the cheap model.
//
// Provider, model and reasoning level are kept. A serving tier is dropped on
// Save: out-of-band completions never forward one.
type EnrichModelStore struct {
	filePath string
}

// NewEnrichModelStore creates a store rooted at ~/.juggler.
func NewEnrichModelStore() (*EnrichModelStore, error) {
	return &EnrichModelStore{
		filePath: filepath.Join(userpaths.ConfigDir(), "enrich-model.json"),
	}, nil
}

// Load reads the stored enrich model. Returns the zero ModelRef when the file
// does not exist or is empty, i.e. Automatic.
func (s *EnrichModelStore) Load() (ModelRef, error) {
	ref, err := s.file().load()
	if err != nil {
		return ModelRef{}, err
	}
	return ModelRef{Provider: ref.Provider, Model: ref.Model, Thinking: ref.Thinking}, nil
}

// Save persists the enrich model. An empty provider or model clears the stored
// choice by deleting the file, reverting to Automatic.
func (s *EnrichModelStore) Save(ref ModelRef) error {
	if ref.Provider == "" || ref.Model == "" {
		return s.file().clear()
	}
	return s.file().save(ModelRef{Provider: ref.Provider, Model: ref.Model, Thinking: ref.Thinking})
}

func (s *EnrichModelStore) file() jsonFile[ModelRef] {
	return jsonFile[ModelRef]{path: s.filePath, what: "enrich model"}
}
