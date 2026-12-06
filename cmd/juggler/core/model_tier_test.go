//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"testing"

	"juggler/internal/userpaths/userpathstest"
)

// Each tier keeps its own file and the whole ref, dials included; clearing one
// tier leaves the other alone.
func TestModelTierStoresRoundTripIndependently(t *testing.T) {
	userpathstest.Isolate(t)
	standard, err := NewModelTierStore(ModelTierStandard)
	if err != nil {
		t.Fatal(err)
	}
	advanced, err := NewModelTierStore(ModelTierAdvanced)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := standard.Load(); err != nil || got != (ModelRef{}) {
		t.Fatalf("unset standard = %+v, %v; want Auto", got, err)
	}

	wantStd := ModelRef{Provider: "jev", Model: "jev-mid"}
	wantAdv := ModelRef{Provider: "jev", Model: "jev-top", Thinking: "high", ServiceTier: "priority"}
	if err := standard.Save(wantStd); err != nil {
		t.Fatal(err)
	}
	if err := advanced.Save(wantAdv); err != nil {
		t.Fatal(err)
	}
	if got, _ := standard.Load(); got != wantStd {
		t.Fatalf("standard = %+v, want %+v", got, wantStd)
	}
	if got, _ := advanced.Load(); got != wantAdv {
		t.Fatalf("advanced = %+v, want %+v", got, wantAdv)
	}

	if err := standard.Save(ModelRef{Provider: "jev"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := standard.Load(); got != (ModelRef{}) {
		t.Fatalf("standard after clear = %+v, want Auto", got)
	}
	if got, _ := advanced.Load(); got != wantAdv {
		t.Fatalf("clearing standard changed advanced to %+v", got)
	}
}

func TestModelTierStoreRefusesUnknownTier(t *testing.T) {
	userpathstest.Isolate(t)
	if _, err := NewModelTierStore("cheap"); err == nil {
		t.Fatal("a store was made for a tier that has its own")
	}
}
