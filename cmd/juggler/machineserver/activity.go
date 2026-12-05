//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"juggler/internal/apipaths"
)

// activityPollInterval is how often each session child is asked whether a
// turn is running.
const activityPollInterval = 2 * time.Second

// retireRetryMax caps the wait between retirement requests to a session whose
// child keeps refusing — one held by an approval nobody is there to give.
const retireRetryMax = 30 * time.Second

// activityHTTP asks children for their activity. Its timeout keeps one stuck
// child from stalling its poller past a couple of intervals. A poll given up
// on stops nothing: the child counts as busy (Session.Unanswered) until a
// later poll answers, so a healthy child too loaded to answer in time only
// delays a relaunch.
var activityHTTP = &http.Client{Timeout: activityPollInterval}

// pollActivity asks c, every interval, whether it is running a turn and
// records the answer on session id (Session.Busy, Session.LastActive,
// Session.Conversations, Session.BackgroundTasks). It
// returns when c exits. A poll that fails records only that it went
// unanswered (Session.Unanswered): an unreachable child is either gone — which
// its supervisor records — or stuck, and a stuck child keeps what it was last
// seen to be rather than turning idle under a turn, while a decision that
// would stop its work counts it as busy until it answers again.
//
// Each answer carries the revision of the child's attention report, which is
// fetched and recorded (Session.Attention) whenever the revision has moved
// since the last report recorded, and once at the start. A child that serves
// no report is asked again only when its revision moves.
//
// A session that has had no viewer for the grace is asked to retire (retire),
// unless the poll found a turn or a background task running, either of which
// would refuse. A refusal — an approval wait, queued work — is asked again
// after a wait that doubles, up to retireRetryMax, and starts again from every
// once a turn or a task is seen.
func (s *Server) pollActivity(id string, c *child, every time.Duration) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	var retryAt time.Time
	retryAfter := every
	var attentionRev uint64
	attentionKnown := false
	for {
		select {
		case <-c.exited:
			return
		case <-tick.C:
		}
		activity, err := childActivity(c)
		if err != nil {
			s.reg.setUnanswered(id, c)
			continue
		}
		now := time.Now()
		s.reg.setActivity(id, c, activity, now)
		if !attentionKnown || activity.AttentionRev != attentionRev {
			report, err := childAttention(c)
			switch {
			case err == nil:
				s.reg.setAttention(id, c, report)
				attentionRev, attentionKnown = report.Rev, true
			case errors.Is(err, errNoAttention):
				attentionRev, attentionKnown = activity.AttentionRev, true
			}
		}
		// A running background task holds the session as a turn does (the
		// child refuses to retire for either), so neither is worth claiming
		// the session for: the claim marks it stopping while it asks.
		if activity.Active || activity.BackgroundTasks > 0 {
			retryAt, retryAfter = time.Time{}, every
			continue
		}
		if now.Before(retryAt) || !s.reg.retireUnviewed(id, c, now) {
			continue
		}
		if s.retire(id, c) {
			return
		}
		retryAt = time.Now().Add(retryAfter)
		retryAfter = min(2*retryAfter, retireRetryMax)
	}
}

// childActivityResponse is the quit-warning signal: a turn is running, not
// merely parked on a tool approval. AttentionRev is the revision of the
// child's attention report (childAttention).
type childActivityResponse struct {
	Active       bool   `json:"active"`
	AttentionRev uint64 `json:"attentionRev"`
	// Conversations is how many conversations the child's project has.
	Conversations int `json:"conversations"`
	// BackgroundTasks is how many held background tasks the child is running,
	// and BackgroundTaskNames what each is called. They outlive their turn, so
	// they are not Active, but stopping the child stops them.
	BackgroundTasks     int      `json:"backgroundTasks"`
	BackgroundTaskNames []string `json:"backgroundTaskNames"`
}

// childActivity reads c's activity endpoint, quoting the API token minted for
// it: the child serves its health to no one without it.
func childActivity(c *child) (body childActivityResponse, err error) {
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
		"http://"+c.addr+apipaths.HealthActive, nil)
	if err != nil {
		return body, err
	}
	req.Header.Set(TokenHeader, c.apiToken)
	resp, err := activityHTTP.Do(req)
	if err != nil {
		return body, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return body, fmt.Errorf("%s: status %d", apipaths.HealthActive, resp.StatusCode)
	}
	err = json.NewDecoder(resp.Body).Decode(&body)
	return body, err
}

// setActivity records one activity poll of child c on session id: busy, its
// counts of conversations and running background tasks, and when busy, at as
// its last activity. A poll of any child but the one the entry holds now — one
// that has crashed, or been replaced — is dropped.
func (r *registry) setActivity(id string, c *child, activity childActivityResponse, at time.Time) {
	r.do(func(m map[string]*sessionEntry) {
		e, ok := m[id]
		if !ok || e.child != c {
			return
		}
		e.Busy = activity.Active
		e.Unanswered = false
		e.Conversations = activity.Conversations
		e.BackgroundTasks = activity.BackgroundTasks
		e.BackgroundTaskNames = activity.BackgroundTaskNames
		if activity.Active {
			e.LastActive = &at
		}
	})
}

// setUnanswered records that child c of session id did not answer an activity
// poll (Session.Unanswered), leaving what it last answered as it was. A poll of
// any child but the one the entry holds now is dropped, as setActivity drops
// one.
func (r *registry) setUnanswered(id string, c *child) {
	r.do(func(m map[string]*sessionEntry) {
		if e, ok := m[id]; ok && e.child == c {
			e.Unanswered = true
		}
	})
}
