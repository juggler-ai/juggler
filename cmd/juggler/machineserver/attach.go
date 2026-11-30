//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"

	"juggler/cmd/juggler/msg"
	"juggler/internal/jlog"
)

// An attachment is held two ways. The held POST /api/server/attach ends the
// moment the client's process does, however it ended. And the client beats
// (POST /api/server/attach/<id>/beat) every attachBeatEvery, which covers what
// the held request cannot see: a connection left half-open. The server checks
// every attachCheckEvery, and an attachment that has not beaten since
// attachMissLimit of its checks in a row has gone silent. A silent attachment
// whose client process is alive stands: a client the OS has starved of CPU —
// an app napped behind a dark display on a saturated machine — beats late, and
// is still the client; letting it go would shut an implicit server down under
// it, and every turn its sessions are running with it. Only a silent attachment
// whose process has exited, or that named none, is dropped: the held response
// ends, which the client sees as Done. The count is of the server's own checks,
// not of time, so a machine that sleeps misses no beats: its checks sleep with
// it.
const (
	attachBeatEvery  = 5 * time.Second
	attachCheckEvery = 5 * time.Second
	attachMissLimit  = 6
)

// attachment is one held POST /api/server/attach, as the server tracks it.
type attachment struct {
	// beaten is set by each beat and cleared by each check.
	beaten atomic.Bool
	// missed counts the checks in a row that found no beat since the last.
	missed atomic.Int32
	// pid is the client's process, as it named it when it attached; zero
	// named none.
	pid int
	// dropped closes when the server drops the attachment.
	dropped chan struct{}
	// ended closes once the attachment has ended, however it ended.
	ended    chan struct{}
	dropOnce sync.Once
	detach   func()
}

func (a *attachment) drop() {
	a.dropOnce.Do(func() {
		a.detach()
		close(a.dropped)
	})
}

// attachStatus is the line handleAttach answers with: the server's status and
// the attachment's id, which its beats name.
type attachStatus struct {
	statusResponse
	Attachment string `json:"attachment"`
}

// handleAttach holds the caller attached (see attach) for as long as it keeps
// this request open and keeps beating, so an implicit server does not exit idle
// under it. It answers 200 at once with one line of JSON (attachStatus), sent
// only once the caller is counted, and then sends nothing more. The response
// ends when the caller goes — its connection closing, however its process ended
// — when it stops beating with no live process (checkAttachments), or when the
// server's lifetime
// ends, so a held attachment never stalls the shutdown's drain. A server
// already shutting down refuses with 503, as an open does, so a client that
// caught it on its way out learns so from the answer rather than from an
// attachment that ends a moment later.
// POST /api/server/attach {"pid": the local client process id, "session": optional session id}.
// A named session is held as a viewer until the attachment ends or drops.
func (s *Server) handleAttach(w http.ResponseWriter, r *http.Request) {
	if s.callerKind(r) != "" {
		http.Error(w, "Forbidden: only local clients may attach", http.StatusForbidden)
		return
	}
	// net/http notices a caller going only once it has read the request body
	// to its end, so read it first.
	body, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<10))
	var req struct {
		PID     int    `json:"pid"`
		Session string `json:"session,omitempty"`
	}
	if len(body) > 0 {
		if err := json.Unmarshal(body, &req); err != nil {
			writeMessageError(w, http.StatusBadRequest, msg.New("invalid request body: {error}", "error", err.Error()))
			return
		}
	}
	if s.lifetime().Err() != nil {
		writeMessageError(w, http.StatusServiceUnavailable, msg.New("the machine server is shutting down"))
		return
	}
	var release func()
	if req.Session != "" {
		var ok bool
		release, ok = s.reg.holdViewer(req.Session)
		if !ok {
			sess, found := s.reg.get(req.Session)
			if !found {
				writeMessageError(w, http.StatusNotFound, msg.New("unknown session"))
			} else {
				http.Error(w, "session is not running (state: "+string(sess.State)+")", http.StatusServiceUnavailable)
			}
			return
		}
	}
	id := mintAttachmentID()
	letServerGo := s.attach()
	// Always after the attachment has left s.attachments, so no window hold
	// can be taken on it once its holds are released (handleTakeHold).
	detach := func() {
		if release != nil {
			release()
		}
		s.reg.releaseHoldsOf(id)
		letServerGo()
	}
	// Counted and recorded first, then closing read: see endIf. Recorded
	// before the read, so a relaunch's handoff (taken once closing is set)
	// finds this client among the attachments if it got past the read, and
	// it is told the server is going if it did not.
	a := &attachment{dropped: make(chan struct{}), ended: make(chan struct{}), detach: detach, pid: req.PID}
	s.attachments.Store(id, a)
	if s.closing.Load() || s.lifetime().Err() != nil {
		s.attachments.Delete(id)
		detach()
		writeMessageError(w, http.StatusServiceUnavailable, msg.New("the machine server is shutting down"))
		return
	}
	defer detach()
	defer close(a.ended)
	// Its window holds go before ended closes, so whatever waits on ended
	// finds them gone.
	defer s.reg.releaseHoldsOf(id)
	defer s.attachments.Delete(id)
	// Count the attachment before releasing the starter's hold, or a holder's
	// (holdFor), and record it before too, so a handoff sees the process as one
	// or the other. Other clients attaching do not release a process's hold.
	if s.starter > 0 && req.PID == s.starter {
		s.starterGone.Store(true)
	}
	s.releaseHolder(req.PID)
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(attachStatus{statusResponse: s.status(), Attachment: id}); err != nil {
		return
	}
	if err := http.NewResponseController(w).Flush(); err != nil {
		return
	}
	select {
	case <-r.Context().Done():
	case <-a.dropped:
	case <-s.lifetime().Done():
		// A relaunch is said, so the client can follow the server to the
		// process that replaces it (Attachment.Relaunching).
		if s.ending.relaunching() {
			if err := json.NewEncoder(w).Encode(attachEnd{Relaunching: true}); err == nil {
				_ = http.NewResponseController(w).Flush()
			}
		}
	}
}

