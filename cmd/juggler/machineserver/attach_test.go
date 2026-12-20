//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"juggler/internal/hostcheck"
)

// heldAttach opens POST /api/server/attach by hand, so nothing beats for it,
// and returns its attachment id and a channel that closes when the server ends
// the attachment.
func heldAttach(t *testing.T, base string) (id string, ended <-chan struct{}) {
	t.Helper()
	return heldAttachAs(t, base, 0)
}

// heldAttachAs is heldAttach for a client that names pid as its process; zero
// names none.
func heldAttachAs(t *testing.T, base string, pid int) (id string, ended <-chan struct{}) {
	t.Helper()
	body := io.Reader(http.NoBody)
	if pid != 0 {
		body = strings.NewReader(fmt.Sprintf(`{"pid":%d}`, pid))
	}
	req, err := http.NewRequest(http.MethodPost, base+"/api/server/attach", body) //nolint:noctx // closed by the test
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(TokenHeader, testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("attach: %s", resp.Status)
	}
	br := bufio.NewReader(resp.Body)
	line, err := br.ReadBytes('\n')
	if err != nil {
		t.Fatalf("attach status line: %v", err)
	}
	var st attachStatus
	if err := json.Unmarshal(line, &st); err != nil || st.Status != "ok" || st.Attachment == "" {
		t.Fatalf("attach status line %q (%v): want the status with an attachment id", line, err)
	}
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, br)
		close(done)
	}()
	return st.Attachment, done
}

// beat posts one heartbeat for attachment id and returns the status.
func beat(t *testing.T, base, id string) int {
	t.Helper()
	return send(t, http.MethodPost, base+"/api/server/attach/"+id+"/beat", testToken, "")
}

// TestAttachmentIsDroppedAfterSixMissedChecks: an attachment that has not beaten
// since six of the server's own checks is dropped — its held response ends, the
// server stops counting it, and its id is no longer known — while one that beats
// between checks stands however many checks pass.
func TestAttachmentIsDroppedAfterSixMissedChecks(t *testing.T) {
	s := &Server{reg: newRegistry(), token: testToken}
	front := httptest.NewServer(s.routes())
	// A cleanup, not a defer: it must run after the held responses close,
	// which are cleanups registered later.
	t.Cleanup(front.Close)

	beating, _ := heldAttach(t, front.URL)
	silent, ended := heldAttach(t, front.URL)
	if got := s.attached.Load(); got != 2 {
		t.Fatalf("%d attached, want 2", got)
	}
	if code := beat(t, front.URL, "no-such-attachment"); code != http.StatusNotFound {
		t.Fatalf("beat for an unknown attachment: %d, want 404", code)
	}

	for i := 1; i < attachMissLimit; i++ {
		if code := beat(t, front.URL, beating); code != http.StatusNoContent {
			t.Fatalf("beat %d: %d, want 204", i, code)
		}
		s.checkAttachments()
	}
	select {
	case <-ended:
		t.Fatalf("the silent attachment ended after %d missed checks; want %d", attachMissLimit-1, attachMissLimit)
	default:
	}
	if got := s.attached.Load(); got != 2 {
		t.Fatalf("after %d checks: %d attached, want 2", attachMissLimit-1, got)
	}

	if code := beat(t, front.URL, beating); code != http.StatusNoContent {
		t.Fatalf("last beat: %d", code)
	}
	s.checkAttachments()
	<-ended
	waitAttached(t, s, 1)
	if code := beat(t, front.URL, silent); code != http.StatusNotFound {
		t.Fatalf("beat for the dropped attachment: %d, want 404", code)
	}
	if code := beat(t, front.URL, beating); code != http.StatusNoContent {
		t.Fatalf("beat for the beating attachment after the drop: %d, want 204", code)
	}
}

