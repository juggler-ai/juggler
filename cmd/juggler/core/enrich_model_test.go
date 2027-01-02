//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"testing"

	"juggler/internal/userpaths/userpathstest"
)

// The enrich model keeps its reasoning level (a user can pin "this model at low
// thinking") but never a serving tier, and an incomplete ref is Automatic.
func TestEnrichModelStoreRoundTrip(t *testing.T) {
	userpathstest.Isolate(t)
	s, err := NewEnrichModelStore()
	if err != nil {
		t.Fatal(err)
	}
	if got, err := s.Load(); err != nil || got != (ModelRef{}) {
		t.Fatalf("unset = %+v, %v; want Automatic", got, err)
	}
	if err := s.Save(ModelRef{Provider: "jev", Model: "jev-top", Thinking: "low", ServiceTier: "priority"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Load(); got != (ModelRef{Provider: "jev", Model: "jev-top", Thinking: "low"}) {
		t.Fatalf("round-trip = %+v, want the ref minus its serving tier", got)
	}
	if err := s.Save(ModelRef{Provider: "jev"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Load(); got != (ModelRef{}) {
		t.Fatalf("after clearing = %+v, want Automatic", got)
	}
}
