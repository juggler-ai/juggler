//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"juggler/internal/jlog"
)

// snapshot is what is kept of a terminal across a restart: two files in the
// registry's folder, <id>.json for this and <id>.scrollback for what it
// printed, so the scrollback is written as the bytes it was.
type snapshot struct {
	Profile string   `json:"profile"`
	Cwd     string   `json:"cwd"`
	Cols    int      `json:"cols"`
	Rows    int      `json:"rows"`
	Typed   []string `json:"typed,omitempty"`
	SavedAt string   `json:"savedAt"`

	Scrollback []byte `json:"-"`
}

const (
	metaExt       = ".json"
	scrollbackExt = ".scrollback"
)

// saveSnapshot writes a terminal's snapshot. One save of a terminal runs at a
// time: a shell exiting saves as a shutdown or the save loop may, and two
// writing its files at once fail on Windows.
func (r *Registry) saveSnapshot(t *Terminal) {
	if r.cfg.Dir == "" {
		return
	}
	t.saving.Lock()
	defer t.saving.Unlock()
	t.mu.Lock()
	pid := 0
	if t.proc != nil {
		pid = t.proc.Pid()
	}
	snap := snapshot{
		Profile: t.profile.ID, Cwd: t.cwd, Cols: t.cols, Rows: t.rows,
		Typed: append([]string{}, t.typed...), SavedAt: time.Now().UTC().Format(time.RFC3339),
	}
	// The history an earlier session left, then this one's, ending in a
	// terminal back in its starting modes so the next shell starts clean.
	all := make([]byte, 0, len(t.history)+len(t.ring)+len(resetModes)+2)
	all = append(all, t.history...)
	all = append(all, t.ring...)
	t.mu.Unlock()

	// Asking the system where the shell is can be slow; done without the lock.
	if dir := processDir(pid); dir != "" {
		snap.Cwd = dir
	}
	all = trimToLine(all, snapshotBytes)
	all = append(all, resetModes+"\r\n"...)
	snap.Scrollback = all

	if err := os.MkdirAll(r.cfg.Dir, 0o700); err != nil {
		jlog.Error("[Terminal] Cannot keep terminal %s: %v", t.id, err)
		return
	}
	meta, err := json.Marshal(snap)
	if err != nil {
		return
	}
	if err := writeAtomic(filepath.Join(r.cfg.Dir, t.id+scrollbackExt), snap.Scrollback); err != nil {
		jlog.Error("[Terminal] Cannot keep terminal %s: %v", t.id, err)
		return
	}
	if err := writeAtomic(filepath.Join(r.cfg.Dir, t.id+metaExt), meta); err != nil {
		jlog.Error("[Terminal] Cannot keep terminal %s: %v", t.id, err)
	}
}

// loadSnapshot reads a terminal's snapshot, if it has one.
func (r *Registry) loadSnapshot(id string) (snapshot, bool) {
	if r.cfg.Dir == "" {
		return snapshot{}, false
	}
	meta, err := os.ReadFile(filepath.Join(r.cfg.Dir, id+metaExt))
	if err != nil {
		return snapshot{}, false
	}
	var snap snapshot
	if err := json.Unmarshal(meta, &snap); err != nil {
		jlog.Error("[Terminal] Ignoring the unreadable snapshot of %s: %v", id, err)
		return snapshot{}, false
	}
	snap.Scrollback, _ = os.ReadFile(filepath.Join(r.cfg.Dir, id+scrollbackExt))
	return snap, true
}

// removeSnapshot deletes a terminal's snapshot.
func (r *Registry) removeSnapshot(id string) {
	if r.cfg.Dir == "" {
		return
	}
	_ = os.Remove(filepath.Join(r.cfg.Dir, id+metaExt))
	_ = os.Remove(filepath.Join(r.cfg.Dir, id+scrollbackExt))
}

// snapshotIDs is the id of every snapshot on disk.
func (r *Registry) snapshotIDs() []string {
	if r.cfg.Dir == "" {
		return nil
	}
	entries, err := os.ReadDir(r.cfg.Dir)
	if err != nil {
		return nil
	}
	var ids []string
	for _, e := range entries {
		if id, ok := strings.CutSuffix(e.Name(), metaExt); ok && ValidID(id) {
			ids = append(ids, id)
		}
	}
	return ids
}

// writeAtomic replaces path with data, so a crash mid-write leaves the old file.
func writeAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