// TestASilentAttachmentStandsWhileItsClientProcessLives: an attachment whose
// client process is alive stands however many checks it misses — a client
// starved of CPU (a napped app on a saturated machine) is still the client, and
// the implicit server it alone holds stays up under it. Silent attachments whose
// process has exited, or that named none, are dropped as before.
func TestASilentAttachmentStandsWhileItsClientProcessLives(t *testing.T) {
	s := &Server{reg: newRegistry(), token: testToken, implicit: true, shutdownReq: make(chan struct{}, 1)}
	front := httptest.NewServer(s.routes())
	t.Cleanup(front.Close)

	live, liveEnded := heldAttachAs(t, front.URL, os.Getpid())
	_, deadEnded := heldAttachAs(t, front.URL, deadPID(t))
	_, unnamedEnded := heldAttach(t, front.URL)

	for range 2 * attachMissLimit {
		s.check()
	}
	<-deadEnded
	<-unnamedEnded
	waitAttached(t, s, 1)
	select {
	case <-liveEnded:
		t.Fatal("the attachment of a live client process was dropped for missing beats")
	default:
	}
	if len(s.shutdownReq) != 0 {
		t.Fatal("the implicit server shut down under a live client that had only gone quiet")
	}
	if code := beat(t, front.URL, live); code != http.StatusNoContent {
		t.Fatalf("beat after the silence: %d, want 204", code)
	}
}

// TestAClientThatStopsBeatingSeesItsAttachmentEnd: a client whose beats stop
// reaching the server, and whose process the server cannot see alive, is dropped
// and sees Done close. One that keeps beating is not dropped.
func TestAClientThatStopsBeatingSeesItsAttachmentEnd(t *testing.T) {
	s := &Server{reg: newRegistry(), token: testToken}
	front := httptest.NewServer(s.routes())
	// A cleanup, not a defer: it must run after the held responses close,
	// which are cleanups registered later.
	t.Cleanup(front.Close)
	addr := front.Listener.Addr().String()

	beats := make(chan string, 64)
	live := &Client{addr: addr, token: testToken, http: &http.Client{Timeout: 5 * time.Second},
		beatEvery: time.Millisecond, beaten: func(id string) {
			select {
			case beats <- id:
			default:
			}
		}}
	a, err := live.Attach()
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	t.Cleanup(a.Close)
	hung := &Client{addr: addr, token: testToken, http: &http.Client{Timeout: 5 * time.Second}, beatEvery: time.Hour, attachPID: deadPID(t)}
	h, err := hung.Attach()
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	t.Cleanup(h.Close)

	for range 2 * attachMissLimit {
		// Each check comes after a beat the server has answered, so the live
		// client is never seen missing one, however slowly its beats run.
		<-beats
		for len(beats) > 0 {
			<-beats
		}
		<-beats
		s.checkAttachments()
	}
	select {
	case <-h.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("the client that never beat was not told its attachment ended")
	}
	select {
	case <-a.Done():
		t.Fatal("the beating client's attachment ended")
	default:
	}
	waitAttached(t, s, 1)
}

// TestRemoteCallersCannotAttach checks both direct LAN and allowed-host
// ingress, for a caller that is paired.
func TestRemoteCallersCannotAttach(t *testing.T) {
	allowed, err := hostcheck.NewAllowList([]string{"box.tailnet.ts.net"})
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{reg: newRegistry(), token: testToken, allowedHosts: allowed}
	s.lan.Store(true)
	for _, c := range []struct{ name, addr, host string }{
		{"LAN", "192.0.2.1:1234", "localhost"},
		{"proxy", "127.0.0.1:1234", "box.tailnet.ts.net"},
	} {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://"+c.host+"/api/server/attach", nil)
			req.RemoteAddr = c.addr
			req.Header.Set(TokenHeader, testToken)
			req.Header.Set("Authorization", pairedCaller.Get("Authorization"))
			ctx, cancel := context.WithCancel(req.Context())
			cancel() // A wrongly admitted held route must not wedge this assertion.
			w := httptest.NewRecorder()
			s.routes().ServeHTTP(w, req.WithContext(ctx))
			if w.Code != http.StatusForbidden {
				t.Fatalf("attach: %d, want 403", w.Code)
			}
		})
	}
}

// TestLastDetachImmediatelyStopsImplicitServer needs no tick or idle clock.
func TestLastDetachImmediatelyStopsImplicitServer(t *testing.T) {
	s := &Server{implicit: true, shutdownReq: make(chan struct{}, 1)}
	first, last := s.attach(), s.attach()
	first()
	if len(s.shutdownReq) != 0 {
		t.Fatal("shutdown with another client attached")
	}
	last()
	if len(s.shutdownReq) != 1 {
		t.Fatal("last detach did not immediately request shutdown")
	}
	last()
	if s.attached.Load() != 0 {
		t.Fatal("repeated detach changed the count")
	}
}

