//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"juggler/internal/bundlelaunch"
	"juggler/internal/detach"
	"juggler/internal/jlog"
	"juggler/internal/logpaths"
	"juggler/internal/userpaths"
)

// Starter starts a machine server in the background and returns its process
// ID and a channel that closes when that process exits.
type Starter func() (pid int, exited <-chan struct{}, err error)

// ConnectOptions says where Connect looks for the machine server, and whether
// it may start one.
type ConnectOptions struct {
	// ConfigDir holds server.lock and server.json; "" is userpaths.ServerDir().
	ConfigDir string
	// Start, when set, is how Connect starts a server when none is running.
	// Without it, no server running is ErrNoServer.
	Start Starter
	// Signals, when set, ends a wait for a server that holds the lock but does
	// not answer: one arriving is a *WaitInterruptedError. A caller that
	// listens for Ctrl-C itself passes its channel, since the signal reaches
	// nothing else while Connect waits.
	Signals <-chan os.Signal
}

// WaitInterruptedError is Connect's answer when a signal ended its wait for a
// server that held the lock without answering. PID is the server the lock's
// record names, 0 when there is none.
type WaitInterruptedError struct {
	PID int
}

func (e *WaitInterruptedError) Error() string {
	if e.PID == 0 {
		return "stopped waiting for the Juggler server that holds this machine's lock to answer"
	}
	return fmt.Sprintf("stopped waiting for the Juggler server (pid %d) to answer or exit; if it never does, end it with `kill -9 %d`", e.PID, e.PID)
}

// connectWaiting is called each time Connect waits for a server that holds
// the lock but does not answer yet. A seam for tests.
var connectWaiting = func() {}

// connectPoll is how often Connect looks again while it waits, and
// statusProbeTimeout how long one status probe may take.
const (
	connectPoll        = 25 * time.Millisecond
	statusProbeTimeout = 2 * time.Second
)

// connectStarts is how many servers one Connect starts before giving up: one
// that loses the lock to a probe (MachineLock.held) is started again, one that
// keeps exiting is not.
const connectStarts = 3

// DetachedStarter is the Starter for bin, this machine's juggler: it runs
// `bin serve --implicit --started-by <pid>` so the server outlives whoever
// started it, with stdio on the null device. Its address is read from
// server.json, never from its output.
//
// When bin is the executable of a macOS app bundle (JugglerServer.app in
// Juggler.app), the bundle is launched through LaunchServices as a launch of
// its own (see the bundlelaunch package). Started as the desktop app's child,
// the server and its session children would be filed under the app's launch,
// and the first of them to check in as an app would take the launch the Dock
// is waiting on. Otherwise, or should LaunchServices refuse, it is started
// detached (see the detach package).
func DetachedStarter(bin string) Starter {
	return func() (int, <-chan struct{}, error) {
		args := []string{"serve", "--implicit", "--started-by", strconv.Itoa(os.Getpid())}
		if bundle, ok := bundlelaunch.Bundle(bin); ok {
			pid, exited, err := bundlelaunch.Start(bundle, args, os.Environ())
			if err == nil {
				return pid, exited, nil
			}
			jlog.Error("start the Juggler server through LaunchServices: %v; starting it as a child instead", err)
		}
		cmd, err := detach.Start(detach.Command(bin, args...))
		if err != nil {
			return 0, nil, fmt.Errorf("start the Juggler server: %w", err)
		}
		exited := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			close(exited)
		}()
		return cmd.Process.Pid, exited, nil
	}
}