// handleBeat records a beat for the attachment it names: 204, or 404 when the
// server holds no such attachment — it has ended, or been dropped.
// POST /api/server/attach/{id}/beat.
func (s *Server) handleBeat(w http.ResponseWriter, r *http.Request) {
	_, _ = io.Copy(io.Discard, http.MaxBytesReader(w, r.Body, 1<<10))
	v, ok := s.attachments.Load(mux.Vars(r)["id"])
	if !ok {
		writeMessageError(w, http.StatusNotFound, msg.New("unknown attachment"))
		return
	}
	v.(*attachment).beaten.Store(true)
	w.WriteHeader(http.StatusNoContent)
}

// checkAttachments is one of the server's checks: each attachment that has not
// beaten since the last one has missed it, and one that has missed
// attachMissLimit in a row has gone silent. A silent one whose client process
// is alive stands, and is logged once when it goes silent and once when it
// beats again; any other is dropped.
func (s *Server) checkAttachments() {
	s.attachments.Range(func(k, v any) bool {
		a := v.(*attachment)
		if a.beaten.Swap(false) {
			if n := a.missed.Swap(0); n >= attachMissLimit {
				jlog.Info("[machineserver] attachment %s (pid %d) beats again after %d missed checks", k, a.pid, n)
			}
			return true
		}
		n := a.missed.Add(1)
		switch {
		case n < attachMissLimit:
		case a.pid > 0 && processAlive(a.pid):
			if n == attachMissLimit {
				jlog.Info("[machineserver] attachment %s stopped beating, but its process (pid %d) is alive — keeping it", k, a.pid)
			}
		default:
			jlog.Info("[machineserver] attachment %s stopped beating and names no live process (pid %d) — dropping it", k, a.pid)
			s.attachments.Delete(k)
			a.drop()
		}
		return true
	})
}

// watchAttachments checks the attachments on each tick, until ticks closes or
// the server's lifetime ends.
func (s *Server) watchAttachments(ticks <-chan time.Time) {
	for {
		select {
		case _, ok := <-ticks:
			if !ok {
				return
			}
			s.check()
		case <-s.lifetime().Done():
			return
		}
	}
}

