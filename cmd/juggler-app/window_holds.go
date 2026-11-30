//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

import (
	"net/url"
	"strings"
	"time"

	"juggler/cmd/juggler/machineserver"
)

// Every window showing a session on this machine's server holds that
// session's project through the app's attachment (machineserver.Client.
// HoldProject). The server retires a session that has gone the grace with no
// viewer, and a viewer is a page's socket — which a window behind others, or
// on a sleeping machine, loses when its page's timers are starved and its
// session closes the socket it no longer hears from. Without the hold, such a
// window wakes to a session retired under it ("This session stopped"). The
// app's own process is not starved that way, and its attachment ends only with
// it, so the hold lasts exactly as long as the window shows the session.
//
// One goroutine (startWindowHolds) owns the holds and brings them in line
// with the windows whenever it is kicked: a window shows something new
// (showView), opens or closes, or the attachment lands or ends. Holds of an
// attachment that ended ended with it on the server.

// windowHoldRetry is how soon a hold the server would not take is asked for
// again. A cadence for the retry, not a deadline: nothing gives up.
const windowHoldRetry = 5 * time.Second

// heldProject is one window's hold on one project key.
type heldProject struct {
	window, key string
}

// windowHoldState is the hold goroutine's own: the attachment its holds were
// taken on, the client that took them, and each hold's id.
type windowHoldState struct {
	att  *machineserver.Attachment
	c    *machineserver.Client
	held map[heldProject]string
}

// startWindowHolds starts the goroutine that owns the window holds.
func (a *appState) startWindowHolds() {
	a.holdKick = make(chan struct{}, 1)
	a.holdSync = make(chan chan struct{})
	go func() {
		st := &windowHoldState{held: map[heldProject]string{}}
		for {
			var done chan struct{}
			select {
			case <-a.holdKick:
			case done = <-a.holdSync:
			}
			if a.reconcileWindowHolds(st) {
				time.AfterFunc(windowHoldRetry, a.kickWindowHolds)
			}
			if done != nil {
				close(done)
			}
		}
	}()
}

// kickWindowHolds has the holds brought in line with the windows, without
// waiting: kicks while one is pending are that one.
func (a *appState) kickWindowHolds() {
	if a.holdKick == nil {
		return
	}
	select {
	case a.holdKick <- struct{}{}:
	default:
	}
}

// syncWindowHolds brings the holds in line with the windows and returns once
// it has.
func (a *appState) syncWindowHolds() {
	done := make(chan struct{})
	a.holdSync <- done
	<-done
}

// reconcileWindowHolds takes a hold for each window showing a session on the
// server the app is attached to, and lets go of each hold whose window no
// longer shows that project. It reports whether a hold failed, to be tried
// again. An app that has let its server go — quitting — holds nothing more:
// its attachment's end takes its holds with it.
func (a *appState) reconcileWindowHolds(st *windowHoldState) (retry bool) {
	var c *machineserver.Client
	var att *machineserver.Attachment
	quitting := false
	a.withConn(func(cs *connState) {
		quitting = cs.closed
		if cs.live() {
			c, att = cs.client, cs.att
		}
	})
	if quitting {
		return false
	}
	if att != st.att {
		// The holds taken on the attachment before went with it.
		st.att, st.c, st.held = att, c, map[heldProject]string{}
	}
	if att == nil {
		return false
	}
	on := procOf(c)
	want := map[heldProject]bool{}
	a.reg(func(rs *regState) {
		for id, e := range rs.windows {
			if key := localSessionKey(e.view, on); key != "" && !e.closing {
				want[heldProject{id, key}] = true
			}
		}
	})
	for hp, hold := range st.held {
		if want[hp] {
			continue
		}
		if err := c.ReleaseHold(att, hold); err != nil {
			logf("window %s: letting go of its hold on %s: %v", hp.window, hp.key, err)
			retry = true
			continue
		}
		delete(st.held, hp)
		logf("window %s: let go of its hold on %s", hp.window, hp.key)
	}
	for hp := range want {
		if _, ok := st.held[hp]; ok {
			continue
		}
		hold, err := c.HoldProject(att, hp.key)
		if err != nil {
			logf("window %s: holding %s: %v", hp.window, hp.key, err)
			retry = true
			continue
		}
		st.held[hp] = hold
		logf("window %s: holding %s while it shows it", hp.window, hp.key)
	}
	return retry
}

// localSessionKey is the project key of the session v shows on on, this
// machine's server process the app is attached to — the <key> of its page's
// /p/<key> — or "" when v shows no session there: a server by URL, a
// stand-in, a server's own page, or a page served by another process.
func localSessionKey(v windowView, on serverProc) string {
	if v.standIn != nil || v.spec.isURL() || v.framed != "" || v.server.addr != on.addr || v.server.pid != on.pid {
		return ""
	}
	u, err := url.Parse(v.serverURL)
	if err != nil {
		return ""
	}
	key, ok := strings.CutPrefix(strings.Trim(u.Path, "/"), "p/")
	if !ok || key == "" || strings.Contains(key, "/") {
		return ""
	}
	return key
}
