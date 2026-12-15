//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/doctor"
	"juggler/cmd/juggler/ops"
	"juggler/cmd/juggler/server/handlers"
	"juggler/internal/updatecheck"
)

func findingIDs(fs []doctor.Finding) []string {
	ids := make([]string, 0, len(fs))
	for _, f := range fs {
		ids = append(ids, string(f.Severity)+" "+f.ID)
	}
	return ids
}

// /doctor reaches the scan by the agent's entry (callTool), so the doctor
// tool is in the server's table as an ordinary tool, answers the shape the
// command reads, and quotes no config file's contents.
func TestDoctorScanOp(t *testing.T) {
	const secret = "sk-ant-SECRET-do-not-send"
	root := t.TempDir()
	cfg := filepath.Join(root, "config")
	project := filepath.Join(root, "project")
	for _, d := range []string{cfg, project} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("JUGGLER_CONFIG_DIR", cfg)
	t.Setenv("JUGGLER_LOG_DIR", filepath.Join(root, "logs"))
	t.Setenv("JUGGLER_SKILLS_USER_DIR", filepath.Join(root, "skills"))
	if err := os.WriteFile(filepath.Join(cfg, "credentials.json"), []byte(`{"anthropic": "`+secret+`",`), 0o600); err != nil {
		t.Fatal(err)
	}

	s := &Server{}
	reg, err := s.opsTable().Lookup(doctorToolID)
	if err != nil {
		t.Fatalf("the doctor tool is not in the server's table: %v", err)
	}
	if reg.ClientOnly {
		t.Fatal("the doctor tool is ClientOnly, so callTool, the agent's entry, is refused it")
	}
	tool := reg.Factory(ops.NewPathScope(project, nil))
	if _, err := tool.Execute(context.Background(), "fix", nil); err == nil {
		t.Error("an unknown operation should fail")
	}
	answer, err := tool.Execute(context.Background(), "scan", nil)
	if err != nil {
		t.Fatal(err)
	}
	wire, _ := json.Marshal(answer)
	if strings.Contains(string(wire), secret) {
		t.Fatalf("the scan quotes a config file: %s", wire)
	}
	var got struct {
		Findings []doctor.Finding `json:"findings"`
		Checks   []string         `json:"checks"`
		Problems int              `json:"problems"`
		Agent    string           `json:"agent"`
	}
	if err := json.Unmarshal(wire, &got); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got.Agent, "credentials.json is not valid JSON") || got.Problems == 0 {
		t.Errorf("the brief misses the broken file (problems %d):\n%s", got.Problems, got.Agent)
	}
	for _, id := range []string{"config", "providers", "update", "workspaces", "extensions"} {
		if !slices.Contains(got.Checks, id) {
			t.Errorf("check %s did not run: %v", id, got.Checks)
		}
	}
	for _, f := range got.Findings {
		if strings.HasSuffix(f.ID, ".crashed") {
			t.Errorf("a check crashed on a bare server: %s", f.Title.English())
		}
	}
}

