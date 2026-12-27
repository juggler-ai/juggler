//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package tailscalecli runs this machine's Tailscale CLI and reads what
// `tailscale status --json` says: the server, to know who this machine is
// signed in as, and the desktop app, to find the servers on its tailnet.
package tailscalecli

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Runner runs the Tailscale CLI with args, writing what it prints to stdout
// and stderr. It fails with ErrNotInstalled when there is none to run. A
// seam: tests give a fake.
type Runner func(ctx context.Context, stdout, stderr io.Writer, args ...string) error

// ErrNotInstalled is the CLI not being installed where it is looked for
// (Find).
var ErrNotInstalled = errors.New("no Tailscale CLI on this machine")

// CallTimeout bounds one call of the CLI (Call), so a daemon that never
// answers counts as one that is not there.
const CallTimeout = 10 * time.Second

// Call runs the CLI with args for what it prints, bounded by CallTimeout and
// ctx; a failure carries what it said.
func Call(ctx context.Context, run Runner, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, CallTimeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	if err := run(ctx, &stdout, &stderr, args...); err != nil {
		if said := strings.TrimSpace(stderr.String()); said != "" {
			return nil, fmt.Errorf("%w: %s", err, said)
		}
		return nil, err
	}
	return stdout.Bytes(), nil
}

// Run is the Tailscale CLI this machine has (Find).
func Run(ctx context.Context, stdout, stderr io.Writer, args ...string) error {
	path, env, ok := Find()
	if !ok {
		return ErrNotInstalled
	}
	cmd := exec.CommandContext(ctx, path, args...) //nolint:gosec // the Tailscale CLI, found in its known places, with fixed arguments
	cmd.Env = append(os.Environ(), env...)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	// Once ctx ends, a child the CLI left holding its output does not keep
	// the call waiting for it.
	cmd.WaitDelay = time.Second
	return cmd.Run()
}

// Find is where this machine's Tailscale CLI is, and what it must be run
// with: `tailscale` on PATH, else on macOS the app's own binary, which
// TAILSCALE_BE_CLI makes the CLI, else on Windows tailscale.exe under Program
// Files.
func Find() (path string, env []string, ok bool) {
	if p, err := exec.LookPath("tailscale"); err == nil {
		return p, nil, true
	}
	var candidates []string
	switch runtime.GOOS {
	case "darwin":
		const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
		if fileExists(app) {
			return app, []string{"TAILSCALE_BE_CLI=1"}, true
		}
	case "windows":
		for _, dir := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)")} {
			if dir != "" {
				candidates = append(candidates, filepath.Join(dir, "Tailscale", "tailscale.exe"))
			}
		}
	}
	for _, p := range candidates {
		if fileExists(p) {
			return p, nil, true
		}
	}
	return "", nil, false
}

// fileExists is whether path is a file.
func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

// Node is one machine on the tailnet as `tailscale status --json` names it:
// this one (Status.Self) or a peer.
type Node struct {
	// HostName is the name the machine gives itself; DNSName its MagicDNS
	// name, with a trailing dot.
	HostName string
	DNSName  string
	// TailscaleIPs are its tailnet addresses, IPv4 (100.x) and IPv6.
	TailscaleIPs []string
	// Online is whether it is connected to the tailnet now.
	Online bool
	// UserID is who owns it, a key of Status.User once stringified; a tagged
	// machine is owned by tagged-devices, which is no one's login.
	UserID int64
	// AltSharerUserID is who shared it into this tailnet when that is not its
	// owner, else 0.
	AltSharerUserID int64
	// Tags are its ACL tags, none for a machine owned by a person.
	Tags []string
	// OS is its operating system: "macOS", "linux", "windows", "iOS",
	// "android", ….
	OS string
	// ShareeNode is a machine of someone this machine's owner shared a
	// machine with, there only so that it can connect to what was shared.
	ShareeNode bool
}

// User is someone a machine on the tailnet belongs to.
type User struct {
	LoginName string
}

// Status is what `tailscale status --json` says, as far as Juggler reads it.
type Status struct {
	BackendState string
	// CurrentTailnet is the tailnet this machine is on; MagicDNSSuffix is its
	// suffix again, as older versions give it.
	CurrentTailnet *struct {
		MagicDNSSuffix string
	}
	MagicDNSSuffix string
	Self           *Node
	// Peer is every other machine on the tailnet, shared ones included, by
	// node key.
	Peer map[string]*Node
	// User is who the machines belong to, by stringified UserID.
	User map[string]User
}

// Login is the login of the user who owns n, "" for a tagged machine or one
// whose owner is not named.
func (st *Status) Login(n *Node) string {
	if n == nil || len(n.Tags) > 0 {
		return ""
	}
	return st.User[strconv.FormatInt(n.UserID, 10)].LoginName
}

// ParseStatus reads `tailscale status --json`'s output: an error when it is
// not that, or Tailscale is not running.
func ParseStatus(out []byte) (*Status, error) {
	var st Status
	if err := json.Unmarshal(out, &st); err != nil {
		return nil, fmt.Errorf("reading tailscale status: %w", err)
	}
	if st.BackendState != "Running" || st.Self == nil || st.Self.DNSName == "" {
		return nil, fmt.Errorf("tailscale is %s", cmp.Or(st.BackendState, "not running"))
	}
	return &st, nil
}

// ReadStatus is `tailscale status --json` (ParseStatus), or why not: the CLI
// not answering, or Tailscale not running.
func ReadStatus(ctx context.Context, run Runner) (*Status, error) {
	out, err := Call(ctx, run, "status", "--json")
	if err != nil {
		return nil, err
	}
	return ParseStatus(out)
}
