//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"juggler/cmd/juggler/remoteauth"
	"juggler/internal/hostcheck"
	"juggler/internal/userpaths"
)

// testFingerprint is the machine identity a pairing test's server presents.
const testFingerprint = "01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF"

// testMachineID is testFingerprint as a machine id: its bytes, base64url.
const testMachineID = "ASNFZ4mrze8BI0VniavN7wEjRWeJq83vASNFZ4mrze8"

// lanPhone and lanLaptop are LAN callers' addresses.
const (
	lanPhone  = "192.168.1.20:54321"
	lanLaptop = "192.168.1.21:54321"
)

// withPairing gives s what pairing needs: a device store in a folder of the
// test's own, a machine identity, the core's checkers, and the clock.
func withPairing(t *testing.T, s *Server, clock *testClock) {
	t.Helper()
	s.now = clock.now
	s.devices = newDeviceStore(filepath.Join(t.TempDir(), "devices.json"), clock.now)
	s.identity = func(bool) (string, error) { return testFingerprint, nil }
	s.checkers = s.callerCheckers()
}

// pairingServer is a server with pairing, LAN access on, and its handler.
func pairingServer(t *testing.T) (*Server, http.Handler, *testClock) {
	t.Helper()
	s, _ := tunnelServer(t, nil)
	clock := newTestClock()
	withPairing(t, s, clock)
	s.lan.Store(true)
	return s, s.routes(), clock
}

// call serves one request from addr ("" for this machine), with the control
// token when token is set, and returns the recorder.
func call(h http.Handler, addr, method, path, body string, token bool, header http.Header) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host = "127.0.0.1:3939"
	req.RemoteAddr = addr
	if addr == "" {
		req.RemoteAddr = "127.0.0.1:50000"
	}
	if token {
		req.Header.Set(TokenHeader, testToken)
	}
	for k, v := range header {
		req.Header[k] = v
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// allowedFor is an allow list of names.
func allowedFor(t *testing.T, names ...string) hostcheck.AllowList {
	t.Helper()
	a, err := hostcheck.NewAllowList(names)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// mintedCode is a mint's answer.
type mintedCode struct {
	Code    string `json:"code"`
	Display string `json:"display"`
	Path    string `json:"path"`
}

// mint asks for a pairing code from addr ("" for this machine), presenting
// cred as a Bearer credential when set.
func mint(t *testing.T, h http.Handler, addr, cred, next string) (int, mintedCode) {
	t.Helper()
	var header http.Header
	if cred != "" {
		header = http.Header{"Authorization": {"Bearer " + cred}}
	}
	rec := call(h, addr, "POST", "/api/server/pairing", fmt.Sprintf(`{"next":%q}`, next), true, header)
	var got mintedCode
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("mint: %s: %v", rec.Body, err)
		}
	}
	return rec.Code, got
}

// redeem offers code from addr, asking for the credential back when ask.
func redeem(h http.Handler, addr, code string, ask bool) *httptest.ResponseRecorder {
	header := http.Header{"User-Agent": {"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"}}
	if ask {
		header.Set(returnCredentialHeader, "1")
	}
	return call(h, addr, "POST", "/api/pair", fmt.Sprintf(`{"code":%q}`, code), false, header)
}

// pairDevice pairs a device from addr with a code this machine mints, and
// returns its credential.
func pairDevice(t *testing.T, h http.Handler, addr string) string {
	t.Helper()
	code, got := mint(t, h, "", "", "/")
	if code != http.StatusOK {
		t.Fatalf("mint locally: %d", code)
	}
	rec := redeem(h, addr, got.Code, true)
	cred := rec.Header().Get(credentialHeader)
	if rec.Code != http.StatusCreated || cred == "" {
		t.Fatalf("redeem: %d %s, credential %q", rec.Code, rec.Body, cred)
	}
	return cred
}

