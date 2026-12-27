//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"juggler/internal/atomicio"
	"juggler/internal/jlog"
)

// deviceCredentialPrefix begins every paired device's credential:
// jdv1_<device id>_<secret>. The prefix says which checker it is for.
const deviceCredentialPrefix = "jdv1_"

// deviceUnusedLimit is how long a paired device may go unused before it is
// removed. A constant, not a setting: the list shows each device's date.
const deviceUnusedLimit = 180 * 24 * time.Hour

// strandedUnusedLimit is how long a stranded device (deviceStore.stranded)
// may go unused before it is removed: not at once, as a router often hands an
// address back, but long before deviceUnusedLimit.
const strandedUnusedLimit = 30 * 24 * time.Hour

// deviceSeenEvery is how often a device's use is written down at most.
const deviceSeenEvery = time.Hour

// deviceHostsLimit is how many hosts a device's record keeps, the latest.
const deviceHostsLimit = 8

// How a device came to be paired (deviceRecord.PairedBy).
const (
	pairedByCode     = "code"
	pairedByRequest  = "request"
	pairedByAdded    = "added"
	pairedByPassword = "password"
)

// deviceRecord is one paired device as devices.json keeps it. The credential
// itself is never kept: only the SHA-256 of its secret, which is random, so
// no slow hash is needed.
type deviceRecord struct {
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	SecretHash string    `json:"secretHash"`
	CreatedAt  time.Time `json:"createdAt"`
	LastSeenAt time.Time `json:"lastSeenAt,omitzero"`
	// LastSeenVia is how it last came in (an ingress kind), LastAddr from
	// where, UserAgent what it said it was when it paired.
	LastSeenVia string `json:"lastSeenVia,omitempty"`
	LastAddr    string `json:"lastAddr,omitempty"`
	UserAgent   string `json:"userAgent,omitempty"`
	// AddedBy is the device that added this one, or "" for this machine, and
	// AddedByName what that device was called then, kept once it is removed.
	AddedBy     string `json:"addedBy,omitempty"`
	AddedByName string `json:"addedByName,omitempty"`
	// PairedBy is how it was paired (pairedByCode and the rest), "" for one
	// paired before that was kept.
	PairedBy string `json:"pairedBy,omitempty"`
	// Hosts are the hosts (hostKey) its credential has been used at, the
	// latest deviceHostsLimit: a browser's cookie is for one host alone, so
	// these are where it can still be sent from.
	Hosts []string `json:"hosts,omitempty"`
	// KeepsCredential is a device that keeps its credential itself and sends
	// it as a Bearer one (the desktop app, the P2P bootstrap): it was asked
	// for back when it paired, or has been sent so. Such a device can send it
	// to whatever address this machine has, so it never strands.
	KeepsCredential bool `json:"keepsCredential,omitempty"`
}

// lastUsed is when the device was last used, or paired if never since.
func (d deviceRecord) lastUsed() time.Time {
	if d.LastSeenAt.After(d.CreatedAt) {
		return d.LastSeenAt
	}
	return d.CreatedAt
}

// expiresAt is when the device is removed unless it is used before, if it
// is not stranded (deviceStore.expiresAt).
func (d deviceRecord) expiresAt() time.Time { return d.lastUsed().Add(deviceUnusedLimit) }

// hostKey is a Host header's host as a device's record keeps it: lower case,
// without its port or an IPv6 literal's brackets.
func hostKey(host string) string {
	return strings.ToLower(strings.Trim(addrHost(host), "[]"))
}

// devicesFile is devices.json.
type devicesFile struct {
	// OwnerID is the stable id of the machine's owner, the principal every
	// paired device acts as.
	OwnerID string         `json:"ownerId"`
	Devices []deviceRecord `json:"devices"`
}

// deviceStore is the machine's paired devices: ~/.juggler/devices.json, read
// on first use and written whole, through a temp file renamed over it, readable
// by the user alone. A device unused for deviceUnusedLimit is dropped as the
// file is read or written, and refused meanwhile. Safe for concurrent use.
type deviceStore struct {
	path string
	now  func() time.Time
	// hostGone is whether a host (hostKey) is an address this machine no
	// longer has (Server.hostGone); nil strands no device.
	hostGone func(host string) bool

	// lock is held, by a send, around every read and change of what follows.
	lock   chan struct{}
	loaded bool
	// broken is a file that exists but could not be read: every credential is
	// refused, and nothing is written over it, until it can be.
	broken error
	file   devicesFile
}

// newDeviceStore is the store kept at path, on the clock now.
func newDeviceStore(path string, now func() time.Time) *deviceStore {
	if now == nil {
		now = time.Now
	}
	return &deviceStore{path: path, now: now, lock: make(chan struct{}, 1)}
}

// hold takes the store's lock, and returns its release.
func (d *deviceStore) hold() func() {
	d.lock <- struct{}{}
	return func() { <-d.lock }
}