// Connect finds this machine's server, or with opts.Start starts one, and
// returns a client of it once it answers. It classifies what server.json and
// the lock say:
//
//   - server.json names an address that answers /api/server/status with its
//     token: that is the server.
//   - The lock is held but nothing answers yet — a server between taking the
//     lock and recording its address, or shutting down: wait for it to answer
//     or to let the lock go, which it does when it exits.
//   - The lock is held and the address it recorded is answered by something
//     that is not that server (notTheServer): an error, since the holder would
//     never be heard from there.
//   - Otherwise there is no server to wait for (server.json is missing, or left
//     by a server that died). Start one, unless one this call started is still
//     on its way up, and wait for it while it lives. Of two clients starting at
//     once, one server wins the lock; the other exits, and its client waits for
//     the winner like any other.
//
// No wait is bounded by a clock: each lasts while the process it waits on
// lives (worthWaiting), or until opts.Signals delivers. Without opts.Start, no
// server to wait for is ErrNoServer.
func Connect(opts ConnectOptions) (*Client, error) {
	dir := opts.ConfigDir
	if dir == "" {
		dir = userpaths.ServerDir()
	}
	lock := NewMachineLock(dir)
	// The server this call started, and its channel that closes when it exits.
	var oursPID int
	var ours <-chan struct{}
	starts := 0
	for {
		info := lock.readInfo()
		var refused error
		if info != nil && info.Addr != "" {
			c, pid, err := probeStatus(info)
			if err == nil {
				c.Started = oursPID != 0 && pid == oursPID
				return c, nil
			}
			if notTheServer(err) {
				refused = err
			}
		}
		state := lock.probe()
		// The holder records its address once it listens and serves straight
		// after, so a refusal from the address it recorded is something else
		// answering there. The holder lives on, and waiting for it would never
		// end. The record is read again so a holder that has just replaced it is
		// not blamed for its predecessor's address.
		if refused != nil && state == lockHeld && sameServerInfo(lock.readInfo(), info) {
			return nil, fmt.Errorf("server.json names %s for the Juggler server (pid %d), but what answers there is not it: %w", info.Addr, info.PID, refused)
		}
		if !worthWaiting(info, state, ours) {
			if opts.Start == nil {
				if info != nil && info.Addr != "" {
					return nil, fmt.Errorf("%w (server.json names %s, which is not answering)", ErrNoServer, info.Addr)
				}
				return nil, ErrNoServer
			}
			if starts == connectStarts {
				return nil, fmt.Errorf("the Juggler server did not start (%d attempts); see %s", starts, serveLogPath())
			}
			starts++
			pid, exited, err := opts.Start()
			if err != nil {
				return nil, err
			}
			oursPID, ours = pid, exited
		}
		connectWaiting()
		select {
		case <-opts.Signals:
			e := &WaitInterruptedError{}
			if info != nil {
				e.PID = info.PID
			}
			return nil, e
		case <-time.After(connectPoll):
		}
	}
}

// worthWaiting reports whether a server that does not answer yet is on its way
// to answering, or to letting the lock go: the server this Connect started
// (ours, nil for none) has not exited, or the lock is held. A held lock is a
// live holder — the OS lets a lock go with the process that held it — and that
// holder is the process server.json names once it has recorded itself, which
// it does straight after taking the lock. A lock that cannot be probed falls
// back on that record: waited on while the process it names lives.
func worthWaiting(info *ServerInfo, lock lockState, ours <-chan struct{}) bool {
	switch {
	case ours != nil && !closed(ours):
		return true
	case lock == lockHeld:
		return true
	case lock == lockUnknown:
		return info != nil && processAlive(info.PID)
	default:
		return false
	}
}

// closed reports whether ch has been closed.
func closed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// probeStatus asks the server info names for its status, with its token, and
// returns a client of it, and its process ID, when it answers; otherwise the
// error says what happened instead.
func probeStatus(info *ServerInfo) (*Client, int, error) {
	c := &Client{addr: info.Addr, token: info.Token, http: &http.Client{Timeout: statusProbeTimeout}}
	var st statusResponse
	if err := c.do(http.MethodGet, "/status", nil, &st); err != nil {
		return nil, 0, err
	}
	if st.Status != "ok" {
		return nil, 0, fmt.Errorf("the status answered was %q, not \"ok\"", st.Status)
	}
	c.http = &http.Client{Timeout: cliTimeout}
	// A server from before builds were told apart reports none, and is
	// known by its version alone.
	c.Version, c.Build, c.Implicit, c.AppStarted, c.PID = st.Version, cmp.Or(st.Build, st.Version), st.Implicit, st.AppStarted, st.PID
	return c, st.PID, nil
}

// notTheServer reports whether a status probe's err is an answer no machine
// server gives its own token: an HTTP refusal other than a shutdown's 503
// (ServerGoing), or a status other than "ok". No answer at all — refused,
// reset, timed out — is a server not up yet, or going, and is not this.
func notTheServer(err error) bool {
	var r *refusalError
	if errors.As(err, &r) {
		return r.status != http.StatusServiceUnavailable
	}
	return !errors.Is(err, ErrNoServer) && !errors.Is(err, ErrServerSlow)
}

