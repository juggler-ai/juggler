//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package remoteauth

import (
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"errors"
)

// A machine server proves its machine id to a client about to send it a
// credential: the id names a machine anyone can claim (GET /api/version is
// open), so a client that keeps a credential per machine id (the desktop
// app) sends it only to a server that answers a fresh nonce with a signature
// by the key whose certificate's SHA-256 is that id. The proof is bound to
// the nonce and to the address the client dialled, so a host cannot hand on
// another's proof, or an old one.

// MachineProof is a server's proof of its machine id (POST /api/pair/prove):
// its identity certificate (DER) and an ECDSA signature by that certificate's
// key over ProofMessage.
type MachineProof struct {
	Certificate []byte `json:"certificate"`
	Signature   []byte `json:"signature"`
}

// MinProofNonce is the shortest nonce a server signs, in characters: enough
// that one a client makes afresh (NewProofNonce) is never one asked before.
const MinProofNonce = 22

// proofContext begins every message signed: what the signature is for, so it
// can be taken for nothing else the key signs.
const proofContext = "juggler machine proof v1\n"

// NewProofNonce is a fresh nonce: 32 random bytes, base64url.
func NewProofNonce() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic("remoteauth: crypto/rand failed: " + err.Error())
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// ProofMessage is what a server signs to prove its id at host (the Host it
// was reached as, host and port) on nonce.
func ProofMessage(host, nonce string) []byte {
	return []byte(proofContext + host + "\n" + nonce)
}

// The ways a proof fails.
var (
	ErrProofOtherMachine = errors.New("the server's certificate is not the machine's it claims to be")
	ErrProofSignature    = errors.New("the server's signature does not verify")
)

// VerifyMachineProof checks p proves the machine id machineID (base64url of a
// certificate's SHA-256, as GET /api/version names it) to a client that asked
// at host with nonce.
func VerifyMachineProof(machineID, host, nonce string, p MachineProof) error {
	sum := sha256.Sum256(p.Certificate)
	if base64.RawURLEncoding.EncodeToString(sum[:]) != machineID {
		return ErrProofOtherMachine
	}
	cert, err := x509.ParseCertificate(p.Certificate)
	if err != nil {
		return err
	}
	key, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok {
		return ErrProofSignature
	}
	digest := sha256.Sum256(ProofMessage(host, nonce))
	if !ecdsa.VerifyASN1(key, digest[:], p.Signature) {
		return ErrProofSignature
	}
	return nil
}