// load reads the file, once. Called with the lock held. A file that does not exist
// is a store with no devices and no owner yet.
func (d *deviceStore) load() error {
	if d.loaded {
		return nil
	}
	wasBroken := d.broken != nil
	d.broken = nil
	d.file = devicesFile{}
	data, err := atomicio.RobustReadFile(d.path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		d.broken = err
	default:
		if err := json.Unmarshal(data, &d.file); err != nil {
			d.broken = fmt.Errorf("%s: %w", d.path, err)
		}
	}
	if d.broken != nil {
		if !wasBroken {
			jlog.Error("[machineserver] reading paired devices: %v; every device is refused until it can be read", d.broken)
		}
		return d.broken
	}
	d.loaded = true
	if d.prune() {
		if err := d.write(); err != nil {
			jlog.Error("[machineserver] dropping unused devices: %v", err)
		}
	}
	return nil
}

// stranded is whether rec can no longer be used here: it has hosts, and
// every one is gone (hostGone). A browser's cookie is sent to the host it was
// set for alone, so a device paired at an address this machine has lost has
// no way to send it. One whose hosts are not known, that has used a name, or
// that keeps its credential itself (KeepsCredential), never strands.
func (d *deviceStore) stranded(rec deviceRecord) bool {
	if d.hostGone == nil || rec.KeepsCredential || len(rec.Hosts) == 0 {
		return false
	}
	for _, h := range rec.Hosts {
		if !d.hostGone(h) {
			return false
		}
	}
	return true
}

// expiresAt is when rec is removed unless it is used before:
// strandedUnusedLimit after its last use while it is stranded, else
// deviceUnusedLimit.
func (d *deviceStore) expiresAt(rec deviceRecord) time.Time {
	if d.stranded(rec) {
		return rec.lastUsed().Add(strandedUnusedLimit)
	}
	return rec.expiresAt()
}

// prune drops every device past expiresAt, and reports whether it dropped
// any. Called with the lock held.
func (d *deviceStore) prune() bool {
	now := d.now()
	before := len(d.file.Devices)
	d.file.Devices = slices.DeleteFunc(d.file.Devices, func(r deviceRecord) bool { return !now.Before(d.expiresAt(r)) })
	return len(d.file.Devices) != before
}

// write replaces the file with the store as it stands, unused devices
// dropped first. Called with the lock held, the store loaded.
func (d *deviceStore) write() error {
	d.prune()
	if d.file.Devices == nil {
		d.file.Devices = []deviceRecord{}
	}
	data, err := json.MarshalIndent(d.file, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(d.path), 0o700); err != nil {
		return err
	}
	return atomicio.WriteFile(d.path, data, 0o600)
}