// sameServerInfo reports whether a and b record the same server.
func sameServerInfo(a, b *ServerInfo) bool {
	return a != nil && b != nil && a.PID == b.PID && a.Addr == b.Addr && a.Token == b.Token
}

// serveLogPath is where `juggler serve` logs.
func serveLogPath() string {
	return filepath.Join(logpaths.LogDir(), "serve.log")
}

// Client calls a machine server's control API.
type Client struct {
	addr  string
	token string
	http  *http.Client
	// Version is the server's build version, Implicit whether a client
	// started it on demand (serve --implicit), and PID its process.
	Version string
	// Build is which build of Version the server is (BuildOf): a client uses
	// a server only of its own build.
	Build    string
	Implicit bool
	// AppStarted is whether the desktop app started the server
	// (statusResponse.AppStarted), rather than someone at a terminal.
	AppStarted bool
	PID        int
	// Started is whether the Connect that returned this client started the
	// server.
	Started bool
	// beatEvery is how often an attachment of this client beats; zero is
	// attachBeatEvery.
	beatEvery time.Duration
	// beaten, when set, is told each beat the server answered.
	beaten func(id string)
	// attachPID is the process an attachment of this client names; zero is
	// this process.
	attachPID int
}

// Addr is the server's host:port.
func (c *Client) Addr() string { return c.addr }

// SessionURL is where a session is served on this server: its project's link.
func (c *Client) SessionURL(s Session) string {
	return "http://" + c.addr + s.Link
}

// OpenSession opens (or finds) the session for project, an absolute folder,
// and returns it once it is running, with whether this call spawned it. A
// spawn already in flight for the project is waited for, and is another
// caller's; a session that is not running then — its spawn failed, or it is
// waiting to restart after a crash — is an error.
//
// The call has no timeout of its own: it lasts while the server works on it,
// which bounds every wait in an open itself (a stopping child's exit, a spawn
// — each for as long as the child makes progress, childProgressWindow). A server that dies meanwhile drops the
// connection, which ends the call as ErrNoServer.
func (c *Client) OpenSession(project string) (sess Session, opened bool, err error) {
	return c.OpenSessionFor(project, nil)
}

// OpenSessionFor is OpenSession for a window this client is about to load
// the session in, holding att, its attachment to the server: the server keeps
// the session for the window's first request while att stands, however long a
// slow machine takes to make it, where otherwise it would retire a session
// nothing has viewed within its grace. A nil att is OpenSession.
func (c *Client) OpenSessionFor(project string, att *Attachment) (sess Session, opened bool, err error) {
	body := map[string]any{"project": project, "wait": true}
	if att != nil && att.id != "" {
		body["attachment"] = att.id
	}
	untimed := &http.Client{Transport: c.http.Transport}
	status, err := c.sendWith(untimed, http.MethodPost, "/sessions", body, &sess)
	if err != nil {
		return Session{}, false, err
	}
	switch sess.State {
	case SessionRunning:
		return sess, status == http.StatusCreated, nil
	case SessionRestarting:
		return sess, false, fmt.Errorf("the session for %s is restarting after a crash (%s); try again shortly", project, sess.Error)
	default:
		if sess.Error != "" {
			return sess, false, errors.New(sess.Error)
		}
		return sess, false, fmt.Errorf("the session for %s is %s", project, sess.State)
	}
}

// StopSession stops the session id.
func (c *Client) StopSession(id string) error {
	return c.do(http.MethodDelete, "/sessions/"+id, nil, nil)
}

// ListSessions returns the sessions the server runs.
func (c *Client) ListSessions() ([]Session, error) {
	var list []Session
	if err := c.do(http.MethodGet, "/sessions", nil, &list); err != nil {
		return nil, err
	}
	return list, nil
}

// Shutdown asks the server to shut down, every session with it. A server
// already gone, or on its way, has done as asked.
func (c *Client) Shutdown() error {
	if err := c.do(http.MethodPost, "/shutdown", nil, nil); err != nil && !ServerGoing(err) {
		return err
	}
	return nil
}

