//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// testClock is a clock a test moves by hand.
type testClock struct{ ns atomic.Int64 }

func newTestClock() *testClock {
	c := &testClock{}
	c.ns.Store(time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC).UnixNano())
	return c
}

func (c *testClock) now() time.Time { return time.Unix(0, c.ns.Load()).UTC() }

func (c *testClock) advance(d time.Duration) { c.ns.Add(int64(d)) }

// testDevices is a device store in a file of the test's own.
func testDevices(t *testing.T, clock *testClock) (*deviceStore, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "devices.json")
	return newDeviceStore(path, clock.now), path
}

// addDevice pairs a device and returns its record and credential.
func addDevice(t *testing.T, d *deviceStore, name string) (deviceRecord, string) {
	t.Helper()
	rec, cred, err := d.add(newDevice{Name: name, UserAgent: "test-agent", PairedBy: pairedByCode})
	if err != nil {
		t.Fatalf("add %s: %v", name, err)
	}
	return rec, cred
}

// TestDeviceStoreKeepsOnlyHashes: a device's credential is handed out once and
// never written down — the file holds the SHA-256 of its secret — yet the
// credential is recognised afterwards, while one with its secret changed, or
// naming a device that does not exist, is refused rather than passed on.
func TestDeviceStoreKeepsOnlyHashes(t *testing.T) {
	d, path := testDevices(t, newTestClock())
	rec, cred := addDevice(t, d, "Phone")
	id, secret, ok := parseDeviceCredential(cred)
	if !ok || id != rec.ID || !strings.HasPrefix(cred, deviceCredentialPrefix) || len(secret) < 40 {
		t.Fatalf("credential %q: want %s<id>_<secret> naming %s", cred, deviceCredentialPrefix, rec.ID)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(secret))
	if strings.Contains(string(data), secret) || !strings.Contains(string(data), hex.EncodeToString(sum[:])) {
		t.Errorf("devices.json:\n%s\nwant the secret's hash and never the secret", data)
	}

	if got, ok, err := d.check(cred); !ok || err != nil || got.ID != rec.ID {
		t.Errorf("check its own credential: %+v %v %v; want %s", got, ok, err, rec.ID)
	}
	last := secret[len(secret)-1]
	flipped := cred[:len(cred)-1] + string(map[bool]byte{true: 'B', false: 'A'}[last == 'A'])
	for name, bad := range map[string]string{
		"another secret":      flipped,
		"a shorter secret":    cred[:len(cred)-1],
		"a device not paired": deviceCredentialPrefix + "0000000000000000_" + secret,
		"no secret":           deviceCredentialPrefix + rec.ID + "_",
		"no device":           deviceCredentialPrefix,
	} {
		if _, ok, err := d.check(bad); ok || err == nil {
			t.Errorf("%s: %v %v; want refused", name, ok, err)
		}
	}
	if _, ok, err := d.check("Bearer something-else"); ok || err != nil {
		t.Errorf("not a device credential: %v %v; want passed over", ok, err)
	}
}