// mintAttachmentID returns a fresh random attachment id.
func mintAttachmentID() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		panic("machineserver.mintAttachmentID: crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// Attachment is a client's hold on the machine server (Client.Attach). While
// it stands, the server counts the client as attached and does not exit idle.
type Attachment struct {
	body io.ReadCloser
	done chan struct{}
	// relaunching is set when the server said it ended the attachment to
	// relaunch (attachEnd), before done closes.
	relaunching atomic.Bool
	// id is the server's name for it, which its beats and OpenSessionFor send.
	id string
}

// attachmentEnded returns the channel that closes as the attachment the server
// calls id ends, or nil when it holds none by that name.
func (s *Server) attachmentEnded(id string) <-chan struct{} {
	if v, ok := s.attachments.Load(id); ok {
		return v.(*attachment).ended
	}
	return nil
}

// Attach holds this client attached to the server until Close, keeping an
// implicit server from exiting idle, and beats for it while it stands. It
// returns once the server has counted the attachment. An optional session ID
// also holds that running session as a viewer; omit it for a desktop client.
func (c *Client) Attach(sessionIDs ...string) (*Attachment, error) {
	if len(sessionIDs) > 1 {
		return nil, fmt.Errorf("attach: expected at most one session ID")
	}
	var session string
	if len(sessionIDs) == 1 {
		session = sessionIDs[0]
	}
	body, _ := json.Marshal(struct {
		PID     int    `json:"pid"`
		Session string `json:"session,omitempty"`
	}{PID: cmp.Or(c.attachPID, os.Getpid()), Session: session})
	// No clock bounds any of it: the response stays open for as long as the
	// attachment stands, and the wait for the server's first answer lasts
	// while the server does — the connection dropping ends it, and so does
	// the server's process exiting (cancelIfServerExits), which also covers a
	// connection left half-open by a server that died.
	ctx, cancel := context.WithCancel(context.Background())
	answered := make(chan struct{})
	failed := func(err error) (*Attachment, error) {
		close(answered)
		cancel()
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+c.addr+"/api/server/attach", bytes.NewReader(body))
	if err != nil {
		return failed(err)
	}
	req.Header.Set(TokenHeader, c.token)
	req.Header.Set("Content-Type", "application/json")
	go c.cancelIfServerExits(answered, cancel)
	resp, err := (&http.Client{}).Do(req)
	if err != nil {
		return failed(unanswered(c.addr, err))
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		return failed(responseError(resp))
	}
	// The status line is sent once the server counts the attachment.
	br := bufio.NewReader(resp.Body)
	line, err := br.ReadBytes('\n')
	if err != nil {
		_ = resp.Body.Close()
		return failed(unanswered(c.addr, err))
	}
	var st attachStatus
	if err := json.Unmarshal(line, &st); err != nil {
		_ = resp.Body.Close()
		return failed(fmt.Errorf("attach to the Juggler server at %s: %w", c.addr, err))
	}
	close(answered)
	a := &Attachment{body: resp.Body, done: make(chan struct{}), id: st.Attachment}
	go func() {
		for {
			line, err := br.ReadBytes('\n')
			var end attachEnd
			if len(line) > 0 && json.Unmarshal(line, &end) == nil && end.Relaunching {
				a.relaunching.Store(true)
			}
			if err != nil {
				break
			}
		}
		cancel()
		close(a.done)
	}()
	go c.beat(a, st.Attachment)
	return a, nil
}

// cancelIfServerExits cancels an attach still waiting for the server's first
// answer once the server's process (c.PID) has exited, looking every
// connectPoll until answered closes. A client that knows no process (PID
// zero) leaves the wait to the connection alone.
func (c *Client) cancelIfServerExits(answered <-chan struct{}, cancel context.CancelFunc) {
	if c.PID <= 0 {
		return
	}
	tick := time.NewTicker(connectPoll)
	defer tick.Stop()
	for {
		select {
		case <-answered:
			return
		case <-tick.C:
			if !processAlive(c.PID) {
				cancel()
				return
			}
		}
	}
}

// beat posts a's beats until it ends. A server that no longer knows the
// attachment has dropped it, so a 404 ends it here too, in case the held
// response has not.
func (c *Client) beat(a *Attachment, id string) {
	every := c.beatEvery
	if every == 0 {
		every = attachBeatEvery
	}
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-a.done:
			return
		case <-tick.C:
		}
		status, err := c.send(http.MethodPost, "/attach/"+id+"/beat", nil, nil)
		switch {
		case status == http.StatusNotFound:
			_ = a.body.Close()
			return
		case err == nil && c.beaten != nil:
			c.beaten(id)
		}
	}
}

// Done closes when the attachment has ended: Close was called, or the server
// ended it — it shut down, dropped it, or the connection to it was lost.
func (a *Attachment) Done() <-chan struct{} { return a.done }

// Relaunching reports, once Done has closed, whether the server ended the
// attachment to relaunch (relaunch.go): a server will be back, from the binary
// now installed, which Client.AwaitRelaunched waits for.
func (a *Attachment) Relaunching() bool { return a.relaunching.Load() }

// Close lets the server go, and returns once the attachment has ended.
func (a *Attachment) Close() {
	_ = a.body.Close()
	<-a.done
}

// HoldProject holds the session of the project whose link key is key (its
// link is /p/<key>/) for a window of att's client that shows it: while the
// hold stands, that project's session — this one, or the next to serve the
// link — is not retired for want of a viewer, however long the window's page
// goes without a socket. It returns the hold's id, which ReleaseHold takes.
// Every hold ends with att.
func (c *Client) HoldProject(att *Attachment, key string) (hold string, err error) {
	var out struct {
		Hold string `json:"hold"`
	}
	if err := c.do(http.MethodPost, "/attach/"+att.id+"/holds", map[string]string{"key": key}, &out); err != nil {
		return "", err
	}
	return out.Hold, nil
}

// ReleaseHold lets go of hold, one of att's (HoldProject). Releasing one
// already gone — released, or ended with its attachment — does nothing.
func (c *Client) ReleaseHold(att *Attachment, hold string) error {
	return c.do(http.MethodDelete, "/attach/"+att.id+"/holds/"+hold, nil, nil)
}
