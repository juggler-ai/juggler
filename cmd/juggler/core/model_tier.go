//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"fmt"
	"path/filepath"

	"juggler/internal/userpaths"
)

// ModelTier names one of the model roles an agent may ask for by name instead of
// by id when it starts a thread or a conversation: "run this on my standard
// model". The cheap model is a tier too, but it predates this type and has its
// own store (CheapModelStore), because it alone can be switched off.
type ModelTier string

const (
	// ModelTierStandard is the everyday working model. It is deliberately not
	// the default model: a user may start every conversation on their most
	// capable model and still want delegated work done on a lesser one.
	ModelTierStandard ModelTier = "standard"
	// ModelTierAdvanced is the most capable model the user wants spent, for
	// hard reasoning and design. Only the user names it: unset, it is their
	// default model, never one derived for being more capable (and so dearer).
	ModelTierAdvanced ModelTier = "advanced"
)

// ModelTierStore persists the model the user chose for one tier, in
// ~/.juggler/<tier>-model.json (0600, owner-only). An absent file means "Auto":
// the server derives the standard model from the providers' hints, and takes
// the default model for advanced (server.tierModelFor).
//
// The whole ModelRef is kept, reasoning level and serving tier included, so a
// tier can mean "this model at high thinking" rather than only a model id.
type ModelTierStore struct {
	tier     ModelTier
	filePath string
}

// NewModelTierStore creates the store for tier, rooted at ~/.juggler.
func NewModelTierStore(tier ModelTier) (*ModelTierStore, error) {
	switch tier {
	case ModelTierStandard, ModelTierAdvanced:
	default:
		return nil, fmt.Errorf("no model tier %q", tier)
	}
	return &ModelTierStore{
		tier:     tier,
		filePath: filepath.Join(userpaths.ConfigDir(), string(tier)+"-model.json"),
	}, nil
}

// Tier is the tier this store holds the model of.
func (s *ModelTierStore) Tier() ModelTier { return s.tier }

// Load reads the stored model. Returns the zero ModelRef when the file does not
// exist or is empty, i.e. Auto.
func (s *ModelTierStore) Load() (ModelRef, error) {
	return s.file().load()
}

// Save persists the tier's model. An empty provider or model clears the stored
// choice by deleting the file, reverting to Auto.
func (s *ModelTierStore) Save(ref ModelRef) error {
	if ref.Provider == "" || ref.Model == "" {
		return s.file().clear()
	}
	return s.file().save(ref)
}

func (s *ModelTierStore) file() jsonFile[ModelRef] {
	return jsonFile[ModelRef]{path: s.filePath, what: string(s.tier) + " model"}
}
