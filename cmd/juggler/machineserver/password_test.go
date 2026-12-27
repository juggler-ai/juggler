//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"juggler/cmd/juggler/remoteauth"
	"juggler/web"
)

// passwordServer is pairingServer with the password kept in a folder of the
// test's own.
func passwordServer(t *testing.T) (*Server, http.Handler, *testClock) {
	t.Helper()
	s, h, clock := pairingServer(t)
	s.passwordPath = filepath.Join(t.TempDir(), passwordFileName)
	return s, h, clock
}

// setPasswordHere sets the pairing password from this machine.
func setPasswordHere(t *testing.T, h http.Handler, password string, removeOld bool) map[string]any {
	t.Helper()
	rec := call(h, "", "PUT", "/api/server/pairing/password", fmt.Sprintf(`{"password":%q,"removeOld":%t}`, password, removeOld), true, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("set password: %d %s", rec.Code, rec.Body)
	}
	var got map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	return got
}

// passwordTry is one run of steps 1 and 2 from addr with password: the
// prover, the exchange, and step 2's status.
type passwordTry struct {
	prover   *remoteauth.PasswordProver
	exchange string
	shareV   []byte
	confirmV []byte
	status   int
	body     string
}

// tryPassword runs steps 1 and 2 from addr. A step 1 that is refused ends the
// try there, with its status.
func tryPassword(t *testing.T, h http.Handler, addr, password string) passwordTry {
	t.Helper()
	rec := call(h, addr, "POST", "/api/pair/password", `{}`, false, nil)
	if rec.Code != http.StatusOK {
		return passwordTry{status: rec.Code, body: rec.Body.String()}
	}
	var opened passwordOpened
	if err := json.Unmarshal(rec.Body.Bytes(), &opened); err != nil {
		t.Fatal(err)
	}
	w0, w1, err := remoteauth.PasswordScalars(password, opened.Salt, opened.Iterations)
	if err != nil {
		t.Fatal(err)
	}
	prover, shareP, err := remoteauth.NewPasswordProver(remoteauth.PasswordContext(testMachineID), w0, w1)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"exchange": opened.Exchange, "shareP": shareP})
	rec = call(h, addr, "POST", "/api/pair/password", string(body), false, nil)
	try := passwordTry{prover: prover, exchange: opened.Exchange, status: rec.Code, body: rec.Body.String()}
	if rec.Code == http.StatusOK {
		var answered passwordAnswered
		if err := json.Unmarshal(rec.Body.Bytes(), &answered); err != nil {
			t.Fatal(err)
		}
		try.shareV, try.confirmV = answered.ShareV, answered.ConfirmV
	}
	return try
}

// finish is step 3: the prover's check of the server, then the redemption.
// It answers the redemption, or nil when the prover found the password wrong.
func (p passwordTry) finish(t *testing.T, h http.Handler, addr string) (int, string, string) {
	t.Helper()
	confirmP, err := p.prover.Finish(p.shareV, p.confirmV)
	if errors.Is(err, remoteauth.ErrWrongPassword) {
		return 0, "", ""
	}
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"exchange": p.exchange, "confirmP": confirmP, "next": "/p/abc/"})
	rec := call(h, addr, "POST", "/api/pair", string(body), false, http.Header{returnCredentialHeader: {"1"}})
	return rec.Code, rec.Body.String(), rec.Header().Get(credentialHeader)
}

