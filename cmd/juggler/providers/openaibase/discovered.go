//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package openaibase

import (
	"slices"
	"sync"

	"juggler/cmd/juggler/providers/provider"
)

// discoveredModels holds what one registration's latest model listing said
// about each model that its descriptor does not: the reasoning levels it
// advertised and whether it takes images. Build makes one per registration and
// hands it to every client that registration initializes, so the listing — run
// on one client — reaches the clients that send the turns.
//
// It is what keeps a listing honest: a level the model list advertises is a
// level the request sends, and a model the list says takes images is sent them.
// Without it, a descriptor that leaves ThinkingSpecFn unset shows levels from
// its listing that never reach the wire, and the user's choice does nothing.
// The server publishes only what a listing in this process returned, so a
// level the UI offers was recorded here first.
type discoveredModels struct {
	// byModel maps a model id to its discoveredModel.
	byModel sync.Map
}

type discoveredModel struct {
	thinkingLevels []string
	images         bool
}

// record stores what models say. Thinking levels are kept only when
// keepLevels is set, which is when the descriptor has no ThinkingSpecFn of its
// own; a descriptor that has one decides its levels alone.
func (d *discoveredModels) record(models []provider.ModelInfo, keepLevels bool) {
	if d == nil {
		return
	}
	for _, m := range models {
		entry := discoveredModel{images: slices.Contains(m.InputModalities, "image")}
		if keepLevels {
			entry.thinkingLevels = m.ThinkingLevels
		}
		d.byModel.Store(m.ID, entry)
	}
}

func (d *discoveredModels) lookup(model string) (discoveredModel, bool) {
	if d == nil {
		return discoveredModel{}, false
	}
	value, ok := d.byModel.Load(model)
	if !ok {
		return discoveredModel{}, false
	}
	return value.(discoveredModel), true
}

// effectiveThinkingSpec is the reasoning-effort support this client sends by:
// the descriptor's, or, when it has none, the levels the listing advertised.
// Resolved per request rather than at construction, so a client made before
// the first listing still sends what that listing later advertised.
func (c *Client) effectiveThinkingSpec() ThinkingSpec {
	if len(c.thinkingSpec.Levels) > 0 {
		return c.thinkingSpec
	}
	if m, ok := c.discovered.lookup(c.model); ok && len(m.thinkingLevels) > 0 {
		return ThinkingSpec{Levels: m.thinkingLevels}
	}
	return c.thinkingSpec
}

// withholdsImages reports whether images are withheld from this model's
// requests: the descriptor declared it text-only and no listing said it takes
// images. The listing wins for the reason its limits do — it describes the
// server that will serve the request.
func (c *Client) withholdsImages() bool {
	return imagesWithheld(c.textOnly, c.discovered, c.model)
}

// imagesWithheld is the rule withholdsImages applies, shared with the
// registration's ProviderInfo.ImagesWithheld so what is published is what is
// sent: a model declared text-only is withheld images unless the listing said
// it takes them.
func imagesWithheld(textOnly bool, discovered *discoveredModels, model string) bool {
	if !textOnly {
		return false
	}
	m, ok := discovered.lookup(model)
	return !ok || !m.images
}

// declaresTextOnly reports whether the descriptor declares that model takes no
// image (ImagesWithheldFn, else InputModalitiesFn). A descriptor that declares
// neither declares nothing.
func (d *Descriptor) declaresTextOnly(model string) bool {
	switch {
	case d.ImagesWithheldFn != nil:
		return d.ImagesWithheldFn(model)
	case d.InputModalitiesFn != nil:
		return !slices.Contains(d.InputModalitiesFn(model), "image")
	}
	return false
}