func TestDoctorProviderFindings(t *testing.T) {
	ready := ProviderStatus{Name: "anthropic", DisplayName: "Anthropic", Available: true, Credentialed: true,
		ModelsWithContext: []ModelWithContext{{ID: "claude-x"}}}
	lapsed := ProviderStatus{Name: "codex", DisplayName: "Codex", Credentialed: true, AuthHint: "sign in again"}
	switchedOff := ProviderStatus{Name: "copilot", DisplayName: "Copilot", Credentialed: true, Disabled: true}
	decider := ProviderStatus{Name: "judge", Available: true, Credentialed: true, DecisionOnly: true}

	cases := []struct {
		name      string
		providers []ProviderStatus
		ready     bool
		def       core.ModelRef
		want      []string
	}{
		{"still discovering", nil, false, core.ModelRef{}, []string{"info providers.pending"}},
		{"all well", []ProviderStatus{ready}, true, core.ModelRef{Provider: "anthropic", Model: "claude-x"}, []string{"ok providers.ok"}},
		{"a lapsed login, one still usable", []ProviderStatus{ready, lapsed}, true, core.ModelRef{},
			[]string{"warn providers.unavailable:codex"}},
		{"a switched-off provider is the user's choice", []ProviderStatus{ready, switchedOff}, true, core.ModelRef{},
			[]string{"ok providers.ok"}},
		{"a decision-only provider cannot hold a conversation", []ProviderStatus{decider}, true, core.ModelRef{},
			[]string{"error providers.none"}},
		{"default model gone", []ProviderStatus{ready}, true, core.ModelRef{Provider: "anthropic", Model: "claude-old"},
			[]string{"warn providers.default-model"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := findingIDs(providerFindings(tc.providers, tc.ready, tc.def))
			if !slices.Equal(got, tc.want) {
				t.Errorf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDoctorWorkspaceFindings(t *testing.T) {
	rows := []core.Workspace{
		{ID: "ok", Kind: core.WorkspaceKindLocal, Root: "/here", State: core.WorkspaceStateReady, Available: true},
		{ID: "gone", Kind: core.WorkspaceKindLocal, Root: "/gone", State: core.WorkspaceStateReady},
		{ID: "closed", Kind: core.WorkspaceKindLocal, Root: "/gone", State: core.WorkspaceStateClosed},
		{ID: "remote", Kind: "ssh", Root: "/elsewhere", State: core.WorkspaceStateReady},
	}
	if got := findingIDs(workspaceFindings(rows)); !slices.Equal(got, []string{"warn workspaces.missing:gone"}) {
		t.Errorf("got %v, want only the ready local workspace whose root is gone", got)
	}
}

func TestDoctorExtensionFindings(t *testing.T) {
	exts := []handlers.Extension{
		{Manifest: handlers.ExtensionManifest{ID: "good", Name: "Good"}},
		{Manifest: handlers.ExtensionManifest{ID: "bad"}, Error: "missing version", ManifestPath: "/x/bad/juggler.extension.json"},
		{Manifest: handlers.ExtensionManifest{ID: "old", Name: "Old"}, Warnings: []string{"no engineApi", "no icon"}},
		{ManifestPath: "/x/anon/juggler.extension.json", Warnings: []string{"no id"}},
	}
	want := []string{
		"error extensions.broken:/x/bad/juggler.extension.json",
		"warn extensions.warning:old#0",
		"warn extensions.warning:old#1",
		"warn extensions.warning:/x/anon/juggler.extension.json#0",
	}
	if got := findingIDs(extensionFindings(exts)); !slices.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestDoctorUpdateFindings(t *testing.T) {
	cases := []struct {
		name string
		st   updatecheck.Status
		want []string
	}{
		// What updatecheck.New seeds before any answer: this build's version,
		// and nothing to compare it with.
		{"never answered", updatecheck.ComputeStatus(nil, "0.9.0"), []string{}},
		{"dev build", updatecheck.Status{CurrentVersion: "0.9.0-foo", Unpublished: true}, []string{}},
		{"current", updatecheck.Status{CurrentVersion: "0.9.0", LatestVersion: "0.9.0"}, []string{"ok update.current"}},
		{"behind", updatecheck.Status{CurrentVersion: "0.9.0", LatestVersion: "0.9.1", UpdateAvailable: true},
			[]string{"warn update.available"}},
		{"required", updatecheck.Status{CurrentVersion: "0.9.0", LatestVersion: "0.9.1", UpdateAvailable: true,
			Notice: &updatecheck.Notice{Severity: "required"}}, []string{"error update.available"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := findingIDs(updateFindings(tc.st)); !slices.Equal(got, tc.want) {
				t.Errorf("got %v, want %v", got, tc.want)
			}
		})
	}
}