// TestOnlyStarterAttachmentReleasesStartupHold proves the transfer never
// exposes an unheld server, and another client cannot consume the starter hold.
func TestOnlyStarterAttachmentReleasesStartupHold(t *testing.T) {
	s := &Server{reg: newRegistry(), token: testToken, implicit: true, starter: os.Getpid(), shutdownReq: make(chan struct{}, 1)}
	front := httptest.NewServer(s.routes())
	t.Cleanup(front.Close)
	_, otherEnded := heldAttach(t, front.URL)
	s.check()
	if s.starterGone.Load() {
		t.Fatal("another client released starter hold")
	}
	s.attachments.Range(func(_, v any) bool { v.(*attachment).drop(); return true })
	<-otherEnded
	if len(s.shutdownReq) != 0 {
		t.Fatal("other client leaving ended starter hold")
	}
	c := &Client{addr: front.Listener.Addr().String(), token: testToken}
	a, err := c.Attach()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	if !s.starterGone.Load() || s.attached.Load() != 1 || len(s.shutdownReq) != 0 {
		t.Fatal("starter attachment did not transfer its hold to the counted client")
	}
	s.check()
	a.Close()
	waitAttached(t, s, 0)
	<-s.shutdownReq
}

func TestLastDroppedAttachmentImmediatelyStopsImplicitServer(t *testing.T) {
	s := &Server{reg: newRegistry(), token: testToken, implicit: true, shutdownReq: make(chan struct{}, 1)}
	front := httptest.NewServer(s.routes())
	t.Cleanup(front.Close)
	_, ended := heldAttach(t, front.URL)
	for range attachMissLimit - 1 {
		s.check()
	}
	if len(s.shutdownReq) != 0 {
		t.Fatal("shutdown before attachment dropped")
	}
	s.check()
	if s.attached.Load() != 0 || len(s.shutdownReq) != 1 {
		t.Fatal("last drop did not synchronously release client and request shutdown")
	}
	<-ended
}

// A named attachment must never acknowledge a hold on a missing or stopped session.
func TestNamedAttachmentRefusesUnavailableSession(t *testing.T) {
	s := &Server{reg: newRegistry(), token: testToken}
	sess, _ := s.reg.reserve("/starting")
	for _, id := range []string{"missing", sess.ID} {
		req := httptest.NewRequest(http.MethodPost, "/api/server/attach", strings.NewReader(`{"session":"`+id+`"}`))
		req.RemoteAddr = "127.0.0.1:1234"
		ctx, cancel := context.WithCancel(req.Context())
		cancel()
		w := httptest.NewRecorder()
		s.handleAttach(w, req.WithContext(ctx))
		want := http.StatusServiceUnavailable
		if id == "missing" {
			want = http.StatusNotFound
		}
		if w.Code != want {
			t.Errorf("attach %q: status %d, want %d", id, w.Code, want)
		}
		if s.attached.Load() != 0 {
			t.Fatal("refused attachment counted a client")
		}
	}
}

