//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package remoteauth

import (
	"bytes"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"

	"filippo.io/nistec"
	"golang.org/x/text/unicode/norm"
)

// A device pairs with a machine by password through SPAKE2+ (RFC 9383),
// ciphersuite P256-SHA256-HKDF-SHA256-HMAC-SHA256: the device (the Prover)
// shows it knows the password, and the machine (the Verifier) shows it holds
// the record made from it, without either sending anything an eavesdropper or
// a fake machine could test guesses against offline. The machine stores only
// w0 and L = w1·G, so a copy of its store is not the password either.
//
// w0 and w1 come from the password by PBKDF2-HMAC-SHA256 over the machine's
// salt and iteration count. The identities idProver and idVerifier are empty:
// the Context names the machine instead (PasswordContext), so an exchange with
// one machine is no use with another. web/machine/spake2plus.js is the
// browser's Prover; unit:spake2plus checks it against the RFC's vectors and
// against this package (TestSpake2PlusInteropFixture).

// PasswordAlg names this scheme, PBKDF2 parameters included, wherever a stored
// verifier or a pairing request says how the password is used.
const PasswordAlg = "spake2plus-p256-sha256-pbkdf2"

// ErrWrongPassword is the prover's verdict when the verifier's confirmation
// does not match: the two sides did not derive the same keys, which with a
// well-formed exchange means the password (or the machine) was not the one
// the verifier holds.
var ErrWrongPassword = errors.New("remoteauth: wrong password")

// passwordContextPrefix begins every Context: what the exchange is for.
const passwordContextPrefix = "juggler pairing password v1\n"

// PasswordContext is the SPAKE2+ Context for pairing with the machine id:
// "juggler pairing password v1\n" + machineID.
func PasswordContext(machineID string) []byte {
	return []byte(passwordContextPrefix + machineID)
}

// passwordScalarBytes is how many PBKDF2 bytes make each of w0 and w1: the
// group order's 32 bytes plus 8, so reducing mod n leaves a bias under 2^-64
// (RFC 9383 §3.2).
const passwordScalarBytes = 40

// PasswordIterationsLimit is the most PBKDF2 iterations either side derives
// with. The count is the machine's, sent to the device, so without a limit a
// broken or hostile machine could have a device hash for as long as it
// liked. web/machine/spake2plus.js keeps the same limit.
const PasswordIterationsLimit = 1_000_000

// PasswordScalars derives the prover's secrets from the password:
// w0s||w1s = PBKDF2-HMAC-SHA256(password, salt, iterations, 80 bytes), 40
// bytes each; w0 = w0s mod n and w1 = w1s mod n, each 32 bytes big-endian.
// The password is used as the UTF-8 bytes of its NFC form, so an accented
// letter typed composed on one keyboard and decomposed on another is the same
// password. iterations runs from 1 to PasswordIterationsLimit.
func PasswordScalars(password string, salt []byte, iterations int) (w0, w1 []byte, err error) {
	if iterations < 1 || iterations > PasswordIterationsLimit {
		return nil, nil, fmt.Errorf("remoteauth: PBKDF2 iterations %d, need 1 to %d", iterations, PasswordIterationsLimit)
	}
	out, err := pbkdf2.Key(sha256.New, norm.NFC.String(password), salt, iterations, 2*passwordScalarBytes)
	if err != nil {
		return nil, nil, fmt.Errorf("remoteauth: PBKDF2: %w", err)
	}
	return reduceScalar(out[:passwordScalarBytes]), reduceScalar(out[passwordScalarBytes:]), nil
}

// PasswordVerifier derives what the verifier stores for the password: w0, and
// the registration record L = w1·G as 65 bytes of uncompressed SEC1.
func PasswordVerifier(password string, salt []byte, iterations int) (w0, record []byte, err error) {
	w0, w1, err := PasswordScalars(password, salt, iterations)
	if err != nil {
		return nil, nil, err
	}
	if record, err = registrationRecord(w1); err != nil {
		return nil, nil, err
	}
	return w0, record, nil
}

// registrationRecord is L = w1·G.
func registrationRecord(w1 []byte) ([]byte, error) {
	if err := checkScalar("w1", w1); err != nil {
		return nil, err
	}
	L, err := nistec.NewP256Point().ScalarBaseMult(w1)
	if err != nil {
		return nil, err
	}
	return pointBytes("L", L)
}