// TestPairingCodesAreSingleUse: a code pairs one device, once; offered again,
// from anywhere, it is refused as a code that has been used or has expired. A
// code is eight characters from an unambiguous alphabet, shown in two fours,
// and the path to pair with it carries it in the fragment, beside where to go
// next.
func TestPairingCodesAreSingleUse(t *testing.T) {
	_, h, _ := pairingServer(t)
	code, got := mint(t, h, "", "", "/p/abc/")
	if code != http.StatusOK || !regexp.MustCompile(`^[`+pairingCodeAlphabet+`]{8}$`).MatchString(got.Code) ||
		got.Display != got.Code[:4]+"-"+got.Code[4:] || got.Path != "/pair#code="+got.Code+"&next=%2Fp%2Fabc%2F" {
		t.Fatalf("mint: %d %+v", code, got)
	}
	if rec := redeem(h, lanPhone, got.Display, false); rec.Code != http.StatusCreated {
		t.Fatalf("redeem, shown with its dash: %d %s", rec.Code, rec.Body)
	}
	for _, addr := range []string{lanPhone, lanLaptop} {
		rec := redeem(h, addr, got.Code, false)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), badCodeError) {
			t.Errorf("redeem again from %s: %d %s; want %s", addr, rec.Code, rec.Body, badCodeError)
		}
	}
}

// TestPairingCodesExpire: a code is good for five minutes.
func TestPairingCodesExpire(t *testing.T) {
	_, h, clock := pairingServer(t)
	_, fresh := mint(t, h, "", "", "/")
	_, stale := mint(t, h, "", "", "/")
	clock.advance(pairingCodeLife - time.Second)
	if rec := redeem(h, lanPhone, fresh.Code, false); rec.Code != http.StatusCreated {
		t.Errorf("redeem a second short of five minutes: %d %s", rec.Code, rec.Body)
	}
	clock.advance(2 * time.Second)
	if rec := redeem(h, lanLaptop, stale.Code, false); rec.Code != http.StatusBadRequest {
		t.Errorf("redeem past five minutes: %d %s; want 400", rec.Code, rec.Body)
	}
}

// TestOnlyTheOwnerMintsPairingCodes: this machine mints codes, and so does a
// paired device; a remote caller with no credential behind it does not, even
// holding the machine's token, which the gate refuses — nor one holding a
// page's grant alone, which reaches the route but names no one.
func TestOnlyTheOwnerMintsPairingCodes(t *testing.T) {
	s, h, _ := pairingServer(t)
	cred := pairDevice(t, h, lanPhone)
	if code, _ := mint(t, h, "", "", "/"); code != http.StatusOK {
		t.Errorf("this machine mints: %d", code)
	}
	if code, _ := mint(t, h, lanPhone, cred, "/"); code != http.StatusOK {
		t.Errorf("a paired device mints: %d", code)
	}
	if code, _ := mint(t, h, lanLaptop, "", "/"); code != http.StatusUnauthorized {
		t.Errorf("an unpaired caller with the machine token mints: %d, want 401", code)
	}
	id, _, _ := parseDeviceCredential(cred)
	grant := s.mintGrant(id)
	rec := call(h, lanLaptop, "POST", "/api/server/pairing", `{"next":"/"}`, false, http.Header{TokenHeader: {grant}})
	if rec.Code != http.StatusForbidden {
		t.Errorf("a bare grant mints: %d %s, want 403", rec.Code, rec.Body)
	}
}

// TestRemoteMintingIsRateLimited: a paired device mints ten codes an hour;
// this machine is not limited.
func TestRemoteMintingIsRateLimited(t *testing.T) {
	_, h, clock := pairingServer(t)
	cred := pairDevice(t, h, lanPhone)
	for i := range remoteMintsPerHour {
		if code, _ := mint(t, h, lanPhone, cred, "/"); code != http.StatusOK {
			t.Fatalf("remote mint %d: %d", i+1, code)
		}
	}
	if code, _ := mint(t, h, lanPhone, cred, "/"); code != http.StatusTooManyRequests {
		t.Errorf("remote mint past the limit: %d, want 429", code)
	}
	for i := range 2 * remoteMintsPerHour {
		if code, _ := mint(t, h, "", "", "/"); code != http.StatusOK {
			t.Fatalf("local mint %d: %d", i+1, code)
		}
	}
	clock.advance(time.Hour)
	if code, _ := mint(t, h, lanPhone, cred, "/"); code != http.StatusOK {
		t.Errorf("remote mint an hour later: %d", code)
	}
}

