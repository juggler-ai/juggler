//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// An agent configured in acp.json asks for permission with nobody to answer
// (a hidden call): nothing is approved on the user's behalf.
func TestConfiguredAgentsDeclineUnattended(t *testing.T) {
	isolatedConfig(t)
	p, err := NewClient(provider.Config{Model: "agy"})
	if err != nil {
		t.Fatal(err)
	}
	out := p.(*Client).spec.Approver.Approve(PermissionRequest{Options: []permissionOption{
		{OptionID: "ok", Kind: kindAllowOnce},
		{OptionID: "no", Kind: kindRejectOnce},
	}})
	if !out.Selected || out.OptionID != "no" {
		t.Fatalf("outcome = %+v, want the reject option", out)
	}
}
