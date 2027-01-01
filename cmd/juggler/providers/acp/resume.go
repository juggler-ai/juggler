//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"encoding/json"
	"path/filepath"
	"runtime"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/internal/atomicio"
	"juggler/internal/jlog"
	"juggler/internal/projectpaths"
)

// An agent keeps each session's history itself, so carrying a Juggler thread
// across a restart is a matter of remembering which session it was: the
// conversation's folder holds acp_sessions.json, the session id of each of its
// threads, and the next spawn asks the agent to resume or load it (handshake).
//
// A stored session is offered back only to what made it — the same provider,
// the same agent, the same tree. The agent files a session under the directory
// it ran in, so carrying it on elsewhere would hand it a conversation about
// files that are not the ones in front of it; a conversation that moved starts
// a new session, and one that moves back finds its old one.

// sessionsFileName is the sidecar's name inside the conversation's folder.
const sessionsFileName = "acp_sessions.json"

// sessionKey is what a stored session belongs to.
type sessionKey struct {
	Provider   string `json:"provider"`
	Agent      string `json:"agent,omitempty"`
	WorkingDir string `json:"workingDir"`
}

// storedEntry is one thread's stored session.
type storedEntry struct {
	sessionKey
	SessionID string `json:"sessionId"`
}

// sessionsLock is a one-token channel serialising the sidecar's
// read-modify-write: a conversation's threads spawn concurrently.
var sessionsLock = func() chan struct{} { l := make(chan struct{}, 1); l <- struct{}{}; return l }()

// sessionsPath is the sidecar of conversation convID in the project, or ""
// when the conversation has no folder there. The project, not the tree the
// agent runs in: conversation folders are only ever the project's.
func sessionsPath(projectRoot, convID string) string {
	if projectRoot == "" || convID == "" {
		return ""
	}
	idx, err := core.ScanConvDirs(projectpaths.StateDir(projectRoot))
	if err != nil {
		return ""
	}
	folder, ok := idx.ByID[convID]
	if !ok {
		return ""
	}
	return filepath.Join(folder, sessionsFileName)
}

func readSessions(path string) map[string]storedEntry {
	out := map[string]storedEntry{}
	if data, err := atomicio.RobustReadFile(path); err == nil {
		if err := json.Unmarshal(data, &out); err != nil {
			jlog.Debug("[acp] %s: %v", path, err)
			return map[string]storedEntry{}
		}
	}
	return out
}

// storedSession is the session thread threadID of conversation convID last
// ran, when it belongs to key; else "".
func storedSession(projectRoot, convID, threadID string, key sessionKey) string {
	path := sessionsPath(projectRoot, convID)
	if path == "" {
		return ""
	}
	<-sessionsLock
	entry, ok := readSessions(path)[threadID]
	sessionsLock <- struct{}{}
	if !ok || entry.Provider != key.Provider || entry.Agent != key.Agent || !sameDir(entry.WorkingDir, key.WorkingDir) {
		return ""
	}
	return entry.SessionID
}

// storeSession records that thread threadID of conversation convID runs
// session sessionID, made as key.
func storeSession(projectRoot, convID, threadID string, key sessionKey, sessionID string) {
	path := sessionsPath(projectRoot, convID)
	if path == "" || sessionID == "" {
		return
	}
	<-sessionsLock
	defer func() { sessionsLock <- struct{}{} }()
	all := readSessions(path)
	all[threadID] = storedEntry{sessionKey: key, SessionID: sessionID}
	data, err := json.MarshalIndent(all, "", "  ")
	if err != nil {
		return
	}
	if err := atomicio.WriteFile(path, append(data, '\n'), 0o644); err != nil {
		jlog.Debug("[acp] save %s: %v", path, err)
	}
}

// sameDir reports whether two paths name one directory, allowing for the
// spellings one machine has for itself (a symlinked /var, a trailing
// separator, a Windows drive letter in either case).
func sameDir(a, b string) bool {
	if a == b {
		return true
	}
	if a == "" || b == "" {
		return false
	}
	resolve := func(p string) string {
		if real, err := filepath.EvalSymlinks(p); err == nil {
			p = real
		}
		p = filepath.Clean(p)
		if runtime.GOOS == "windows" {
			return strings.ToLower(p)
		}
		return p
	}
	return resolve(a) == resolve(b)
}