// AwaitGone returns once the server c reaches has stopped answering, after a
// shutdown it was asked for. It follows the server's progress: a server stops
// answering as soon as its drain begins, and Connect then waits out the rest of
// the drain on the lock. A server too slow to answer in time is still there.
func (c *Client) AwaitGone() {
	for {
		err := c.do(http.MethodGet, "/status", nil, nil)
		if err != nil && !errors.Is(err, ErrServerSlow) {
			return
		}
		time.Sleep(connectPoll)
	}
}

// do sends one control-API request and decodes a JSON answer into out (when
// non-nil), as send does.
func (c *Client) do(method, path string, body, out any) error {
	_, err := c.send(method, path, body, out)
	return err
}

// send sends one control-API request, decodes a JSON answer into out (when
// non-nil), and returns the status it was answered with. A server that cannot
// be reached is reported as no server at all, one that did not answer within
// the client's timeout as slow (unanswered), and one that refuses says why
// (*refusalError).
func (c *Client) send(method, path string, body, out any) (int, error) {
	return c.sendWith(c.http, method, path, body, out)
}

// sendWith is send over hc.
func (c *Client) sendWith(hc *http.Client, method, path string, body, out any) (int, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, "http://"+c.addr+"/api/server"+path, rd) //nolint:noctx // bounded by hc's timeout, or by the server's progress (OpenSession)
	if err != nil {
		return 0, err
	}
	req.Header.Set(TokenHeader, c.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := hc.Do(req)
	if err != nil {
		return 0, unanswered(c.addr, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return resp.StatusCode, responseError(resp)
	}
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if out != nil && len(data) > 0 {
		return resp.StatusCode, json.Unmarshal(data, out)
	}
	return resp.StatusCode, nil
}

// refusalError is a control-API refusal: its status, and what it says. A
// refused conditional shutdown also says what the server holds (occupancy); a
// refused quiet relaunch, the work that runs (busy); a refused open, whether
// only a relaunch can open it (relaunchNeeded).
type refusalError struct {
	status         int
	text           string
	occupancy      *Occupancy
	busy           *BusyWork
	relaunchNeeded bool
}

func (e *refusalError) Error() string { return e.text }

// responseError is the error a control-API refusal says: the error field of
// its JSON body, or the body itself. A refused open's body is the session's
// record, whose error field says why.
func responseError(resp *http.Response) error {
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var body struct {
		Error          string     `json:"error"`
		Occupancy      *Occupancy `json:"occupancy"`
		Running        *BusyWork  `json:"running"`
		RelaunchNeeded bool       `json:"relaunchNeeded"`
	}
	if json.Unmarshal(data, &body) == nil && body.Error != "" {
		return &refusalError{status: resp.StatusCode, text: body.Error, occupancy: body.Occupancy, busy: body.Running, relaunchNeeded: body.RelaunchNeeded}
	}
	return &refusalError{status: resp.StatusCode, text: strings.TrimSpace(string(data))}
}

// RelaunchNeeded reports whether err is the server's refusal to open a
// session whose child is another build than the server's: one only relaunching
// the server takes up.
func RelaunchNeeded(err error) bool {
	var r *refusalError
	return errors.As(err, &r) && r.relaunchNeeded
}

// ErrServerSlow is a call the server did not answer within the client's
// timeout. The server was reached, so it is there, only slow: it is neither
// gone nor going (ServerGoing), and Connect again would find the same one.
var ErrServerSlow = errors.New("the Juggler server did not answer in time")

// unanswered is the error for a request to the server at addr that got no
// answer (err): a timeout is ErrServerSlow; anything else — refused, reset,
// closed — is a server that is not there, ErrNoServer.
func unanswered(addr string, err error) error {
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		return fmt.Errorf("%w (the server at %s: %v)", ErrServerSlow, addr, err)
	}
	return fmt.Errorf("%w (server.json names %s, which is not answering)", ErrNoServer, addr)
}

// ServerGoing reports whether err says the server is gone or on its way out:
// it could not be reached (ErrNoServer), or refused because it is shutting
// down (503). Either way, Connect again finds out what is there now. A server
// that was slow to answer (ErrServerSlow) is neither.
func ServerGoing(err error) bool {
	var r *refusalError
	return errors.Is(err, ErrNoServer) || (errors.As(err, &r) && r.status == http.StatusServiceUnavailable)
}
