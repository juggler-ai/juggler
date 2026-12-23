//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/core"
)

// binFakeWM records which conversations were removed and re-admitted.
type binFakeWM struct {
	forkFakeWM
	removed, restored []string
}

func (f *binFakeWM) Remove(id string)               { f.removed = append(f.removed, id) }
func (f *binFakeWM) ConversationRestored(id string) { f.restored = append(f.restored, id) }

// A bin stops the conversation's worker and bars another from loading before
// it moves the folder. When the move fails the conversation is still the
// session's, and the viewer puts it back — so the bar has to be lifted, or the
// conversation comes back unable to load a worker ever again.
func TestHandleBinConversation_FailedBinReadmitsTheWorker(t *testing.T) {
	mgr, err := core.NewSessionManagerForPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Shutdown()
	id, _, err := mgr.CreateConversation("Stays")
	if err != nil {
		t.Fatal(err)
	}
	dir, ok := mgr.ConvDir(id)
	if !ok {
		t.Fatalf("no folder for %s", id)
	}
	// The folder's place in the bin is taken by a non-empty folder, so the move
	// fails.
	blocker := filepath.Join(filepath.Dir(dir), "trash", filepath.Base(dir))
	if err := os.MkdirAll(filepath.Join(blocker, "x"), 0o755); err != nil {
		t.Fatal(err)
	}

	wm := &binFakeWM{}
	api := &SessionAPI{managerProvider: func() *core.SessionManager { return mgr }, workerManager: wm}
	req := httptest.NewRequest(http.MethodPost, "/api/session/conversations/"+id+"/bin", nil)
	req = mux.SetURLVars(req, map[string]string{"convId": id})
	rr := httptest.NewRecorder()
	api.HandleBinConversation(rr, req)

	if rr.Code != http.StatusInternalServerError {
		t.Fatalf("failed bin answered %d, want 500", rr.Code)
	}
	if !slices.Equal(wm.removed, []string{id}) {
		t.Fatalf("removed = %v, want [%s]", wm.removed, id)
	}
	if !slices.Equal(wm.restored, []string{id}) {
		t.Fatalf("re-admitted = %v after a failed bin, want [%s]", wm.restored, id)
	}
	if !slices.Contains(mgr.GetSession().ConversationOrder, id) {
		t.Fatalf("%s left the session after a failed bin", id)
	}
}
