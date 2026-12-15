//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package mcp

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"juggler/cmd/juggler/doctor"
)

func TestDoctorMCPFindings(t *testing.T) {
	ids := func(servers []ServerStatus, cfgErr error) []string {
		var out []string
		for _, f := range doctorFindings(servers, cfgErr) {
			out = append(out, string(f.Severity)+" "+f.ID)
		}
		return out
	}
	var syntax error
	if err := json.Unmarshal([]byte("{,"), new(any)); err != nil {
		syntax = err
	}
	cases := []struct {
		name    string
		servers []ServerStatus
		cfgErr  error
		want    []string
	}{
		{"nothing configured", nil, nil, nil},
		{"a syntax error is the config check's", nil, syntax, nil},
		{"a shape error is ours", nil, errors.New("servers.x: missing command"), []string{"error mcp.config"}},
		{"healthy", []ServerStatus{{Name: "a", Enabled: true, Status: statusRunning, SchemaTokens: 100}}, nil,
			[]string{"ok mcp.ok"}},
		{"each kind of trouble", []ServerStatus{
			{Name: "dead", Enabled: true, Status: statusFailed, Error: "exit 1"},
			{Name: "locked", Enabled: true, Status: statusUnauthorized},
			{Name: "cloned", Enabled: true, Status: statusUntrusted},
			{Name: "huge", Enabled: true, Status: statusRunning, SchemaTokens: heavyServerTokens + 1, ToolCount: 90},
			{Name: "off", Enabled: false, Status: statusFailed},
		}, nil, []string{"error mcp.server:dead", "warn mcp.server:locked", "warn mcp.server:cloned", "warn mcp.server:huge"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ids(tc.servers, tc.cfgErr); !slices.Equal(got, tc.want) {
				t.Errorf("got %v, want %v", got, tc.want)
			}
		})
	}
}

// A failed server's error carries its stderr tail and the URL it dialled,
// either of which can hold a token, so none of it reaches the agent's brief.
func TestDoctorMCPNeverQuotesAServerError(t *testing.T) {
	const secret = "tok_SECRET_do_not_send"
	failed := []ServerStatus{
		{Name: "remote", Enabled: true, Status: statusFailed,
			Error: `Post "https://mcp.example.com/` + secret + `/sse": dial tcp: refused` + "\nAuthorization: Bearer " + secret},
		{Name: "off", Enabled: false, Status: statusRunning},
	}
	findings := doctorFindings(failed, nil)
	wire, _ := json.Marshal(findings)
	brief := doctor.FormatForAgent(doctor.Report{Findings: findings})
	if strings.Contains(string(wire), secret) || strings.Contains(brief, secret) {
		t.Fatalf("a server's error reached the findings:\n%s\n%s", wire, brief)
	}
	if len(findings) != 1 || findings[0].ID != "mcp.server:remote" {
		t.Errorf("want the one failed server reported, got %s", wire)
	}
	if got := doctorFindings([]ServerStatus{{Name: "off", Enabled: false, Status: statusRunning}}, nil); len(got) != 0 {
		t.Errorf("a disabled server alone should not be counted healthy, got %+v", got)
	}
}