// TestDeviceStoreIsPrivateToTheUser: the file is readable by its owner alone,
// even when a file left there before was not.
func TestDeviceStoreIsPrivateToTheUser(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("file modes are not how Windows keeps a file private")
	}
	d, path := testDevices(t, newTestClock())
	if err := os.WriteFile(path, []byte(`{"ownerId":"o","devices":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	addDevice(t, d, "Phone")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("devices.json mode %o, want 600", mode)
	}
}

// TestDeviceStoreSurvivesARestart: a store opened afresh on the same file — the
// next server — recognises every device paired before, under the same owner,
// with what it knew of each.
func TestDeviceStoreSurvivesARestart(t *testing.T) {
	clock := newTestClock()
	d, path := testDevices(t, clock)
	phone, phoneCred := addDevice(t, d, "Phone")
	_, laptopCred := addDevice(t, d, "Laptop")
	if err := d.rename(phone.ID, "Jules's phone"); err != nil {
		t.Fatal(err)
	}
	owner, err := d.ownerID()
	if owner == "" || err != nil {
		t.Fatalf("no owner id once a device is paired: %v", err)
	}

	next := newDeviceStore(path, clock.now)
	if got, err := next.ownerID(); got != owner || err != nil {
		t.Errorf("owner after a restart %q (%v), want %q", got, err, owner)
	}
	for _, cred := range []string{phoneCred, laptopCred} {
		if _, ok, err := next.check(cred); !ok || err != nil {
			t.Errorf("a credential from before the restart: %v %v", ok, err)
		}
	}
	list := next.list()
	if len(list) != 2 || list[0].Name != "Jules's phone" || list[1].Name != "Laptop" || list[0].UserAgent != "test-agent" {
		t.Errorf("devices after a restart: %+v", list)
	}
	if gone := next.removeWhere(func(r deviceRecord) bool { return r.ID == phone.ID }); len(gone) != 1 {
		t.Fatal("remove the phone")
	}
	if _, ok, _ := newDeviceStore(path, clock.now).check(phoneCred); ok {
		t.Error("a device removed before a restart is recognised after it")
	}
}

// TestUnusedDevicesExpire: a device unused for 180 days is gone — refused at
// once, and dropped from the list and the file — while one used meanwhile
// stays. Use is written down at most hourly.
func TestUnusedDevicesExpire(t *testing.T) {
	clock := newTestClock()
	d, path := testDevices(t, clock)
	used, usedCred := addDevice(t, d, "Used")
	_, idleCred := addDevice(t, d, "Idle")

	clock.advance(100 * 24 * time.Hour)
	seenAt := clock.now()
	d.seen(used.ID, deviceUse{Via: "lan", Addr: "192.168.1.20:5000"})
	if got := d.list(); got[0].LastSeenAt != clock.now() || got[0].LastSeenVia != "lan" || got[0].LastAddr != "192.168.1.20:5000" {
		t.Errorf("after use: %+v; want seen now, over the LAN", got[0])
	}
	before, _ := os.ReadFile(path)
	clock.advance(30 * time.Minute)
	d.seen(used.ID, deviceUse{Via: "lan", Addr: "192.168.1.20:5000"})
	if after, _ := os.ReadFile(path); string(after) != string(before) {
		t.Error("use within the hour was written down again")
	}

	clock.advance(80 * 24 * time.Hour)
	if _, ok, _ := d.check(idleCred); ok {
		t.Error("a device unused for 180 days is still recognised")
	}
	if _, ok, err := d.check(usedCred); !ok || err != nil {
		t.Errorf("a device used 80 days ago: %v %v; want recognised", ok, err)
	}
	if list := d.list(); len(list) != 1 || list[0].ID != used.ID {
		t.Errorf("devices: %+v; want the used one alone", list)
	}
	if list := newDeviceStore(path, clock.now).list(); len(list) != 1 || list[0].ID != used.ID {
		t.Errorf("devices after a restart: %+v; want the used one alone", list)
	}
	if exp := d.list()[0].expiresAt(); !exp.Equal(seenAt.Add(deviceUnusedLimit)) {
		t.Errorf("the used device expires %v; want 180 days after its last use", exp)
	}
}

// TestStrandedDevicesExpireAfter30Days: a device every one of whose hosts is
// an address this machine no longer has can never send its cookie here again,
// so it is stranded: listed as such, and removed after 30 days unused rather
// than 180, though not at once, as the address may come back. A device that
// has used a name, or whose hosts are not known (paired before they were
// kept), never strands; nor does one whose address comes back.
func TestStrandedDevicesExpireAfter30Days(t *testing.T) {
	clock := newTestClock()
	d, path := testDevices(t, clock)
	gone := map[string]bool{"192.168.1.11": true}
	d.hostGone = func(host string) bool { return gone[host] }
	add := func(name, host string) deviceRecord {
		rec, _, err := d.add(newDevice{Name: name, PairedBy: pairedByCode, Host: host})
		if err != nil {
			t.Fatal(err)
		}
		return rec
	}
	strandedPhone := add("Stranded", "192.168.1.11")
	moved := add("Moved", "192.168.1.11")
	d.seen(moved.ID, deviceUse{Via: "lan", Addr: "192.168.1.30:5000", Host: "juggler-mac.local:3939"})
	old := add("Old", "")
	back := add("Back", "192.168.1.12")

	stranded := func() []string {
		var out []string
		for _, rec := range d.list() {
			if d.stranded(rec) {
				out = append(out, rec.Name)
			}
		}
		return out
	}
	if got := stranded(); !slices.Equal(got, []string{"Stranded"}) {
		t.Fatalf("stranded %v; want the phone whose only host is gone", got)
	}
	if got := d.list()[1].Hosts; !slices.Equal(got, []string{"192.168.1.11", "juggler-mac.local"}) {
		t.Errorf("hosts after use at the name: %v; want the address it paired at, then the name", got)
	}

	gone["192.168.1.12"] = true
	clock.advance(29 * 24 * time.Hour)
	gone["192.168.1.12"] = false
	if n := len(d.list()); n != 4 {
		t.Fatalf("after 29 days: %d devices; want all 4, a stranded one included", n)
	}
	clock.advance(2 * 24 * time.Hour)
	var left []string
	for _, rec := range d.list() {
		left = append(left, rec.ID)
	}
	if want := []string{moved.ID, old.ID, back.ID}; !slices.Equal(left, want) {
		t.Errorf("after 31 days: %v; want the stranded phone (%s) removed and the rest kept, %v", left, strandedPhone.ID, want)
	}
	if strings.Contains(string(must(os.ReadFile(path))), strandedPhone.ID) {
		t.Error("the stranded phone is still in devices.json")
	}
}

// TestDevicesKeepingTheirCredentialNeverStrand: a device that keeps its
// credential itself and sends it as a Bearer one (the desktop app, the P2P
// bootstrap) can send it to whatever address this machine has, so it never
// strands, however its hosts were recorded; a browser's cookie, set for the
// one host, does.
func TestDevicesKeepingTheirCredentialNeverStrand(t *testing.T) {
	s, h, _ := pairingServer(t)
	s.devices.hostGone = func(string) bool { return true }
	app := pairDevice(t, h, lanPhone)
	_, got := mint(t, h, "", "", "/")
	if rec := redeem(h, lanLaptop, got.Code, false); rec.Code != http.StatusCreated {
		t.Fatalf("pair a browser: %d %s", rec.Code, rec.Body)
	}
	if rec := gateCall(h, lanPhone, "192.168.1.5:3939", "POST", "/api/pair/ticket", "", bearer(app)); rec.Code != http.StatusOK {
		t.Fatalf("the app's credential, at another address: %d", rec.Code)
	}
	var stranded []string
	for _, rec := range s.devices.list() {
		if s.devices.stranded(rec) {
			stranded = append(stranded, rec.UserAgent)
		}
	}
	if len(stranded) != 1 {
		t.Errorf("stranded: %d devices; want the browser alone", len(stranded))
	}
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}