// randomHex is n random bytes, in hex.
func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("machineserver: crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// hashSecret is the SHA-256 of a device's secret, as the store keeps it.
func hashSecret(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// parseDeviceCredential splits jdv1_<id>_<secret>. The id is hex, so the
// first underscore after the prefix ends it; the secret, base64url, may hold
// more.
func parseDeviceCredential(cred string) (id, secret string, ok bool) {
	rest, ok := strings.CutPrefix(cred, deviceCredentialPrefix)
	if !ok {
		return "", "", false
	}
	id, secret, ok = strings.Cut(rest, "_")
	return id, secret, ok && id != "" && secret != ""
}

// ownerID is the machine owner's stable id, made and saved the first time it
// is asked for (a device paired, or the owner let in by Tailscale).
func (d *deviceStore) ownerID() (string, error) {
	defer d.hold()()
	if err := d.load(); err != nil {
		return "", err
	}
	if d.file.OwnerID != "" {
		return d.file.OwnerID, nil
	}
	d.file.OwnerID = "owner_" + randomHex(12)
	if err := d.write(); err != nil {
		d.file.OwnerID = ""
		return "", err
	}
	return d.file.OwnerID, nil
}

// newDevice is a device to pair: its Name, what it said it was (UserAgent),
// the device that AddedBy it ("" for this machine) and that one's
// AddedByName, how it is PairedBy, the Host it pairs at ("" for none, such as
// a script's), and whether it KeepsCredential itself.
type newDevice struct {
	Name, UserAgent, AddedBy, AddedByName, PairedBy, Host string
	KeepsCredential                                       bool
}

// add pairs nd, and returns its record and the credential that proves it —
// the one time the credential exists outside the device.
func (d *deviceStore) add(nd newDevice) (deviceRecord, string, error) {
	defer d.hold()()
	if err := d.load(); err != nil {
		return deviceRecord{}, "", err
	}
	if d.file.OwnerID == "" {
		d.file.OwnerID = "owner_" + randomHex(12)
	}
	secretBytes := make([]byte, 32)
	if _, err := rand.Read(secretBytes); err != nil {
		panic("machineserver: crypto/rand failed: " + err.Error())
	}
	secret := base64.RawURLEncoding.EncodeToString(secretBytes)
	rec := deviceRecord{
		ID:          randomHex(8),
		Name:        nd.Name,
		SecretHash:  hashSecret(secret),
		CreatedAt:   d.now(),
		UserAgent:   nd.UserAgent,
		AddedBy:     nd.AddedBy,
		AddedByName: nd.AddedByName,
		PairedBy:    nd.PairedBy,

		KeepsCredential: nd.KeepsCredential,
	}
	if h := hostKey(nd.Host); h != "" {
		rec.Hosts = []string{h}
	}
	d.file.Devices = append(d.file.Devices, rec)
	if err := d.write(); err != nil {
		d.file.Devices = d.file.Devices[:len(d.file.Devices)-1]
		return deviceRecord{}, "", err
	}
	return rec, deviceCredentialPrefix + rec.ID + "_" + secret, nil
}

// errUnknownDevice refuses a device credential that names no paired device,
// or the wrong secret for one.
var errUnknownDevice = errors.New("not a paired device's credential")

// check answers the device a credential proves. A credential that is not a
// device's passes (false, no error); one that is, but names no device paired
// and in use, or the wrong secret, is refused with an error.
func (d *deviceStore) check(cred string) (deviceRecord, bool, error) {
	if !strings.HasPrefix(cred, deviceCredentialPrefix) {
		return deviceRecord{}, false, nil
	}
	id, secret, ok := parseDeviceCredential(cred)
	if !ok {
		return deviceRecord{}, false, errUnknownDevice
	}
	want := hashSecret(secret)
	defer d.hold()()
	if err := d.load(); err != nil {
		return deviceRecord{}, false, err
	}
	for _, rec := range d.file.Devices {
		if rec.ID != id {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(rec.SecretHash), []byte(want)) != 1 || !d.now().Before(d.expiresAt(rec)) {
			return deviceRecord{}, false, errUnknownDevice
		}
		return rec, true, nil
	}
	return deviceRecord{}, false, errUnknownDevice
}

// deviceUse is one use of a device's credential: over Via (an ingress kind)
// from Addr, at Host (a Host header's, "" for none), sent as a Bearer one or
// not.
type deviceUse struct {
	Via, Addr, Host string
	Bearer          bool
}

// seen records that device id was used just now, as use says, written down at
// most every deviceSeenEvery unless it came another way, to a host not yet
// recorded, or as a Bearer credential for the first time. A failure to write
// is logged: it costs only the date in the list.
func (d *deviceStore) seen(id string, use deviceUse) {
	defer d.hold()()
	if d.load() != nil {
		return
	}
	now := d.now()
	for i := range d.file.Devices {
		rec := &d.file.Devices[i]
		if rec.ID != id {
			continue
		}
		h := hostKey(use.Host)
		newHost := h != "" && !slices.Contains(rec.Hosts, h)
		keeps := use.Bearer && !rec.KeepsCredential
		if now.Sub(rec.LastSeenAt) < deviceSeenEvery && rec.LastSeenVia == use.Via && rec.LastAddr == use.Addr && !newHost && !keeps {
			return
		}
		rec.LastSeenAt, rec.LastSeenVia, rec.LastAddr = now, use.Via, use.Addr
		rec.KeepsCredential = rec.KeepsCredential || use.Bearer
		if newHost {
			rec.Hosts = append(rec.Hosts, h)
			if len(rec.Hosts) > deviceHostsLimit {
				rec.Hosts = slices.Clone(rec.Hosts[len(rec.Hosts)-deviceHostsLimit:])
			}
		}
		if err := d.write(); err != nil {
			jlog.Error("[machineserver] recording a device's use: %v", err)
		}
		return
	}
}

// list is every paired device still in use, in the order paired.
func (d *deviceStore) list() []deviceRecord {
	defer d.hold()()
	if d.load() != nil {
		return nil
	}
	if d.prune() {
		if err := d.write(); err != nil {
			jlog.Error("[machineserver] dropping unused devices: %v", err)
		}
	}
	return slices.Clone(d.file.Devices)
}

// errNoSuchDevice is a rename of a device not paired.
var errNoSuchDevice = errors.New("no such device")

// rename names device id anew.
func (d *deviceStore) rename(id, name string) error {
	defer d.hold()()
	if err := d.load(); err != nil {
		return err
	}
	for i := range d.file.Devices {
		if d.file.Devices[i].ID == id {
			old := d.file.Devices[i].Name
			d.file.Devices[i].Name = name
			if err := d.write(); err != nil {
				d.file.Devices[i].Name = old
				return err
			}
			return nil
		}
	}
	return errNoSuchDevice
}

// removeWhere unpairs every device del picks, and returns their ids. The
// devices one added stay. A failure to write keeps them, logged: a removal
// that did not last must not look as though it did. Server.unpair is what
// removes a device and ends what it holds open.
func (d *deviceStore) removeWhere(del func(deviceRecord) bool) []string {
	defer d.hold()()
	if d.load() != nil {
		return nil
	}
	var gone []string
	kept := make([]deviceRecord, 0, len(d.file.Devices))
	for _, rec := range d.file.Devices {
		if del(rec) {
			gone = append(gone, rec.ID)
		} else {
			kept = append(kept, rec)
		}
	}
	if len(gone) == 0 {
		return nil
	}
	before := d.file.Devices
	d.file.Devices = kept
	if err := d.write(); err != nil {
		jlog.Error("[machineserver] removing paired devices: %v", err)
		d.file.Devices = before
		return nil
	}
	return gone
}
