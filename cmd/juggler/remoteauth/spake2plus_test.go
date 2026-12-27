//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package remoteauth

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

// rfc9383 is RFC 9383 Appendix C's P256-SHA256-HKDF-SHA256-HMAC-SHA256
// vector, hex as the RFC prints it.
var rfc9383 = struct {
	context, idProver, idVerifier                   string
	w0, w1, L, x, shareP, y, shareV, Z, V, TT       string
	kMain, kConfirmP, kConfirmV, confirmP, confirmV string
	kShared                                         string
}{
	context:    "SPAKE2+-P256-SHA256-HKDF-SHA256-HMAC-SHA256 Test Vectors",
	idProver:   "client",
	idVerifier: "server",
	w0:         "bb8e1bbcf3c48f62c08db243652ae55d3e5586053fca77102994f23ad95491b3",
	w1:         "7e945f34d78785b8a3ef44d0df5a1a97d6b3b460409a345ca7830387a74b1dba",
	L: "04eb7c9db3d9a9eb1f8adab81b5794c1f13ae3e225efbe91ea487425854c7fc00f" +
		"00bfedcbd09b2400142d40a14f2064ef31dfaa903b91d1faea7093d835966efd",
	x: "d1232c8e8693d02368976c174e2088851b8365d0d79a9eee709c6a05a2fad539",
	shareP: "04ef3bd051bf78a2234ec0df197f7828060fe9856503579bb1733009042c15c0c1" +
		"de127727f418b5966afadfdd95a6e4591d171056b333dab97a79c7193e341727",
	y: "717a72348a182085109c8d3917d6c43d59b224dc6a7fc4f0483232fa6516d8b3",
	shareV: "04c0f65da0d11927bdf5d560c69e1d7d939a05b0e88291887d679fcadea75810fb" +
		"5cc1ca7494db39e82ff2f50665255d76173e09986ab46742c798a9a68437b048",
	Z: "04bbfce7dd7f277819c8da21544afb7964705569bdf12fb92aa388059408d50091" +
		"a0c5f1d3127f56813b5337f9e4e67e2ca633117a4fbd559946ab474356c41839",
	V: "0458bf27c6bca011c9ce1930e8984a797a3419797b936629a5a937cf2f11c8b951" +
		"4b82b993da8a46e664f23db7c01edc87faa530db01c2ee405230b18997f16b68",
	TT: "38000000000000005350414b45322b2d503235362d5348413235362d484b4" +
		"4462d5348413235362d484d41432d534841323536205465737420566563746f72730" +
		"600000000000000636c69656e7406000000000000007365727665724100000000000" +
		"00004886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12" +
		"f5ff355163e43ce224e0b0e65ff02ac8e5c7be09419c785e0ca547d55a12e2d20410" +
		"000000000000004d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f9" +
		"8baa1292b4907d60aa6bfade45008a636337f5168c64d9bd36034808cd564490b1e6" +
		"56edbe7410000000000000004ef3bd051bf78a2234ec0df197f7828060fe98565035" +
		"79bb1733009042c15c0c1de127727f418b5966afadfdd95a6e4591d171056b333dab" +
		"97a79c7193e341727410000000000000004c0f65da0d11927bdf5d560c69e1d7d939" +
		"a05b0e88291887d679fcadea75810fb5cc1ca7494db39e82ff2f50665255d76173e0" +
		"9986ab46742c798a9a68437b048410000000000000004bbfce7dd7f277819c8da215" +
		"44afb7964705569bdf12fb92aa388059408d50091a0c5f1d3127f56813b5337f9e4e" +
		"67e2ca633117a4fbd559946ab474356c4183941000000000000000458bf27c6bca01" +
		"1c9ce1930e8984a797a3419797b936629a5a937cf2f11c8b9514b82b993da8a46e66" +
		"4f23db7c01edc87faa530db01c2ee405230b18997f16b682000000000000000bb8e1" +
		"bbcf3c48f62c08db243652ae55d3e5586053fca77102994f23ad95491b3",
	kMain:     "4c59e1ccf2cfb961aa31bd9434478a1089b56cd11542f53d3576fb6c2a438a29",
	kConfirmP: "871ae3f7b78445e34438fb284504240239031c39d80ac23eb5ab9be5ad6db58a",
	kConfirmV: "ccd53c7c1fa37b64a462b40db8be101cedcf838950162902054e644b400f1680",
	confirmP:  "926cc713504b9b4d76c9162ded04b5493e89109f6d89462cd33adc46fda27527",
	confirmV:  "9747bcc4f8fe9f63defee53ac9b07876d907d55047e6ff2def2e7529089d3e68",
	kShared:   "0c5f8ccd1413423a54f6c1fb26ff01534a87f893779c6e68666d772bfd91f3e7",
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex %q: %v", s, err)
	}
	return b
}