// PasswordProver is the client's side of an exchange, between sending shareP
// and receiving the verifier's reply.
type PasswordProver struct {
	context, idProver, idVerifier []byte
	w0, w1, x                     []byte
	shareP                        []byte
	// shared is K_shared, once Finish has confirmed the verifier.
	shared []byte
}

// NewPasswordProver starts the client side with a fresh random x, returning
// shareP = X = x·G + w0·M as 65 bytes of uncompressed SEC1.
func NewPasswordProver(context, w0, w1 []byte) (*PasswordProver, []byte, error) {
	x, err := randomScalar()
	if err != nil {
		return nil, nil, err
	}
	return newPasswordProver(context, nil, nil, w0, w1, x)
}

// newPasswordProver is NewPasswordProver with the identities and x given: the
// RFC's vectors name both identities and fix x.
func newPasswordProver(context, idProver, idVerifier, w0, w1, x []byte) (*PasswordProver, []byte, error) {
	for _, s := range []struct {
		name  string
		value []byte
	}{{"w0", w0}, {"w1", w1}, {"x", x}} {
		if err := checkScalar(s.name, s.value); err != nil {
			return nil, nil, err
		}
	}
	X, err := shareFor(x, w0, spakeM)
	if err != nil {
		return nil, nil, err
	}
	shareP, err := pointBytes("shareP", X)
	if err != nil {
		return nil, nil, err
	}
	return &PasswordProver{
		context: context, idProver: idProver, idVerifier: idVerifier,
		w0: w0, w1: w1, x: x, shareP: shareP,
	}, shareP, nil
}

// Finish takes the verifier's reply. It checks shareV is a point of the group
// and confirmV the confirmation the verifier must send, compared in constant
// time — ErrWrongPassword when it is not — and returns confirmP, which the
// verifier needs before it trusts the client.
func (p *PasswordProver) Finish(shareV, confirmV []byte) (confirmP []byte, err error) {
	Y, err := decodePoint(shareV)
	if err != nil {
		return nil, fmt.Errorf("remoteauth: shareV: %w", err)
	}
	if len(confirmV) != sha256.Size {
		return nil, fmt.Errorf("remoteauth: confirmV is %d bytes, want %d", len(confirmV), sha256.Size)
	}
	Z, V, err := proverShared(p.w0, p.w1, p.x, Y)
	if err != nil {
		return nil, err
	}
	keys, err := passwordKeySchedule(passwordTranscript(p.context, p.idProver, p.idVerifier, p.shareP, shareV, Z, V, p.w0))
	if err != nil {
		return nil, err
	}
	if !hmac.Equal(mac(keys.confirmV, p.shareP), confirmV) {
		return nil, ErrWrongPassword
	}
	p.shared = keys.shared
	return mac(keys.confirmP, shareV), nil
}

// PasswordExchange is the server's side of an exchange after its reply,
// waiting for the client's confirmP.
type PasswordExchange struct {
	confirmP []byte
	// shared is K_shared: an authenticated secret once Confirm has said yes.
	shared []byte
}

// RespondPassword is the verifier's step, given its stored w0 and record L
// and the client's shareP. It checks shareP is a point of the group other than
// the identity, picks a fresh random y, and returns shareV = Y = y·G + w0·N
// and confirmV, both for the client.
func RespondPassword(context, w0, record, shareP []byte) (*PasswordExchange, []byte, []byte, error) {
	y, err := randomScalar()
	if err != nil {
		return nil, nil, nil, err
	}
	return respondPassword(context, nil, nil, w0, record, shareP, y)
}

