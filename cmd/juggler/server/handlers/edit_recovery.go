//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"encoding/json"
	"net/http"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
)

// maxRecoveredFileBytes is the write op's ceiling on a file's content
// (writeFileParams), which is as large as an editor's document can be saved.
const maxRecoveredFileBytes = 10 << 20

// maxRecoveryBody holds a record of two documents of that size (the work, and
// the text it was based on) and the rest of its fields.
const maxRecoveryBody = 2*maxRecoveredFileBytes + 64<<10

// EditRecoveryAPI serves /api/edit-recovery: the copy of a file's unsaved
// editor work kept while it is unsaved, so that work outlives the page holding
// it (core.EditRecoveryRecord). A page can go without asking — reloaded on a
// server restart, killed at a system shutdown, or a board torn down in another
// window — and the next editor of that file finds the work here.
//
// Any viewer may write one, remote ones included: they edit files through the
// same write op.
type EditRecoveryAPI struct {
	pathProvider func() string
}

// NewEditRecoveryAPI creates an EditRecoveryAPI. pathProvider returns the
// project path.
func NewEditRecoveryAPI(pathProvider func() string) *EditRecoveryAPI {
	return &EditRecoveryAPI{pathProvider: pathProvider}
}

// project returns the project a request's record belongs to, writing the error
// itself and reporting "" when the request names no file or no project is open.
func (api *EditRecoveryAPI) project(w http.ResponseWriter, r *http.Request, path string) string {
	if path == "" {
		WriteMessageError(w, r, http.StatusBadRequest, msg.New("path is required"))
		return ""
	}
	project := api.pathProvider()
	if project == "" {
		WriteMessageError(w, r, http.StatusNotFound, msg.New("no project loaded"))
	}
	return project
}

// HandleGet serves GET /api/edit-recovery?path=…: the file's record, or
// {"record": null} when there is no unsaved work for it.
func (api *EditRecoveryAPI) HandleGet(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	project := api.project(w, r, path)
	if project == "" {
		return
	}
	record, err := core.LoadEditRecovery(project, path)
	if err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("couldn't read the recovered edits: {error}", "error", err.Error()))
		return
	}
	WriteJSON(w, r, 0, map[string]any{"record": record})
}

// HandlePut serves PUT /api/edit-recovery: keep the record in the body,
// replacing any the file had.
func (api *EditRecoveryAPI) HandlePut(w http.ResponseWriter, r *http.Request) {
	var record core.EditRecoveryRecord
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRecoveryBody)).Decode(&record); err != nil {
		WriteMessageError(w, r, http.StatusBadRequest, msg.New("invalid recovery record: {error}", "error", err.Error()))
		return
	}
	if len(record.Text) > maxRecoveredFileBytes || len(record.Saved) > maxRecoveredFileBytes {
		WriteMessageError(w, r, http.StatusRequestEntityTooLarge, msg.New("the document is too large to keep a copy of"))
		return
	}
	project := api.project(w, r, record.Path)
	if project == "" {
		return
	}
	updatedAt, err := core.SaveEditRecovery(project, record)
	if err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("couldn't keep the unsaved edits: {error}", "error", err.Error()))
		return
	}
	WriteJSON(w, r, 0, map[string]any{"updatedAt": updatedAt})
}

// HandleDelete serves DELETE /api/edit-recovery?path=…: the work was saved or
// discarded, so there is nothing left to recover. Deleting a record that is
// not there succeeds.
func (api *EditRecoveryAPI) HandleDelete(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	project := api.project(w, r, path)
	if project == "" {
		return
	}
	if err := core.DiscardEditRecovery(project, path); err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("couldn't remove the recovered edits: {error}", "error", err.Error()))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