// TestAnOpenForAWindowIsHeldWhileItsOpenerStaysAttached: an open naming the
// caller's attachment (Client.OpenSessionFor) holds the session for the
// window's first request for as long as the attachment stands, and the
// attachment ending hands it back to the grace. A plain open holds nothing.
func TestAnOpenForAWindowIsHeldWhileItsOpenerStaysAttached(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer backend.Close()
	s := &Server{reg: newRegistry(), token: testToken}
	front := httptest.NewServer(s.routes())
	defer front.Close()
	c := &Client{addr: front.Listener.Addr().String(), token: testToken, http: &http.Client{Timeout: 5 * time.Second}}

	project, err := resolveProject(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sess, _ := s.reg.reserve(project)
	stand := &child{addr: strings.TrimPrefix(backend.URL, "http://")}
	s.reg.setRunning(sess.ID, stand, 1)
	t.Cleanup(func() { s.reg.remove(sess.ID) })
	opener := func() (ch <-chan struct{}) {
		s.reg.do(func(m map[string]*sessionEntry) { ch = m[sess.ID].opener })
		return ch
	}

	if _, _, err := c.OpenSession(project); err != nil {
		t.Fatal(err)
	}
	if opener() != nil {
		t.Fatal("a plain open held the session for a window")
	}
	a, err := c.Attach()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.OpenSessionFor(project, a); err != nil {
		t.Fatal(err)
	}
	held := opener()
	if held == nil {
		t.Fatal("an open naming its attachment did not hold the session for its window")
	}
	far := time.Now().Add(100 * sessionViewerGrace)
	if s.reg.retireUnviewed(sess.ID, stand, far) {
		t.Fatal("retired while its opener was attached and its window had made no request")
	}
	a.Close()
	<-held
	if s.reg.retireUnviewed(sess.ID, stand, far) || !s.reg.retireUnviewed(sess.ID, stand, far.Add(sessionViewerGrace)) {
		t.Fatal("the opener's attachment ending did not hand the session back to the grace")
	}
}

// TestAWindowHoldKeepsAnUnviewedSessionFromRetiring: a window whose page has
// gone without a socket for longer than the grace — its timers starved behind
// other windows, or the machine asleep — still holds its project's session
// through its app's attachment (Client.HoldProject), so the session is not
// retired under it. Releasing the hold, or the attachment ending with it still
// taken, hands the session back to the grace, measured from then.
func TestAWindowHoldKeepsAnUnviewedSessionFromRetiring(t *testing.T) {
	s := &Server{reg: newRegistry(), token: testToken}
	front := httptest.NewServer(s.routes())
	defer front.Close()
	c := &Client{addr: front.Listener.Addr().String(), token: testToken, http: &http.Client{Timeout: 5 * time.Second}}

	project, err := resolveProject(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	running := func() (string, *child, string) {
		t.Helper()
		sess, _ := s.reg.reserve(project)
		stand := &child{addr: "127.0.0.1:1"}
		if !s.reg.setRunning(sess.ID, stand, 1) {
			t.Fatal("setRunning refused the reservation")
		}
		t.Cleanup(func() { s.reg.remove(sess.ID) })
		var key string
		// Its grace running from now, so only a hold keeps it past the grace.
		s.reg.do(func(m map[string]*sessionEntry) { key, m[sess.ID].unviewedSince = m[sess.ID].key, time.Now() })
		return sess.ID, stand, key
	}
	id, stand, key := running()
	far := time.Now().Add(100 * sessionViewerGrace)

	a, err := c.Attach()
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close() // before front closes, which waits for the held attach
	hold, err := c.HoldProject(a, key)
	if err != nil {
		t.Fatalf("HoldProject: %v", err)
	}
	if s.reg.retireUnviewed(id, stand, far) {
		t.Fatal("retired a session a window holds, for want of a viewer")
	}
	if err := c.ReleaseHold(a, hold); err != nil {
		t.Fatalf("ReleaseHold: %v", err)
	}
	if err := c.ReleaseHold(a, hold); err != nil {
		t.Fatalf("releasing a hold twice: %v", err)
	}
	if s.reg.retireUnviewed(id, stand, time.Now().Add(sessionViewerGrace/2)) {
		t.Fatal("retired at once on release; the grace runs from the release")
	}
	if !s.reg.retireUnviewed(id, stand, far) {
		t.Fatal("a released hold still kept the session past its grace")
	}
	s.reg.remove(id)

	// The next session to serve the link is held as well: a hold is on the
	// project, not on one session of it.
	id, stand, _ = running()
	if _, err := c.HoldProject(a, key); err != nil {
		t.Fatalf("HoldProject: %v", err)
	}
	if s.reg.retireUnviewed(id, stand, far) {
		t.Fatal("retired a held project's next session")
	}
	ended := s.attachmentEnded(a.id)
	a.Close()
	<-ended
	if !s.reg.retireUnviewed(id, stand, far) {
		t.Fatal("the attachment ending did not release the holds taken on it")
	}
	if _, err := c.HoldProject(a, key); err == nil {
		t.Fatal("an ended attachment took a hold")
	}
}
