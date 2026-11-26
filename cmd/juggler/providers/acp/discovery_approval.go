//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"

	"juggler/internal/atomicio"
	"juggler/internal/userpaths"
)

// A repository can supply commands in its ACP config. Automatic discovery may
// run a project entry only after the user writes or explicitly probes that
// launch configuration. The marker lives outside the repository.
func discoveryFingerprint(project string, config AgentConfig) string {
	config.Enabled = nil
	data, _ := json.Marshal(struct {
		Project string
		Config  AgentConfig
	}{filepath.Clean(project), config})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func discoveryApprovalPath(project string, config AgentConfig) string {
	return filepath.Join(userpaths.ConfigDir(), "acp-discovery", discoveryFingerprint(project, config))
}

func discoveryApproved(project string, config AgentConfig) bool {
	_, err := os.Stat(discoveryApprovalPath(project, config))
	return err == nil
}

func approveDiscovery(project string, config AgentConfig) error {
	path := discoveryApprovalPath(project, config)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return atomicio.WriteFile(path, nil, 0o600)
}

// An explicit settings probe can enable discovery for an unchanged project
// entry. Unsaved options are otherwise only used in that one probe.
func approveProbedAgent(project string, config AgentConfig) (bool, error) {
	if project == "" || discoveryApproved(project, config) {
		return false, nil
	}
	stored, err := readConfigFile(projectConfigPath(project))
	if err != nil {
		return false, nil
	}
	fingerprint := discoveryFingerprint(project, config)
	for _, agent := range stored.Agents {
		if agent.IsEnabled() && discoveryFingerprint(project, agent) == fingerprint {
			err := approveDiscovery(project, config)
			return err == nil, err
		}
	}
	return false, nil
}