func wantHex(t *testing.T, name string, got []byte, want string) {
	t.Helper()
	if hex.EncodeToString(got) != want {
		t.Errorf("%s = %x, want %s", name, got, want)
	}
}

// TestSpake2PlusRFC9383Vectors runs RFC 9383's P-256 / SHA-256 vector through
// both sides, each step checked against the RFC's bytes.
func TestSpake2PlusRFC9383Vectors(t *testing.T) {
	v := rfc9383
	context := []byte(v.context)
	idP, idV := []byte(v.idProver), []byte(v.idVerifier)
	w0, w1 := unhex(t, v.w0), unhex(t, v.w1)

	L, err := registrationRecord(w1)
	if err != nil {
		t.Fatal(err)
	}
	wantHex(t, "L", L, v.L)

	prover, shareP, err := newPasswordProver(context, idP, idV, w0, w1, unhex(t, v.x))
	if err != nil {
		t.Fatal(err)
	}
	wantHex(t, "shareP", shareP, v.shareP)

	exchange, shareV, confirmV, err := respondPassword(context, idP, idV, w0, unhex(t, v.L), shareP, unhex(t, v.y))
	if err != nil {
		t.Fatal(err)
	}
	wantHex(t, "shareV", shareV, v.shareV)
	wantHex(t, "confirmV", confirmV, v.confirmV)

	confirmP, err := prover.Finish(shareV, confirmV)
	if err != nil {
		t.Fatal(err)
	}
	wantHex(t, "confirmP", confirmP, v.confirmP)
	if !exchange.Confirm(confirmP) {
		t.Error("the verifier refused the RFC's confirmP")
	}
	wantHex(t, "prover K_shared", prover.shared, v.kShared)
	wantHex(t, "verifier K_shared", exchange.shared, v.kShared)

	// The steps between, each side's own way.
	Y, err := decodePoint(unhex(t, v.shareV))
	if err != nil {
		t.Fatal(err)
	}
	Z, V, err := proverShared(w0, w1, unhex(t, v.x), Y)
	if err != nil {
		t.Fatal(err)
	}
	wantHex(t, "prover Z", Z, v.Z)
	wantHex(t, "prover V", V, v.V)
	X, err := decodePoint(unhex(t, v.shareP))
	if err != nil {
		t.Fatal(err)
	}
	Lp, err := decodePoint(unhex(t, v.L))
	if err != nil {
		t.Fatal(err)
	}
	Z, V, err = verifierShared(w0, unhex(t, v.y), X, Lp)
	if err != nil {
		t.Fatal(err)
	}
	wantHex(t, "verifier Z", Z, v.Z)
	wantHex(t, "verifier V", V, v.V)

	tt := passwordTranscript(context, idP, idV, unhex(t, v.shareP), unhex(t, v.shareV), unhex(t, v.Z), unhex(t, v.V), w0)
	wantHex(t, "TT", tt, v.TT)
	keys, err := passwordKeySchedule(tt)
	if err != nil {
		t.Fatal(err)
	}
	wantHex(t, "K_main", keys.main, v.kMain)
	wantHex(t, "K_confirmP", keys.confirmP, v.kConfirmP)
	wantHex(t, "K_confirmV", keys.confirmV, v.kConfirmV)
	wantHex(t, "K_shared", keys.shared, v.kShared)
}