// respondPassword is RespondPassword with the identities and y given: the
// RFC's vectors name both identities and fix y.
func respondPassword(context, idProver, idVerifier, w0, record, shareP, y []byte) (*PasswordExchange, []byte, []byte, error) {
	if err := checkScalar("w0", w0); err != nil {
		return nil, nil, nil, err
	}
	if err := checkScalar("y", y); err != nil {
		return nil, nil, nil, err
	}
	L, err := decodePoint(record)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("remoteauth: L: %w", err)
	}
	X, err := decodePoint(shareP)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("remoteauth: shareP: %w", err)
	}
	Y, err := shareFor(y, w0, spakeN)
	if err != nil {
		return nil, nil, nil, err
	}
	shareV, err := pointBytes("shareV", Y)
	if err != nil {
		return nil, nil, nil, err
	}
	Z, V, err := verifierShared(w0, y, X, L)
	if err != nil {
		return nil, nil, nil, err
	}
	keys, err := passwordKeySchedule(passwordTranscript(context, idProver, idVerifier, shareP, shareV, Z, V, w0))
	if err != nil {
		return nil, nil, nil, err
	}
	e := &PasswordExchange{confirmP: mac(keys.confirmP, shareV), shared: keys.shared}
	return e, shareV, mac(keys.confirmV, shareP), nil
}

// Confirm reports, in constant time, whether confirmP is the one a client
// that knew the password would send.
func (e *PasswordExchange) Confirm(confirmP []byte) bool {
	return hmac.Equal(e.confirmP, confirmP)
}

// spakeM and spakeN are RFC 9383 §4's M and N for P-256: points whose discrete
// logs no one knows, made from a hash of a public seed (its Appendix B).
var (
	spakeM = mustPoint("02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f")
	spakeN = mustPoint("03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49")
)

func mustPoint(compressed string) *nistec.P256Point {
	b, err := hex.DecodeString(compressed)
	if err != nil {
		panic(err)
	}
	p, err := nistec.NewP256Point().SetBytes(b)
	if err != nil {
		panic(err)
	}
	return p
}

// p256Order is n, the order of P-256's group, and p256OrderBytes the same as
// 32 bytes big-endian.
var (
	p256Order, _   = new(big.Int).SetString("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", 16)
	p256OrderBytes = p256Order.FillBytes(make([]byte, 32))
)

// reduceScalar is b mod n as 32 bytes big-endian. It uses math/big, which is
// not constant-time: it runs once per password derivation, over PBKDF2 output.
func reduceScalar(b []byte) []byte {
	return new(big.Int).Mod(new(big.Int).SetBytes(b), p256Order).FillBytes(make([]byte, 32))
}

// negateScalar is n - s mod n, so that s·P can be subtracted by adding.
func negateScalar(s []byte) []byte {
	neg := new(big.Int).Sub(p256Order, new(big.Int).SetBytes(s))
	return neg.Mod(neg, p256Order).FillBytes(make([]byte, 32))
}

// checkScalar refuses a scalar that is not 32 bytes big-endian below n: both
// sides put w0 into the transcript as bytes, so only one encoding may do.
func checkScalar(name string, s []byte) error {
	if len(s) != 32 {
		return fmt.Errorf("remoteauth: %s is %d bytes, want 32", name, len(s))
	}
	if bytes.Compare(s, p256OrderBytes) >= 0 {
		return fmt.Errorf("remoteauth: %s is not reduced mod n", name)
	}
	return nil
}

// randomScalar is uniform in [1, n-1], by rejection.
func randomScalar() ([]byte, error) {
	zero := make([]byte, 32)
	for {
		s := make([]byte, 32)
		if _, err := rand.Read(s); err != nil {
			return nil, err
		}
		if bytes.Compare(s, p256OrderBytes) < 0 && !bytes.Equal(s, zero) {
			return s, nil
		}
	}
}

// decodePoint reads a share or record a peer sent: exactly 65 bytes of
// uncompressed SEC1, on the curve, and not the identity (which that encoding
// cannot name, but the check costs nothing). P-256's cofactor is 1, so every
// point on the curve is in the prime-order group.
func decodePoint(b []byte) (*nistec.P256Point, error) {
	if len(b) != 65 || b[0] != 4 {
		return nil, fmt.Errorf("not an uncompressed P-256 point (%d bytes)", len(b))
	}
	p, err := nistec.NewP256Point().SetBytes(b)
	if err != nil {
		return nil, err
	}
	if p.IsInfinity() == 1 {
		return nil, errors.New("the identity point")
	}
	return p, nil
}

// pointBytes encodes a point the exchange computed, refusing the identity,
// which uncompressed SEC1 cannot carry.
func pointBytes(name string, p *nistec.P256Point) ([]byte, error) {
	if p.IsInfinity() == 1 {
		return nil, fmt.Errorf("remoteauth: %s is the identity point", name)
	}
	return p.Bytes(), nil
}

