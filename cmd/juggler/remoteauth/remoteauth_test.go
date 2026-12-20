//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package remoteauth

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

// checkerFunc is a Checker as a function.
type checkerFunc func(r *http.Request) (Caller, bool, error)

func (f checkerFunc) Check(r *http.Request) (Caller, bool, error) { return f(r) }

func owner(cred string) Caller {
	return Caller{Principal: Principal{ID: "owner-1", Kind: Owner}, Credential: Credential{ID: cred, Kind: Device, Name: cred}}
}

// bearer recognises "Bearer <token>" for exactly its token, refuses any other
// token with its prefix, and passes on everything else.
func bearer(prefix, token string, asked *int) Checker {
	return checkerFunc(func(r *http.Request) (Caller, bool, error) {
		*asked++
		got := r.Header.Get("Authorization")
		switch {
		case got == "Bearer "+token:
			return owner(token), true, nil
		case len(got) > len("Bearer "+prefix) && got[:len("Bearer "+prefix)] == "Bearer "+prefix:
			return Caller{}, false, errors.New("unknown token")
		}
		return Caller{}, false, nil
	})
}

func withAuth(v string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	if v != "" {
		r.Header.Set("Authorization", v)
	}
	return r
}

// TestResolveAsksInOrderAndTheFirstToRecogniseDecides: checkers are asked in
// order; the first that recognises the credential names the caller, and none
// after it is asked; a request none recognises has no caller.
func TestResolveAsksInOrderAndTheFirstToRecogniseDecides(t *testing.T) {
	var a, b int
	checkers := []Checker{bearer("aa_", "aa_1", &a), bearer("bb_", "bb_1", &b)}

	c, ok, err := Resolve(withAuth("Bearer aa_1"), checkers)
	if !ok || err != nil || c.Credential.ID != "aa_1" || a != 1 || b != 0 {
		t.Errorf("the first checker's token: %+v %v %v, asked %d/%d; want aa_1, the second never asked", c, ok, err, a, b)
	}
	a, b = 0, 0
	c, ok, err = Resolve(withAuth("Bearer bb_1"), checkers)
	if !ok || err != nil || c.Credential.ID != "bb_1" || a != 1 || b != 1 {
		t.Errorf("the second checker's token: %+v %v %v, asked %d/%d; want bb_1", c, ok, err, a, b)
	}
	if _, ok, err := Resolve(withAuth(""), checkers); ok || err != nil {
		t.Errorf("no credential: %v %v; want no caller and no error", ok, err)
	}
	if _, ok, err := Resolve(withAuth("Bearer bb_1"), nil); ok || err != nil {
		t.Errorf("no checkers: %v %v; want no caller and no error", ok, err)
	}
}

// TestACheckerThatNamesNoOneRefuses: recognising a request without naming a
// principal and a credential is a checker's failure, which refuses rather than
// admitting a caller no one can list or revoke.
func TestACheckerThatNamesNoOneRefuses(t *testing.T) {
	for name, c := range map[string]Caller{
		"nothing":           {},
		"no credential":     {Principal: Principal{ID: "o", Kind: Owner}},
		"no principal":      {Credential: Credential{ID: "d", Kind: Device}},
		"no principal kind": {Principal: Principal{ID: "o"}, Credential: Credential{ID: "d", Kind: Device}},
	} {
		blank := checkerFunc(func(*http.Request) (Caller, bool, error) { return c, true, nil })
		if _, ok, err := Resolve(withAuth(""), []Checker{blank}); ok || !errors.Is(err, ErrRefused) {
			t.Errorf("%s: %v %v; want refused", name, ok, err)
		}
	}
}

// TestARequestCarriesItsCaller: a caller put on a request is read back from it,
// and a request given none carries none.
func TestARequestCarriesItsCaller(t *testing.T) {
	r := withAuth("")
	if _, ok := CallerOf(r); ok {
		t.Error("a fresh request carries a caller")
	}
	if c, ok := CallerOf(WithCaller(r, owner("d1"))); !ok || c != owner("d1") {
		t.Errorf("CallerOf: %+v %v; want d1", c, ok)
	}
}
