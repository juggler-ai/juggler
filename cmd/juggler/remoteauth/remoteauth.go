//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package remoteauth says who a caller from off this machine is. Every request
// that reaches a machine server from elsewhere — over the LAN, through a reverse
// proxy on this machine, through a tunnel — is resolved to a Caller: the
// principal it acts as and the credential that proved it. A request no checker
// recognises has no caller, and the machine server lets it in only as far as
// pairing.
//
// The machine server holds a list of checkers. Each recognises one kind of
// credential on a request and says who the caller is, or passes: paired
// devices, then the owner's Tailscale login. A checker never makes a caller
// local: what is tied to how a caller arrived — the engine
// slot, the exposure switches, settings, shutdown — stays tied to it, whoever
// the checker says the caller is.
package remoteauth

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"juggler/cmd/juggler/tunnel"
)

// PrincipalKind is what sort of principal a caller acts as.
type PrincipalKind string

const (
	// Owner is the machine's owner: whoever runs Juggler here, reaching it
	// from another of their own devices.
	Owner PrincipalKind = "owner"
	// Guest is someone the owner let in with less than the owner's access.
	Guest PrincipalKind = "guest"
	// Account is a principal a signed-in account names.
	Account PrincipalKind = "account"
)

// Principal is who a caller acts as. Its ID is stable: the owner's is the
// machine's, kept with its paired devices.
type Principal struct {
	ID          string        `json:"id"`
	Kind        PrincipalKind `json:"kind"`
	DisplayName string        `json:"name,omitempty"`
}

// CredentialKind is what sort of credential proved a caller.
type CredentialKind string

const (
	// Device is a paired device's own credential.
	Device CredentialKind = "device"
	// Tailscale is the owner's Tailscale login, as `tailscale serve` names it.
	Tailscale CredentialKind = "tailscale"
	// AccountSession is a signed-in account's token.
	AccountSession CredentialKind = "account-session"
	// Network is a caller let in as the owner, without pairing, for being on
	// the machine's own network while its owner has opened LAN access to it.
	Network CredentialKind = "network"
)

// Credential is what proved a caller: the thing that can be revoked, and what
// last-seen times and open connections are kept under.
type Credential struct {
	ID   string         `json:"id"`
	Kind CredentialKind `json:"kind"`
	Name string         `json:"name,omitempty"`
}

// Caller is a recognised caller from off this machine.
type Caller struct {
	Principal  Principal  `json:"principal"`
	Credential Credential `json:"credential"`
}

// Valid reports whether the caller names a principal and a credential, each
// with an id and a kind. A checker that recognises a request with anything
// less has failed, and the request is refused.
func (c Caller) Valid() bool {
	return c.Principal.ID != "" && c.Principal.Kind != "" && c.Credential.ID != "" && c.Credential.Kind != ""
}

// Name is how the caller is shown: its credential's name, else its principal's.
func (c Caller) Name() string {
	if c.Credential.Name != "" {
		return c.Credential.Name
	}
	return c.Principal.DisplayName
}

// Viewer is how a page names the remote caller it was loaded by, so it can
// show that caller its own row: the credential's kind, its id and its name.
type Viewer struct {
	Kind CredentialKind `json:"kind"`
	ID   string         `json:"id"`
	Name string         `json:"name"`
}

// Viewer is c as a page names it.
func (c Caller) Viewer() *Viewer {
	return &Viewer{Kind: c.Credential.Kind, ID: c.Credential.ID, Name: c.Name()}
}

// Checker recognises one kind of credential on a request from off this
// machine. Check answers the caller and true for a credential it recognises
// and accepts, false for a request that carries none of its kind, and an error
// for one that carries its kind but is not good — forged, revoked, expired. An
// error refuses the request: no later checker is asked. Check is called on
// many goroutines at once.
type Checker interface {
	Check(r *http.Request) (Caller, bool, error)
}

// ErrRefused wraps every error Resolve returns: the request carried a
// credential that a checker refused.
var ErrRefused = errors.New("credential refused")

// Resolve asks each checker in turn about r, and answers the first that
// recognises its credential: its caller, or the error it refused with. A
// checker that answers a caller that is not Valid has refused it too. No
// checker recognising r answers false and no error.
func Resolve(r *http.Request, checkers []Checker) (Caller, bool, error) {
	for _, c := range checkers {
		caller, ok, err := c.Check(r)
		if err != nil {
			return Caller{}, false, fmt.Errorf("%w: %w", ErrRefused, err)
		}
		if !ok {
			continue
		}
		if !caller.Valid() {
			return Caller{}, false, fmt.Errorf("%w: a checker recognised the request without naming its caller", ErrRefused)
		}
		return caller, true, nil
	}
	return Caller{}, false, nil
}

// Forwarded is what a machine server tells a session child about a remote
// caller, as JSON in ingress.UserHeader beside the child's ingress secret:
// who its transport says it is (the CallerIdentity a tunnel's offer carried,
// for display) and the caller a checker recognised. The child believes it
// only with the secret.
type Forwarded struct {
	tunnel.CallerIdentity
	Caller *Caller `json:"caller,omitempty"`
}

// IsZero reports whether f says nothing about the caller.
func (f Forwarded) IsZero() bool { return f.CallerIdentity.IsZero() && f.Caller == nil }

// callerKey carries a request's Caller on its context.
type callerKey struct{}

// WithCaller returns r carrying c as its caller.
func WithCaller(r *http.Request, c Caller) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), callerKey{}, c))
}

// CallerOf returns the caller r carries (WithCaller), if it carries one.
func CallerOf(r *http.Request) (Caller, bool) {
	c, ok := r.Context().Value(callerKey{}).(Caller)
	return c, ok
}