// TestPasswordExchangeRoundTrip runs the exported API end to end: the right
// password is confirmed both ways, a wrong one is caught by the prover from
// confirmV, and a forged confirmP is refused by the verifier.
func TestPasswordExchangeRoundTrip(t *testing.T) {
	salt := []byte("0123456789abcdef")
	const iterations = 1000
	context := PasswordContext("machine-1")

	w0, L, err := PasswordVerifier("correct horse", salt, iterations)
	if err != nil {
		t.Fatal(err)
	}
	if len(w0) != 32 || len(L) != 65 {
		t.Fatalf("verifier lengths %d, %d, want 32, 65", len(w0), len(L))
	}

	run := func(password string) ([]byte, *PasswordExchange, error) {
		pw0, pw1, err := PasswordScalars(password, salt, iterations)
		if err != nil {
			t.Fatal(err)
		}
		prover, shareP, err := NewPasswordProver(context, pw0, pw1)
		if err != nil {
			t.Fatal(err)
		}
		if len(shareP) != 65 {
			t.Fatalf("shareP is %d bytes", len(shareP))
		}
		exchange, shareV, confirmV, err := RespondPassword(context, w0, L, shareP)
		if err != nil {
			t.Fatal(err)
		}
		confirmP, err := prover.Finish(shareV, confirmV)
		return confirmP, exchange, err
	}

	confirmP, exchange, err := run("correct horse")
	if err != nil {
		t.Fatalf("right password: %v", err)
	}
	if !exchange.Confirm(confirmP) {
		t.Error("right password: the verifier refused confirmP")
	}
	forged := bytes.Clone(confirmP)
	forged[0] ^= 1
	if exchange.Confirm(forged) {
		t.Error("the verifier accepted a forged confirmP")
	}
	if exchange.Confirm(confirmP[:16]) {
		t.Error("the verifier accepted a truncated confirmP")
	}

	if _, _, err := run("correct horsf"); !errors.Is(err, ErrWrongPassword) {
		t.Errorf("wrong password: err = %v, want ErrWrongPassword", err)
	}

	// A context the two sides do not share fails like a wrong password.
	pw0, pw1, _ := PasswordScalars("correct horse", salt, iterations)
	prover, shareP, _ := NewPasswordProver(PasswordContext("machine-2"), pw0, pw1)
	_, shareV, confirmV, err := RespondPassword(context, w0, L, shareP)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prover.Finish(shareV, confirmV); !errors.Is(err, ErrWrongPassword) {
		t.Errorf("another machine's context: err = %v, want ErrWrongPassword", err)
	}
}

// TestPasswordIterationsAreBounded: the PBKDF2 count comes from the server, so
// a client refuses one past PasswordIterationsLimit rather than hash for as
// long as a broken or hostile server asks.
func TestPasswordIterationsAreBounded(t *testing.T) {
	if _, _, err := PasswordScalars("password", []byte("0123456789abcdef"), 1_000_001); err == nil {
		t.Error("derived scalars with 1,000,001 iterations; want a refusal")
	}
}

// TestPasswordIsNormalised: an accented password typed composed on one
// keyboard and decomposed on another derives the same scalars.
func TestPasswordIsNormalised(t *testing.T) {
	salt := []byte("0123456789abcdef")
	cw0, cw1, err := PasswordScalars("caf\u00e9 cr\u00e8me", salt, 10)
	if err != nil {
		t.Fatal(err)
	}
	dw0, dw1, err := PasswordScalars("cafe\u0301 cre\u0300me", salt, 10)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(cw0, dw0) || !bytes.Equal(cw1, dw1) {
		t.Fatal("the decomposed form derived other scalars")
	}
}

// TestPasswordExchangeRejectsBadPoints: neither side takes a share that is not
// a point of the group, the identity, or not 65 bytes of uncompressed SEC1.
func TestPasswordExchangeRejectsBadPoints(t *testing.T) {
	salt := []byte("salt")
	context := PasswordContext("m")
	w0, w1, err := PasswordScalars("pw", salt, 10)
	if err != nil {
		t.Fatal(err)
	}
	_, L, err := PasswordVerifier("pw", salt, 10)
	if err != nil {
		t.Fatal(err)
	}
	good := unhex(t, rfc9383.shareP)
	offCurve := bytes.Clone(good)
	offCurve[64] ^= 1
	compressed := append([]byte{0x02 | good[64]&1}, good[1:33]...)
	bad := map[string][]byte{
		"empty":      nil,
		"identity":   {0x00},
		"compressed": compressed,
		"off curve":  offCurve,
		"truncated":  good[:64],
		"too long":   append(bytes.Clone(good), 0),
		"bad prefix": append([]byte{0x05}, good[1:]...),
	}
	for name, share := range bad {
		if _, _, _, err := RespondPassword(context, w0, L, share); err == nil {
			t.Errorf("verifier took shareP %s", name)
		}
		prover, _, err := NewPasswordProver(context, w0, w1)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := prover.Finish(share, make([]byte, 32)); err == nil || errors.Is(err, ErrWrongPassword) {
			t.Errorf("prover took shareV %s (err %v)", name, err)
		}
	}
	if _, _, _, err := RespondPassword(context, w0, offCurve, good); err == nil {
		t.Error("verifier took an off-curve L")
	}
	if _, _, err := NewPasswordProver(context, w0[:31], w1); err == nil {
		t.Error("prover took a 31-byte w0")
	}
	n := bytes.Repeat([]byte{0xff}, 32)
	if _, _, err := NewPasswordProver(context, n, w1); err == nil {
		t.Error("prover took a w0 not reduced mod n")
	}
	if _, _, err := PasswordScalars("pw", salt, 0); err == nil {
		t.Error("PasswordScalars took 0 iterations")
	}
}

