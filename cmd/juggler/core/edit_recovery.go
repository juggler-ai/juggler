//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"juggler/internal/atomicio"
	"juggler/internal/projectpaths"
)

// The copies of unsaved editor work, kept while the work is unsaved so it
// outlives the page holding it. One record per edited file, named by a hash of
// the path the editor names the file by, in the project's local state
// (edit-recovery/<sha256>.json). The editor owns what a record means; this
// only keeps it.

// EditRecoveryRecord is one file's unsaved work.
type EditRecoveryRecord struct {
	// Path is the file, as the editor named it.
	Path string `json:"path"`
	// Text is the document.
	Text string `json:"text"`
	// Saved is the text as last read or saved, which Text is measured against.
	Saved string `json:"saved"`
	// Hash is the hash of the bytes Saved came from.
	Hash string `json:"hash"`
	// UpdatedAt is when the record was written.
	UpdatedAt time.Time `json:"updatedAt"`
}

// editRecoveryFile is where path's record lives in project.
func editRecoveryFile(project, path string) string {
	sum := sha256.Sum256([]byte(path))
	return filepath.Join(projectpaths.For(project).State, "edit-recovery", hex.EncodeToString(sum[:])+".json")
}

// LoadEditRecovery returns the record kept for path in project, or nil when
// there is none.
func LoadEditRecovery(project, path string) (*EditRecoveryRecord, error) {
	data, err := atomicio.RobustReadFile(editRecoveryFile(project, path))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var record EditRecoveryRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return nil, err
	}
	return &record, nil
}

// SaveEditRecovery keeps record for its path in project, replacing any kept
// before, whole or not at all, readable by this user only. It stamps and
// returns UpdatedAt.
func SaveEditRecovery(project string, record EditRecoveryRecord) (time.Time, error) {
	record.UpdatedAt = time.Now().UTC()
	data, err := json.Marshal(record)
	if err != nil {
		return time.Time{}, err
	}
	file := editRecoveryFile(project, record.Path)
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return time.Time{}, err
	}
	if err := atomicio.WriteFile(file, data, 0o600); err != nil {
		return time.Time{}, err
	}
	return record.UpdatedAt, nil
}

// DiscardEditRecovery forgets the record kept for path in project. Forgetting
// one that is not there succeeds.
func DiscardEditRecovery(project, path string) error {
	err := atomicio.RobustRemove(editRecoveryFile(project, path))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}
