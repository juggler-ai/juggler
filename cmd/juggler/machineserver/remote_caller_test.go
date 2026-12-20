//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/ingress"
)

// registeredCaller is who registeredChecker, put in extraCheckers by TestMain
// as a checker beyond the core's own, says presents "Bearer reg_ok".
var registeredCaller = remoteauth.Caller{
	Principal:  remoteauth.Principal{ID: "acct-1", Kind: remoteauth.Account, DisplayName: "Registered"},
	Credential: remoteauth.Credential{ID: "sess-1", Kind: remoteauth.AccountSession, Name: "Registered session"},
}

// registeredChecker recognises "Bearer reg_ok", refuses any other "reg_"
// token, and passes on the rest.
var registeredChecker = checkerFunc(func(r *http.Request) (remoteauth.Caller, bool, error) {
	switch got := r.Header.Get("Authorization"); {
	case got == "Bearer reg_ok":
		return registeredCaller, true, nil
	case strings.HasPrefix(got, "Bearer reg_"):
		return remoteauth.Caller{}, false, errors.New("not a token this checker issued")
	}
	return remoteauth.Caller{}, false, nil
})

// checkerFunc is a remoteauth.Checker as a function.
type checkerFunc func(r *http.Request) (remoteauth.Caller, bool, error)

func (f checkerFunc) Check(r *http.Request) (remoteauth.Caller, bool, error) { return f(r) }

// countingChecker recognises every request it is asked about as caller, and
// counts the asking.
func countingChecker(caller remoteauth.Caller, asked *atomic.Int32) remoteauth.Checker {
	return checkerFunc(func(*http.Request) (remoteauth.Caller, bool, error) {
		asked.Add(1)
		return caller, true, nil
	})
}

// forwardedCaller is the caller a headerEcho child was told about, if any.
func forwardedCaller(t *testing.T, body string) *remoteauth.Caller {
	t.Helper()
	var m map[string]string
	if err := json.Unmarshal([]byte(body), &m); err != nil {
		t.Fatalf("child's echo %q: %v", body, err)
	}
	if m["user"] == "" {
		return nil
	}
	var f remoteauth.Forwarded
	if err := json.Unmarshal([]byte(m["user"]), &f); err != nil {
		t.Fatalf("forwarded user %q: %v", m["user"], err)
	}
	return f.Caller
}

// TestARegisteredCheckerAdmitsItsCallers: a checker beyond the server's own
// (extraCheckers) is asked about a remote caller, and the caller it recognises
// reaches the session, named to the child.
func TestARegisteredCheckerAdmitsItsCallers(t *testing.T) {
	s, _ := tunnelServer(t, nil)
	s.checkers = s.callerCheckers()
	headerEcho(t, s)
	s.lan.Store(true)
	remote := httptest.NewServer(asCaller("192.168.1.20:54321", s.routes()))
	defer remote.Close()

	code, body := tunnelCall(t, http.DefaultClient, "GET", remote.URL+projectLink("/p"), "", "",
		http.Header{"Authorization": {"Bearer reg_ok"}})
	if code != http.StatusOK {
		t.Fatalf("GET the session with the registered credential: %d %s", code, body)
	}
	if got := forwardedCaller(t, body); got == nil || *got != registeredCaller {
		t.Errorf("the child was told of %+v; want the registered checker's caller", got)
	}
}

// TestACheckerCannotMakeACallerLocal: a caller a checker recognises is still a
// caller from where it arrived. A LAN caller recognised as the owner is
// refused what only this machine may do, and reaches the session tagged
// remote; a local caller is never put to the checkers at all, and reaches the
// session untagged.
func TestACheckerCannotMakeACallerLocal(t *testing.T) {
	s, local := tunnelServer(t, nil)
	var asked atomic.Int32
	s.checkers = []remoteauth.Checker{countingChecker(registeredCaller, &asked)}
	headerEcho(t, s)
	s.lan.Store(true)
	remote := httptest.NewServer(asCaller("192.168.1.20:54321", s.routes()))
	defer remote.Close()
	c := http.DefaultClient

	for _, call := range []struct{ method, path, body string }{
		{"PUT", "/api/server/lan", `{"enabled":false}`},
		{"PUT", "/api/server/tunnel", `{"mode":""}`},
		{"GET", "/api/server/settings", ""},
		{"POST", "/api/server/shutdown", ""},
	} {
		if code, _ := tunnelCall(t, c, call.method, remote.URL+call.path, "", call.body, nil); code != http.StatusForbidden {
			t.Errorf("%s %s from a recognised LAN caller: %d, want 403", call.method, call.path, code)
		}
	}
	if asked.Load() == 0 {
		t.Fatal("the checker was never asked about the LAN caller")
	}
	if !s.lan.Load() || len(s.shutdownReq) != 0 {
		t.Error("a recognised LAN caller changed what only this machine may")
	}

	code, body := tunnelCall(t, c, "GET", remote.URL+projectLink("/p"), "", "", nil)
	var m map[string]string
	if err := json.Unmarshal([]byte(body), &m); code != http.StatusOK || err != nil || m["secret"] != "child-secret" || m["kind"] != ingress.KindLAN {
		t.Errorf("the session from a recognised LAN caller: %d %s; want it tagged remote, over the LAN", code, body)
	}

	asked.Store(0)
	code, body = tunnelCall(t, c, "GET", local+projectLink("/p"), "", "", nil)
	if err := json.Unmarshal([]byte(body), &m); code != http.StatusOK || err != nil || m["secret"] != "" || m["user"] != "" {
		t.Errorf("the session from this machine: %d %s; want it untagged and unnamed", code, body)
	}
	if asked.Load() != 0 {
		t.Errorf("the checker was asked about a local caller %d times; want never", asked.Load())
	}
}

// TestAForgedCredentialIsRefusedNotPassedOn: a credential a checker refuses
// refuses the request — no later checker is asked to let it in, and nothing
// reaches the session.
func TestAForgedCredentialIsRefusedNotPassedOn(t *testing.T) {
	s, _ := tunnelServer(t, nil)
	var later atomic.Int32
	s.checkers = []remoteauth.Checker{registeredChecker, countingChecker(registeredCaller, &later)}
	var reached atomic.Bool
	backend := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Store(true) }))
	defer backend.Close()
	sess, _ := s.reg.reserve("/p")
	s.reg.setRunning(sess.ID, &child{addr: strings.TrimPrefix(backend.URL, "http://"), ingressSecret: "child-secret"}, 1)
	s.lan.Store(true)
	remote := httptest.NewServer(asCaller("192.168.1.20:54321", s.routes()))
	defer remote.Close()

	for _, path := range []string{projectLink("/p"), "/api/server/sessions"} {
		code, _ := tunnelCall(t, http.DefaultClient, "GET", remote.URL+path, "", "",
			http.Header{"Authorization": {"Bearer reg_forged"}})
		if code != http.StatusUnauthorized {
			t.Errorf("GET %s with a forged credential: %d, want 401", path, code)
		}
	}
	if later.Load() != 0 {
		t.Errorf("a later checker was asked %d times about a refused credential; want never", later.Load())
	}
	if reached.Load() {
		t.Error("a request with a forged credential reached the session")
	}
}