// listedDevice is a device as GET /api/server/devices lists it.
type listedDevice struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	AddedBy     string `json:"addedBy"`
	AddedByName string `json:"addedByName"`
}

func listDevices(t *testing.T, h http.Handler) []listedDevice {
	t.Helper()
	rec := call(h, "", "GET", "/api/server/devices", "", true, nil)
	var got struct {
		Devices []listedDevice `json:"devices"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil {
		t.Fatalf("list devices: %d %s", rec.Code, rec.Body)
	}
	return got.Devices
}

// TestRemovingADeviceLeavesTheDevicesItAdded: a device a paired device added
// says which; removing the one that added it leaves it paired, still saying
// who added it.
func TestRemovingADeviceLeavesTheDevicesItAdded(t *testing.T) {
	_, h, _ := pairingServer(t)
	phoneCred := pairDevice(t, h, lanPhone)
	_, got := mint(t, h, lanPhone, phoneCred, "/")
	rec := redeem(h, lanLaptop, got.Code, true)
	laptopCred := rec.Header().Get(credentialHeader)
	if rec.Code != http.StatusCreated || laptopCred == "" {
		t.Fatalf("pair the laptop from the phone: %d %s", rec.Code, rec.Body)
	}
	list := listDevices(t, h)
	if len(list) != 2 || list[0].AddedBy != "" || list[1].AddedBy != list[0].ID || list[1].AddedByName != list[0].Name || list[0].Name != "iPhone · Safari" {
		t.Fatalf("devices: %+v; want the laptop added by the phone, the phone by this machine", list)
	}
	if rec := call(h, "", "DELETE", "/api/server/devices/"+list[0].ID, "", true, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("remove the phone: %d %s", rec.Code, rec.Body)
	}
	after := listDevices(t, h)
	if len(after) != 1 || after[0].ID != list[1].ID || after[0].AddedByName != list[0].Name {
		t.Errorf("devices after removing the phone: %+v; want the laptop, still added by the phone", after)
	}
	if code, _ := mint(t, h, lanLaptop, laptopCred, "/"); code != http.StatusOK {
		t.Errorf("the laptop's credential after removing the phone: %d", code)
	}
	if code, _ := mint(t, h, lanPhone, phoneCred, "/"); code == http.StatusOK {
		t.Error("the removed phone's credential still mints")
	}
}

// TestPairingIsRateLimited: redeeming is limited to five tries a minute from
// one address — a right code included once it is spent — and thirty overall.
func TestPairingIsRateLimited(t *testing.T) {
	_, h, clock := pairingServer(t)
	for i := range redeemsPerAddress {
		if rec := redeem(h, lanPhone, "AAAAAAAA", false); rec.Code != http.StatusBadRequest {
			t.Fatalf("wrong try %d: %d", i+1, rec.Code)
		}
	}
	_, good := mint(t, h, "", "", "/")
	if rec := redeem(h, lanPhone, good.Code, false); rec.Code != http.StatusTooManyRequests {
		t.Errorf("a right code past the address's limit: %d, want 429", rec.Code)
	}
	if rec := redeem(h, lanLaptop, good.Code, false); rec.Code != http.StatusCreated {
		t.Errorf("the same code from another address: %d %s", rec.Code, rec.Body)
	}
	clock.advance(time.Minute)
	for i := range redeemsOverall {
		addr := fmt.Sprintf("10.0.%d.%d:5000", i/200, i%200)
		if rec := redeem(h, addr, "AAAAAAAA", false); rec.Code != http.StatusBadRequest {
			t.Fatalf("try %d overall: %d", i+1, rec.Code)
		}
	}
	if rec := redeem(h, "10.9.9.9:5000", "AAAAAAAA", false); rec.Code != http.StatusTooManyRequests {
		t.Errorf("a try past the overall limit: %d, want 429", rec.Code)
	}
}

// TestPairingSetsAPrivateCookie: a browser that pairs gets a cookie only its
// requests to this server carry — HttpOnly, SameSite=Lax, named for this
// machine, lasting 400 days, Secure where the page is https — and never sees
// the credential itself. The cookie gets it in.
func TestPairingSetsAPrivateCookie(t *testing.T) {
	s, h, _ := pairingServer(t)
	headerEcho(t, s)
	_, got := mint(t, h, "", "", "/")
	rec := redeem(h, lanPhone, got.Code, false)
	cookies := rec.Result().Cookies()
	if rec.Code != http.StatusCreated || len(cookies) != 1 {
		t.Fatalf("redeem: %d %s, cookies %v", rec.Code, rec.Body, cookies)
	}
	c := cookies[0]
	if c.Name != "juggler_device_"+testMachineID[:8] || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode ||
		c.Path != "/" || c.MaxAge != 400*24*60*60 || c.Secure || !strings.HasPrefix(c.Value, deviceCredentialPrefix) {
		t.Errorf("cookie %+v; want a private one named for this machine", c)
	}
	if strings.Contains(rec.Body.String(), deviceCredentialPrefix) {
		t.Errorf("the page saw the credential: %s", rec.Body)
	}

	rec = call(h, lanPhone, "GET", projectLink("/p"), "", false, http.Header{"Cookie": {c.Name + "=" + c.Value}})
	if who := forwardedCaller(t, rec.Body.String()); who == nil || who.Credential.Kind != remoteauth.Device || who.Credential.Name != "iPhone · Safari" {
		t.Errorf("the session through the cookie: %d %s; want the phone named to the child", rec.Code, rec.Body)
	}

	s.allowedHosts = allowedFor(t, "juggler.example.ts.net")
	_, got = mint(t, h, "", "", "/")
	req := httptest.NewRequest("POST", "/api/pair", strings.NewReader(fmt.Sprintf(`{"code":%q}`, got.Code)))
	req.Host, req.RemoteAddr = "juggler.example.ts.net", "127.0.0.1:50001"
	req.Header.Set("X-Forwarded-Proto", "https")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if cs := rec.Result().Cookies(); rec.Code != http.StatusCreated || len(cs) != 1 || !cs[0].Secure {
		t.Errorf("redeem through an https proxy: %d %s, cookies %v; want a Secure cookie", rec.Code, rec.Body, cs)
	}
}

// TestPairingReturnsTheCredentialOnlyWhenAsked: the credential comes back in a
// header only to a caller that asks for it (the app, a bootstrap, a script),
// and works as a Bearer credential.
func TestPairingReturnsTheCredentialOnlyWhenAsked(t *testing.T) {
	_, h, _ := pairingServer(t)
	_, got := mint(t, h, "", "", "/")
	if rec := redeem(h, lanPhone, got.Code, false); rec.Header().Get(credentialHeader) != "" {
		t.Errorf("unasked, the credential came back: %q", rec.Header().Get(credentialHeader))
	}
	_, got = mint(t, h, "", "", "/")
	rec := redeem(h, lanLaptop, got.Code, true)
	cred := rec.Header().Get(credentialHeader)
	if !strings.HasPrefix(cred, deviceCredentialPrefix) || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("asked, the credential: %q, Cache-Control %q", cred, rec.Header().Get("Cache-Control"))
	}
	if code, _ := mint(t, h, lanLaptop, cred, "/"); code != http.StatusOK {
		t.Errorf("the credential as Bearer: %d", code)
	}
}

// TestTheVersionSaysThisServerPairs: /api/version says the server pairs, and
// names the machine once it has an identity, which it never makes to answer.
func TestTheVersionSaysThisServerPairs(t *testing.T) {
	s, h, _ := pairingServer(t)
	minted := false
	s.identity = func(mint bool) (string, error) {
		if mint {
			minted = true
		}
		if !minted {
			return "", nil
		}
		return testFingerprint, nil
	}
	version := func() map[string]any {
		var v map[string]any
		_ = json.Unmarshal(call(h, lanPhone, "GET", "/api/version", "", false, nil).Body.Bytes(), &v)
		return v
	}
	if v := version(); v["pairing"] != true || v["machineId"] != nil || minted {
		t.Errorf("version before any pairing: %v (minted %v); want pairing and no machine id", v, minted)
	}
	pairDevice(t, h, lanPhone)
	if v := version(); v["machineId"] != testMachineID {
		t.Errorf("version once paired: %v; want machine id %s", v, testMachineID)
	}
}

// TestServerPairCommand: `juggler server pair` prints a code, shown in two
// fours, where to use it — each address another device reaches this server
// at, carrying the code and where to go next — and a QR of the first.
func TestServerPairCommand(t *testing.T) {
	s, _ := cliServer(t)
	withPairing(t, s, newTestClock())
	if code, body := tunnelCall(t, http.DefaultClient, "PUT", "http://"+s.addr+"/api/server/tunnel", "", `{"mode":"fwd-test"}`, nil); code != http.StatusOK {
		t.Fatalf("open a tunnel: %d %s", code, body)
	}
	t.Cleanup(s.stopTunnel)

	code, out, errOut := runCLI(t, RunServerCommand, "pair", "--next", "/p/abc/")
	m := regexp.MustCompile(`\b([` + pairingCodeAlphabet + `]{4})-([` + pairingCodeAlphabet + `]{4})\b`).FindStringSubmatch(out)
	if code != 0 || m == nil {
		t.Fatalf("server pair: exit %d, stdout %q, stderr %q", code, out, errOut)
	}
	link := "https://fwd.example/pair#code=" + m[1] + m[2] + "&next=%2Fp%2Fabc%2F"
	if !strings.Contains(out, link) || !strings.Contains(out, "█") {
		t.Errorf("server pair printed:\n%s\nwant the link %s and a QR", out, link)
	}
	s.lan.Store(true)
	if rec := redeem(s.routes(), lanPhone, m[1]+m[2], false); rec.Code != http.StatusCreated {
		t.Errorf("the printed code: %d %s", rec.Code, rec.Body)
	}
}

// TestServerDevicesCommand: `juggler server devices` lists, adds (printing a
// credential once, for a script), renames and removes paired devices, one or
// all.
func TestServerDevicesCommand(t *testing.T) {
	s, _ := cliServer(t)
	withPairing(t, s, newTestClock())
	s.devices = newDeviceStore(filepath.Join(userpaths.ConfigDir(), "devices.json"), s.now)

	if code, out, _ := runCLI(t, RunServerCommand, "devices"); code != 0 || !strings.Contains(out, "No devices are paired") {
		t.Errorf("devices with none: exit %d, %q", code, out)
	}
	code, out, errOut := runCLI(t, RunServerCommand, "devices", "add", "build-bot")
	cred := regexp.MustCompile(`jdv1_\S+`).FindString(out)
	if code != 0 || cred == "" {
		t.Fatalf("devices add: exit %d, stdout %q, stderr %q", code, out, errOut)
	}
	if _, ok, err := s.devices.check(cred); !ok || err != nil {
		t.Errorf("the printed credential: %v %v", ok, err)
	}
	runCLI(t, RunServerCommand, "devices", "add", "spare")
	id := s.devices.list()[0].ID

	if code, out, _ := runCLI(t, RunServerCommand, "devices", "list"); code != 0 || !strings.Contains(out, id) || !strings.Contains(out, "build-bot") || !strings.Contains(out, "spare") {
		t.Errorf("devices list: exit %d\n%s", code, out)
	}
	if code, _, errOut := runCLI(t, RunServerCommand, "devices", "rename", id, "ci"); code != 0 || s.devices.list()[0].Name != "ci" {
		t.Errorf("devices rename: exit %d, %q, devices %+v", code, errOut, s.devices.list())
	}
	if code, _, errOut := runCLI(t, RunServerCommand, "devices", "remove", id); code != 0 || len(s.devices.list()) != 1 {
		t.Errorf("devices remove: exit %d, %q", code, errOut)
	}
	if code, _, _ := runCLI(t, RunServerCommand, "devices", "remove", "nonesuch"); code != 1 {
		t.Errorf("devices remove of a device not paired: exit %d, want 1", code)
	}
	if code, _, _ := runCLI(t, RunServerCommand, "devices", "remove", "--all"); code != 0 || len(s.devices.list()) != 0 {
		t.Errorf("devices remove --all: exit %d, devices %+v", code, s.devices.list())
	}
	if code, _, _ := runCLI(t, RunServerCommand, "devices", "frobnicate"); code != 2 {
		t.Errorf("devices frobnicate: exit %d, want 2", code)
	}
}