// The interop fixture unit:spake2plus reads: Go's PBKDF2 scalars, and a whole
// exchange with fixed x and y, so the browser's prover is checked against this
// package's verifier byte for byte.
const spakeFixture = "../../../web/js-tests/fixtures/spake2plus-interop.json"

type spakeInterop struct {
	Comment    string `json:"_comment"`
	Password   string `json:"password"`
	Salt       []byte `json:"salt"`
	Iterations int    `json:"iterations"`
	W0         []byte `json:"w0"`
	W1         []byte `json:"w1"`
	L          []byte `json:"L"`
	MachineID  string `json:"machineId"`
	Context    []byte `json:"context"`
	X          []byte `json:"x"`
	Y          []byte `json:"y"`
	ShareP     []byte `json:"shareP"`
	ShareV     []byte `json:"shareV"`
	ConfirmV   []byte `json:"confirmV"`
	ConfirmP   []byte `json:"confirmP"`
}

func renderSpakeInterop(t *testing.T) string {
	f := spakeInterop{
		Comment: "Generated by TestSpake2PlusInteropFixture (cmd/juggler/remoteauth/spake2plus_test.go). " +
			"UPDATE=1 rewrites it. []byte fields are standard base64, as Go's JSON writes them.",
		Password:   "correct horse ☃ battery é",
		Salt:       []byte("juggler-salt-016"),
		Iterations: 1000,
		MachineID:  "c0ffee00machine",
		X:          unhex(t, "0b3f8e2a5c7d9e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091"),
		Y:          unhex(t, "1c4f9e3b6d8eaf20314253647586978a9bacbdcedf0f1e2d3c4b5a6978877665"),
	}
	var err error
	if f.W0, f.W1, err = PasswordScalars(f.Password, f.Salt, f.Iterations); err != nil {
		t.Fatal(err)
	}
	if _, f.L, err = PasswordVerifier(f.Password, f.Salt, f.Iterations); err != nil {
		t.Fatal(err)
	}
	f.Context = PasswordContext(f.MachineID)
	prover, shareP, err := newPasswordProver(f.Context, nil, nil, f.W0, f.W1, f.X)
	if err != nil {
		t.Fatal(err)
	}
	exchange, shareV, confirmV, err := respondPassword(f.Context, nil, nil, f.W0, f.L, shareP, f.Y)
	if err != nil {
		t.Fatal(err)
	}
	confirmP, err := prover.Finish(shareV, confirmV)
	if err != nil {
		t.Fatal(err)
	}
	if !exchange.Confirm(confirmP) {
		t.Fatal("the fixture's own exchange does not confirm")
	}
	f.ShareP, f.ShareV, f.ConfirmV, f.ConfirmP = shareP, shareV, confirmV, confirmP
	out, _ := json.MarshalIndent(f, "", "  ") //nolint:gosec // a test password, written to a test fixture
	return string(out) + "\n"
}

// TestSpake2PlusInteropFixture keeps the fixture unit:spake2plus checks the
// browser against equal to what this package derives. UPDATE=1 rewrites it.
// Line endings aside: a Windows checkout gives the fixture CRLF.
func TestSpake2PlusInteropFixture(t *testing.T) {
	got := renderSpakeInterop(t)
	if os.Getenv("UPDATE") == "1" {
		if err := os.WriteFile(spakeFixture, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote %s", spakeFixture)
		return
	}
	want, err := os.ReadFile(spakeFixture)
	if err != nil || strings.ReplaceAll(string(want), "\r\n", "\n") != got {
		t.Errorf("%s is stale (%v) — run UPDATE=1 make check RUN='TestSpake2PlusInteropFixture' to rewrite it. Want:\n%s",
			strings.TrimPrefix(spakeFixture, "../../../"), err, got)
	}
}