// shareFor is s·G + w0·blind: X with M, Y with N.
func shareFor(s, w0 []byte, blind *nistec.P256Point) (*nistec.P256Point, error) {
	sG, err := nistec.NewP256Point().ScalarBaseMult(s)
	if err != nil {
		return nil, err
	}
	w0B, err := nistec.NewP256Point().ScalarMult(blind, w0)
	if err != nil {
		return nil, err
	}
	return sG.Add(sG, w0B), nil
}

// unblind is share - w0·blind: the peer's s·G, recovered with w0.
func unblind(share *nistec.P256Point, w0 []byte, blind *nistec.P256Point) (*nistec.P256Point, error) {
	negW0B, err := nistec.NewP256Point().ScalarMult(blind, negateScalar(w0))
	if err != nil {
		return nil, err
	}
	return negW0B.Add(share, negW0B), nil
}

// proverShared is the prover's Z = x·(Y - w0·N) and V = w1·(Y - w0·N), each
// 65 bytes. The cofactor h is 1.
func proverShared(w0, w1, x []byte, shareV *nistec.P256Point) (z, v []byte, err error) {
	yG, err := unblind(shareV, w0, spakeN)
	if err != nil {
		return nil, nil, err
	}
	return sharedPoints(x, yG, w1, yG)
}

// verifierShared is the verifier's Z = y·(X - w0·M) and V = y·L, each 65
// bytes. The cofactor h is 1.
func verifierShared(w0, y []byte, shareP, record *nistec.P256Point) (z, v []byte, err error) {
	xG, err := unblind(shareP, w0, spakeM)
	if err != nil {
		return nil, nil, err
	}
	return sharedPoints(y, xG, y, record)
}

// sharedPoints is zs·zp and vs·vp, encoded.
func sharedPoints(zs []byte, zp *nistec.P256Point, vs []byte, vp *nistec.P256Point) (z, v []byte, err error) {
	zPoint, err := nistec.NewP256Point().ScalarMult(zp, zs)
	if err != nil {
		return nil, nil, err
	}
	vPoint, err := nistec.NewP256Point().ScalarMult(vp, vs)
	if err != nil {
		return nil, nil, err
	}
	if z, err = pointBytes("Z", zPoint); err != nil {
		return nil, nil, err
	}
	if v, err = pointBytes("V", vPoint); err != nil {
		return nil, nil, err
	}
	return z, v, nil
}

// passwordTranscript is TT (RFC 9383 §3.3): each field preceded by its length
// as 8 bytes little-endian, M and N uncompressed.
func passwordTranscript(context, idProver, idVerifier, shareP, shareV, z, v, w0 []byte) []byte {
	var tt []byte
	for _, field := range [][]byte{context, idProver, idVerifier, spakeM.Bytes(), spakeN.Bytes(), shareP, shareV, z, v, w0} {
		tt = binary.LittleEndian.AppendUint64(tt, uint64(len(field)))
		tt = append(tt, field...)
	}
	return tt
}

// passwordKeys is the key schedule of one transcript (RFC 9383 §3.4).
type passwordKeys struct {
	main, confirmP, confirmV, shared []byte
}

// passwordKeySchedule is K_main = SHA-256(TT); K_confirmP || K_confirmV =
// HKDF(nil, K_main, "ConfirmationKeys"), 32 bytes each; K_shared = HKDF(nil,
// K_main, "SharedKey").
func passwordKeySchedule(tt []byte) (passwordKeys, error) {
	sum := sha256.Sum256(tt)
	main := sum[:]
	confirm, err := hkdf.Key(sha256.New, main, nil, "ConfirmationKeys", 2*sha256.Size)
	if err != nil {
		return passwordKeys{}, err
	}
	shared, err := hkdf.Key(sha256.New, main, nil, "SharedKey", sha256.Size)
	if err != nil {
		return passwordKeys{}, err
	}
	return passwordKeys{main: main, confirmP: confirm[:sha256.Size], confirmV: confirm[sha256.Size:], shared: shared}, nil
}

// mac is HMAC-SHA256(key, msg).
func mac(key, msg []byte) []byte {
	h := hmac.New(sha256.New, key)
	h.Write(msg)
	return h.Sum(nil)
}
