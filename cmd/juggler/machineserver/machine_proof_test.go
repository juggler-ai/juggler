//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"testing"

	"juggler/cmd/juggler/remoteauth"
	"juggler/cmd/juggler/tunnel/peer"
)

// provingServer is a pairing server whose identity is a real one, kept in a
// file of the test's own, as serve's is.
func provingServer(t *testing.T) (*Server, http.Handler) {
	t.Helper()
	s, h, _ := pairingServer(t)
	path := filepath.Join(t.TempDir(), "identity.pem")
	s.identity = func(mint bool) (string, error) { return peer.IdentityFingerprint(path, mint) }
	s.prover = func(message []byte) ([]byte, []byte, error) { return peer.SignWithIdentity(path, message) }
	if _, err := s.machineID(true); err != nil {
		t.Fatal(err)
	}
	return s, h
}

// prove asks the server behind h, as host, to prove its id on nonce, from a
// LAN caller with no credential.
func prove(t *testing.T, h http.Handler, host, nonce string) (int, remoteauth.MachineProof) {
	t.Helper()
	rec := gateCall(h, lanLaptop, host, "POST", "/api/pair/prove", fmt.Sprintf(`{"nonce":%q}`, nonce))
	var got remoteauth.MachineProof
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("prove: %s: %v", rec.Body, err)
		}
	}
	return rec.Code, got
}

// TestTheServerProvesItsMachineID: an unpaired caller asking the server to
// prove its id on a nonce gets a proof that verifies against the machine id
// /api/version names, made with the identity whose fingerprint that id is.
func TestTheServerProvesItsMachineID(t *testing.T) {
	s, h := provingServer(t)
	id, _ := s.machineID(false)
	host := "192.168.1.5:3939"
	nonce := remoteauth.NewProofNonce()
	code, proof := prove(t, h, host, nonce)
	if code != http.StatusOK {
		t.Fatalf("prove: %d", code)
	}
	if err := remoteauth.VerifyMachineProof(id, host, nonce, proof); err != nil {
		t.Errorf("the proof does not verify against %s: %v", id, err)
	}
	if err := remoteauth.VerifyMachineProof(testMachineID, host, nonce, proof); err == nil {
		t.Errorf("the proof verifies against another machine's id")
	}
	if code, _ := prove(t, h, host, "short"); code != http.StatusBadRequest {
		t.Errorf("a nonce too short to be fresh: %d; want 400", code)
	}
}

// TestAProofIsBoundToItsNonceAndHost: a proof answers one nonce at one
// address, so a host that relays another's proof, or replays an old one,
// proves nothing: it fails for any other nonce or address.
func TestAProofIsBoundToItsNonceAndHost(t *testing.T) {
	s, h := provingServer(t)
	id, _ := s.machineID(false)
	host := "192.168.1.5:3939"
	nonce := remoteauth.NewProofNonce()
	_, proof := prove(t, h, host, nonce)
	if err := remoteauth.VerifyMachineProof(id, host, remoteauth.NewProofNonce(), proof); err == nil {
		t.Errorf("the proof verifies for another nonce")
	}
	if err := remoteauth.VerifyMachineProof(id, "192.168.1.66:3939", nonce, proof); err == nil {
		t.Errorf("the proof verifies at another address")
	}
	tampered := proof
	tampered.Signature = append([]byte(nil), proof.Signature...)
	tampered.Signature[len(tampered.Signature)-1] ^= 1
	if err := remoteauth.VerifyMachineProof(id, host, nonce, tampered); err == nil {
		t.Errorf("a tampered signature verifies")
	}
}
