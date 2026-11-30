//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"path/filepath"

	"juggler/internal/userpaths"
)

// DecisionModelStore persists the user's chosen decision model: the model that
// answers yes/no, choice and score questions where a chat model would only be
// asked for a verdict, such as Auto-approve's review of a parked tool call. It
// lives in ~/.juggler/decision-model.json (0600, owner-only).
//
// An absent file means nothing is chosen, and the work that would have used a
// decision model runs on the cheap model instead, as it did before decision
// models existed. That is the reason there is no "off" setting as the cheap
// model has: leaving it unset already is the off state, and nothing needs
// telling apart from it.
//
// Only the provider and model are kept. A decision model has no reasoning level
// or serving tier to pin, so those fields of a ModelRef are dropped on Save
// rather than stored and never read.
type DecisionModelStore struct {
	filePath string
}

// NewDecisionModelStore creates a store rooted at ~/.juggler.
func NewDecisionModelStore() (*DecisionModelStore, error) {
	return &DecisionModelStore{
		filePath: filepath.Join(userpaths.ConfigDir(), "decision-model.json"),
	}, nil
}

// Load reads the stored decision model. Returns the zero ModelRef when the file
// does not exist or is empty, i.e. nothing chosen.
func (s *DecisionModelStore) Load() (ModelRef, error) {
	ref, err := s.file().load()
	if err != nil {
		return ModelRef{}, err
	}
	return ModelRef{Provider: ref.Provider, Model: ref.Model}, nil
}

// Save persists the decision model. An empty provider or model clears the
// stored choice by deleting the file, since absence is how "nothing chosen" is
// spelled.
func (s *DecisionModelStore) Save(ref ModelRef) error {
	if ref.Provider == "" || ref.Model == "" {
		return s.file().clear()
	}
	return s.file().save(ModelRef{Provider: ref.Provider, Model: ref.Model})
}

func (s *DecisionModelStore) file() jsonFile[ModelRef] {
	return jsonFile[ModelRef]{path: s.filePath, what: "decision model"}
}
