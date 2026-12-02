//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"context"
	"testing"

	"juggler/cmd/juggler/core"
)

// seedRecordingWM records the model each new conversation was seeded with.
type seedRecordingWM struct {
	forkFakeWM
	seeded map[string]*core.ModelRef
}

func (f *seedRecordingWM) SeedNewConversation(id, _, _, _ string, model *core.ModelRef) error {
	f.seeded[id] = model
	return nil
}

// A conversation created in a workspace starts on the workspace's model, ahead
// of the user's default. Nothing a user sees says which one was used until the
// first reply comes from the wrong model, and the seed is written before the
// conversation is announced, so nothing on the client can correct it unseen.
func TestCreateConversation_SeedsWorkspaceModel(t *testing.T) {
	mgr, err := core.NewSessionManagerForPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(mgr.Shutdown)

	global := core.ModelRef{Provider: "openai", Model: "global-model"}
	groupModel := core.ModelRef{Provider: "anthropic", Model: "group-model", Thinking: "high"}
	wm := &seedRecordingWM{seeded: map[string]*core.ModelRef{}}
	api := &SessionAPI{
		managerProvider:     func() *core.SessionManager { return mgr },
		workerManager:       wm,
		resolveDefaultModel: func(context.Context) (core.ModelRef, bool) { return global, true },
	}

	root := t.TempDir()
	withModel, err := mgr.RegisterWorkspace(core.Workspace{Root: root, State: core.WorkspaceStateReady, ProviderID: "group"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetWorkspaceSettings(withModel.ID, core.WorkspaceSettingsPatch{
		Defaults: &core.WorkspaceDefaults{Model: &groupModel}, SetDefaults: true,
	}); err != nil {
		t.Fatal(err)
	}
	noModel, err := mgr.RegisterWorkspace(core.Workspace{Root: root, State: core.WorkspaceStateReady, ProviderID: "group"})
	if err != nil {
		t.Fatal(err)
	}
	closed, err := mgr.RegisterWorkspace(core.Workspace{Root: root, State: core.WorkspaceStateReady, ProviderID: "group"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetWorkspaceSettings(closed.ID, core.WorkspaceSettingsPatch{
		Defaults: &core.WorkspaceDefaults{Model: &groupModel}, SetDefaults: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.CloseWorkspace(closed.ID); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name, body string
		want       core.ModelRef
	}{
		{"in a workspace with a model", `{"name":"a","workspaceId":"` + withModel.ID + `"}`, groupModel},
		{"in a workspace without one", `{"name":"b","workspaceId":"` + noModel.ID + `"}`, global},
		{"in a closed workspace", `{"name":"c","workspaceId":"` + closed.ID + `"}`, global},
		{"in an unknown workspace", `{"name":"d","workspaceId":"ws_nope"}`, global},
		{"in the project", `{"name":"e"}`, global},
	}
	for _, tc := range cases {
		id := createConvVia(t, api, tc.body)
		got := wm.seeded[id]
		if got == nil || *got != tc.want {
			t.Errorf("%s: seeded %+v, want %+v", tc.name, got, tc.want)
		}
	}
}