// TestPasswordPairsADevice: a device that knows the password pairs with it
// and gets a credential of its own, recorded as paired by password and going
// on to the next it asked for; one with the wrong password learns so from the
// server's confirmation and is never paired; an exchange is spent by its
// redemption; and the password is advertised in /api/version and on the
// pairing page, never set from off this machine.
func TestPasswordPairsADevice(t *testing.T) {
	s, h, _ := passwordServer(t)
	if rec := call(h, lanPhone, "POST", "/api/pair/password", `{}`, false, nil); rec.Code != http.StatusConflict {
		t.Fatalf("with no password set, step 1 = %d %s, want 409", rec.Code, rec.Body)
	}
	if rec := call(h, lanPhone, "PUT", "/api/server/pairing/password", `{"password":"correct horse"}`, false, nil); rec.Code == http.StatusOK || s.passwordSet() {
		t.Fatalf("a LAN caller set the password: %d", rec.Code)
	}
	if rec := call(h, "", "PUT", "/api/server/pairing/password", `{"password":"short"}`, true, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("a 5-character password was taken: %d", rec.Code)
	}
	setPasswordHere(t, h, "correct horse", false)
	if rec := call(h, lanPhone, "GET", "/api/version", "", false, nil); !strings.Contains(rec.Body.String(), `"pairingPassword":true`) {
		t.Fatalf("/api/version does not advertise the password: %s", rec.Body)
	}
	// The pairing page asks for it, and names the machine the exchange is
	// for (passwordContext) however it was reached, not only at a LAN IP.
	s.assets = web.Files
	if rec := call(h, lanPhone, "GET", "/pair", "", false, pageLoad); rec.Code != http.StatusOK ||
		!strings.Contains(rec.Body.String(), `"password":true`) || !strings.Contains(rec.Body.String(), `"machineId":"`+testMachineID+`"`) {
		t.Fatalf("the pairing page: %d; want the password and the machine id in its config:\n%s", rec.Code, rec.Body)
	}

	wrong := tryPassword(t, h, lanLaptop, "wrong horse")
	if wrong.status != http.StatusOK {
		t.Fatalf("a wrong guess was refused before it was answered: %d %s", wrong.status, wrong.body)
	}
	if code, _, _ := wrong.finish(t, h, lanLaptop); code != 0 {
		t.Fatalf("the prover took the wrong password for right: redemption %d", code)
	}
	// A caller that redeems regardless, with a confirmation it made up, is
	// refused.
	body, _ := json.Marshal(map[string]any{"exchange": wrong.exchange, "confirmP": make([]byte, 32)})
	if rec := call(h, lanLaptop, "POST", "/api/pair", string(body), false, nil); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"error":"bad-password"`) {
		t.Fatalf("a made-up confirmation: %d %s", rec.Code, rec.Body)
	}

	right := tryPassword(t, h, lanPhone, "correct horse")
	code, answer, cred := right.finish(t, h, lanPhone)
	if code != http.StatusCreated || cred == "" || !strings.Contains(answer, `"next":"/p/abc/"`) {
		t.Fatalf("the right password: %d %s, credential %q", code, answer, cred)
	}
	rec, ok, err := s.devices.check(cred)
	if err != nil || !ok || rec.PairedBy != pairedByPassword {
		t.Fatalf("the device paired: %+v %v %v", rec, ok, err)
	}
	if code, _, _ := right.finish(t, h, lanPhone); code != http.StatusBadRequest {
		t.Fatalf("an exchange redeemed twice: %d", code)
	}
}

// TestPasswordGuessesAreLimited: a caller has passwordTriesPerCaller guesses in
// passwordTriesPerCallerSpan, and all callers passwordTriesOverall an hour;
// every IPv6 address in one /64 is one caller; a right guess takes its own
// back. After passwordBreakerTries that paired nothing, password pairing
// pauses, across a restart, until it is resumed on this machine, while a code
// still pairs.
func TestPasswordGuessesAreLimited(t *testing.T) {
	s, h, clock := passwordServer(t)
	setPasswordHere(t, h, "correct horse", false)

	for i := range passwordTriesPerCaller {
		if got := tryPassword(t, h, lanLaptop, "wrong horse"); got.status != http.StatusOK {
			t.Fatalf("guess %d from one caller: %d", i+1, got.status)
		}
	}
	if got := tryPassword(t, h, lanLaptop, "wrong horse"); got.status != http.StatusTooManyRequests {
		t.Fatalf("guess %d from one caller = %d, want 429", passwordTriesPerCaller+1, got.status)
	}
	for i := range passwordTriesPerCaller {
		if got := tryPassword(t, h, fmt.Sprintf("[2001:db8:1:2::%x]:5000", i+1), "wrong horse"); got.status != http.StatusOK {
			t.Fatalf("guess %d from one /64: %d", i+1, got.status)
		}
	}
	if got := tryPassword(t, h, "[2001:db8:1:2::ff]:5000", "wrong horse"); got.status != http.StatusTooManyRequests {
		t.Fatalf("another address in the same /64 guessed again: %d", got.status)
	}
	// A right guess, which pairs, is not counted against its caller.
	right := tryPassword(t, h, lanPhone, "correct horse")
	if code, _, _ := right.finish(t, h, lanPhone); code != http.StatusCreated {
		t.Fatalf("the right password: %d", code)
	}
	for i := 0; i < passwordTriesOverall-2*passwordTriesPerCaller; i++ {
		if got := tryPassword(t, h, fmt.Sprintf("10.0.1.%d:5000", i+1), "wrong horse"); got.status != http.StatusOK {
			t.Fatalf("guess %d overall: %d", 2*passwordTriesPerCaller+i+1, got.status)
		}
	}
	if got := tryPassword(t, h, "10.0.2.1:5000", "wrong horse"); got.status != http.StatusTooManyRequests {
		t.Fatalf("guess %d overall = %d, want 429", passwordTriesOverall+1, got.status)
	}
	clock.advance(passwordTriesOverallSpan)
	if got := tryPassword(t, h, "10.0.2.1:5000", "wrong horse"); got.status != http.StatusOK {
		t.Fatalf("an hour on, a guess: %d", got.status)
	}

	// Run the tally up to the breaker, an hour at a time.
	for tries := passwordTriesOverall - 2*passwordTriesPerCaller + 1; tries < passwordBreakerTries; {
		clock.advance(passwordTriesOverallSpan)
		for i := 0; i < passwordTriesOverall && tries < passwordBreakerTries; i++ {
			if got := tryPassword(t, h, fmt.Sprintf("10.0.3.%d:5000", i+1), "wrong horse"); got.status != http.StatusOK {
				t.Fatalf("guess %d toward the breaker: %d %s", tries+1, got.status, got.body)
			}
			tries++
		}
	}
	clock.advance(passwordTriesOverallSpan)
	if got := tryPassword(t, h, lanPhone, "correct horse"); got.status != http.StatusForbidden {
		t.Fatalf("after %d tries, even the right password: %d, want 403", passwordBreakerTries, got.status)
	}

	// A restart remembers the pause; the status names it.
	s.password, s.passwordOnce = nil, sync.Once{}
	if got := tryPassword(t, h, lanPhone, "correct horse"); got.status != http.StatusForbidden {
		t.Fatalf("after a restart, the pause was forgotten: %d", got.status)
	}
	if st := s.passwordStatus(); !st.Paused || st.Tries != passwordBreakerTries || st.From == "" {
		t.Fatalf("status while paused: %+v", st)
	}
	phone := pairDevice(t, h, lanPhone)

	if rec := call(h, lanPhone, "POST", "/api/server/pairing/password/resume", "", false, http.Header{"Authorization": {"Bearer " + phone}}); rec.Code != http.StatusForbidden {
		t.Fatalf("a LAN caller resumed password pairing: %d", rec.Code)
	}
	if rec := call(h, "", "POST", "/api/server/pairing/password/resume", "", true, nil); rec.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", rec.Code, rec.Body)
	}
	right = tryPassword(t, h, lanPhone, "correct horse")
	if code, _, _ := right.finish(t, h, lanPhone); code != http.StatusCreated {
		t.Fatalf("resumed, the right password: %d", code)
	}
}

// TestBrokenPasswordFileRefuses: a pairing.json that cannot be read refuses
// password pairing, is never written over, and says so in the status.
func TestBrokenPasswordFileRefuses(t *testing.T) {
	s, h, _ := passwordServer(t)
	if err := os.WriteFile(s.passwordPath, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := tryPassword(t, h, lanPhone, "correct horse"); got.status != http.StatusServiceUnavailable {
		t.Fatalf("step 1 with a broken file: %d", got.status)
	}
	if rec := call(h, "", "PUT", "/api/server/pairing/password", `{"password":"correct horse"}`, true, nil); rec.Code != http.StatusInternalServerError {
		t.Fatalf("setting over a broken file: %d", rec.Code)
	}
	if data, _ := os.ReadFile(s.passwordPath); string(data) != "{not json" {
		t.Fatalf("the broken file was written over: %q", data)
	}
	if st := s.passwordStatus(); !st.Broken || st.Set {
		t.Fatalf("status: %+v", st)
	}
}

// TestChangingThePasswordRemovesOldDevicesOnlyWhenAsked: a new password leaves
// the devices paired with the old one unless removeOld asks, which removes
// those alone; an exchange opened under the old password is spent.
func TestChangingThePasswordRemovesOldDevicesOnlyWhenAsked(t *testing.T) {
	s, h, _ := passwordServer(t)
	setPasswordHere(t, h, "correct horse", false)
	right := tryPassword(t, h, lanPhone, "correct horse")
	if code, _, _ := right.finish(t, h, lanPhone); code != http.StatusCreated {
		t.Fatalf("pair by password: %d", code)
	}
	byCode := pairDevice(t, h, lanLaptop)
	pending := tryPassword(t, h, "192.168.1.30:5000", "correct horse")

	if got := setPasswordHere(t, h, "battery staple", false); got["removed"] != float64(0) {
		t.Fatalf("a change without removeOld removed %v", got["removed"])
	}
	if code, _, _ := pending.finish(t, h, "192.168.1.30:5000"); code != http.StatusBadRequest {
		t.Fatalf("an exchange under the old password redeemed: %d", code)
	}
	if n := len(s.devices.list()); n != 2 {
		t.Fatalf("%d devices, want 2", n)
	}
	if got := setPasswordHere(t, h, "staple battery", true); got["removed"] != float64(1) {
		t.Fatalf("removeOld removed %v, want 1", got["removed"])
	}
	if _, ok, _ := s.devices.check(byCode); !ok || len(s.devices.list()) != 1 {
		t.Fatalf("the device paired by code went too")
	}
	if rec := call(h, "", "DELETE", "/api/server/pairing/password", "", true, nil); rec.Code != http.StatusOK || s.passwordSet() {
		t.Fatalf("clear: %d, set %v", rec.Code, s.passwordSet())
	}
}
