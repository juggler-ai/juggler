//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package browser_test

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"juggler/internal/machineload/loadreport"
	"juggler/tests/helpers"
)

// harnessHTTPTimeout bounds every harness→server HTTP request; see
// helpers.HarnessHTTPTimeout for why it must.
const harnessHTTPTimeout = helpers.HarnessHTTPTimeout

// Discovery is the first thing the suite does, so the __list__ it queues waits
// on the pool window's cold boot: the test-pool page, every lane's page, and a
// lane's poll loop, any of which is slow on a starved core — and a first load
// that hung costs the window's own reload (reloadStalledPool) on top. So the
// wait is bounded by the pool getting further, not by the clock: it gives up
// only after listQuietWindow with no names and no new mark of progress — a
// page served, or __list__ taken by a lane — or at listCeiling regardless.
const (
	// listQuietWindow sits clear of the pool window's own reload span
	// (engineReloadAfter, 30s of no progress), so a hung first load is
	// reloaded and given its second boot before the harness gives up on it.
	listQuietWindow = 60 * time.Second
	// listCeiling is the backstop for a pool that keeps reloading pages.
	listCeiling = 5 * time.Minute
)

// TestBrowser runs all browser-side tests in parallel. Each JS test becomes a
// subtest addressable via -run, e.g. go test -run 'TestBrowser/integration:read-file-single'.
//
// Each test acquires a lane on a Wails subprocess+fixture from the pool poolFor
// names — the unit pool for a `unit:` suite, testServerPool for the rest — and
// shares that subprocess's session only with the lanes of its own pool.
//
// Reading the timings: `--- PASS: TestBrowser (2s)` is NOT what this test
// costs. Go stops a parent's clock before it waits on its parallel subtests, so
// that figure covers only discovery and the initial fixture reset — every
// subtest is parallel, and their time shows up only as the package total.
// Profile against `ok juggler/tests/integration/browser <total>`.
func TestBrowser(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping browser tests in short mode")
	}

	// Use any pool lane to fetch the test list (read-only, no fixture writes needed).
	srv := testServerPool.acquire()
	names, exclusive, err := listBrowserTests(srv)
	testServerPool.release(srv)
	if err != nil {
		t.Fatalf("cannot list browser tests: %v", err)
	}
	if len(names) == 0 {
		t.Fatal("browser returned empty test list")
	}
	if os.Getenv(smokeEnv) == "1" {
		if names, err = smokeSubset(names); err != nil {
			t.Fatal(err)
		}
	}

	// Wipe each pool slot's fixture (preserving .juggler/ session state) so
	// `-count=N` iterations don't see leftover test files from the prior
	// iteration ("Created file" vs "Updated file" mismatches, etc.). The
	// iframe-pool integration runner skips its per-test wipe because it
	// would clobber sibling tests' in-flight files; this once-per-iteration
	// reset is the safe equivalent that runs while no tests are in flight.
	resetAllFixtures(t)

	// After every subtest (including the parallel phase) completes: any
	// conversation still in the server's ownership ledger was created by a
	// test and never deleted. Leaks march the shared session toward the
	// MAX_CONVERSATIONS cap — the pressure behind the historical cross-lane
	// bulldoze flakes — so they fail the run loudly, named by creator lane.
	t.Cleanup(func() { reportLeakedConversations(t) })

	exclusiveSet := make(map[string]bool, len(exclusive))
	for _, p := range exclusive {
		exclusiveSet[p] = true
	}

	// selected counts the subtests -run let through. A subtest's function is
	// entered synchronously by t.Run — a parallel one runs up to t.Parallel()
	// before t.Run returns — so the count is complete once both loops below have
	// registered everything. A filter that selects none would otherwise leave
	// TestBrowser passing with nothing run: the usual cause is a name given
	// without its `unit:`/`integration:` prefix.
	selected := 0
	defer func() {
		if selected == 0 && !t.Failed() {
			t.Fatalf("-run %q selected none of the %d browser tests; a browser test is "+
				"TestBrowser/unit:<name> or TestBrowser/integration:<name>",
				flag.Lookup("test.run").Value.String(), len(names))
		}
	}()

	// Every test runs in parallel, fanned across the pools. Most take one lane.
	// An exclusive test takes every lane of one subprocess (acquireServer) and
	// so has that window to itself while the other windows carry on. Two kinds
	// are exclusive, both because they contend on something the lanes of a
	// subprocess share and cannot namespace per test:
	//
	//   - Fixture-root polluters write a fixed-name file (e.g. CLAUDE.md) that
	//     production auto-detection scans on every createConversation. A fixed
	//     filename can't hide behind a per-test prefix, so a sibling lane's
	//     createConversation would pick it up. Each subprocess has a fixture of
	//     its own, so only its own lanes can.
	//   - Focus-sensitive tests assert on document.activeElement. The lanes of a
	//     subprocess are iframes in ONE window, and a window has exactly one
	//     focused frame: any sibling calling element.focus() takes frame focus
	//     away, which blurs the asserting lane's element to <body>. That is a
	//     property of the pool topology, not of the code under test, so these
	//     tests are only meaningful with no sibling in their window.
	//
	// The same goes for state an origin keeps (localStorage, a stubbed fetch
	// seen by the server's settings): each subprocess is its own origin.
	// The fixture is reset before an exclusive test, so a previous polluter's
	// file can't linger, and after it, so its own can't reach the ordinary
	// tests that run there next. Subtest names stay flat (TestBrowser/<name>),
	// preserving `-run` filters.
	exclusiveIn := map[*lanePool]int{}
	for _, name := range names {
		name := name
		exclusive := exclusiveSet[name]
		t.Run(name, func(t *testing.T) {
			selected++ // before t.Parallel(), while t.Run is still waiting on it
			if exclusive {
				exclusiveIn[poolFor(name)]++
			}
			t.Parallel()

			pool := poolFor(name)
			// abandoned is set when the harness gave up on the result: the
			// lane may still be running the suite, so its lane (or server)
			// goes back to the pool, and an exclusive test's fixture is reset,
			// only once that suite has ended.
			abandoned := false
			if !exclusive {
				srv := pool.acquire()
				defer func() {
					if abandoned {
						pool.releaseAfter(srv, func() { awaitAbandonedSuite(srv, name) })
						return
					}
					pool.release(srv)
				}()
				abandoned = runOneBrowserTest(t, srv)
				return
			}
			srv := pool.acquireServer()
			defer func() {
				if abandoned {
					pool.releaseServerAfter(srv, func() {
						awaitAbandonedSuite(srv, name)
						if err := resetFixtureErr(srv); err != nil {
							fmt.Fprintf(os.Stderr, "after abandoned %s: %v\n", name, err)
						}
					})
					return
				}
				pool.releaseServer(srv)
			}()
			resetFixture(t, srv)
			defer func() {
				if !abandoned {
					resetFixture(t, srv)
				}
			}()
			abandoned = runOneBrowserTest(t, srv)
		})
	}

	// Every subtest -run selected has been counted (each is entered up to its
	// t.Parallel before t.Run returns) and none has started (they wait for this
	// function to return), so each pool learns how many exclusive tests it will
	// see before the first arrives — and frees its solo windows after the last.
	for _, pool := range allPools() {
		pool.expectExclusive(exclusiveIn[pool])
	}
}

// smokeEnv, set to 1, narrows TestBrowser to the smoke set: the names in
// smokeListFile, a quick pass over the main flows for a check that cannot
// afford the whole suite.
const smokeEnv = "JUGGLER_TEST_SMOKE"

// smokeListFile is the smoke set, one test name per line, `#` comments, beside
// this file.
const smokeListFile = "smoke-tests.txt"

// smokeSubset is the names of the smoke set, in the order the browser listed
// them. A name in the set the browser did not list is an error: a test renamed
// or removed would otherwise drop out of the set unnoticed.
func smokeSubset(names []string) ([]string, error) {
	data, err := os.ReadFile(smokeListFile)
	if err != nil {
		return nil, fmt.Errorf("%s=1, but the smoke set is unreadable: %w", smokeEnv, err)
	}
	want := map[string]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
			want[line] = true
		}
	}
	var out []string
	for _, n := range names {
		if want[n] {
			out = append(out, n)
			delete(want, n)
		}
	}
	if len(want) > 0 {
		missing := make([]string, 0, len(want))
		for n := range want {
			missing = append(missing, n)
		}
		sort.Strings(missing)
		return nil, fmt.Errorf("%s names browser tests that do not exist: %s — rename or remove them there",
			smokeListFile, strings.Join(missing, ", "))
	}
	return out, nil
}

// resetAllFixtures resets every pool subprocess's fixture, wiping any files
// left over from a prior `-count` iteration. It holds every subprocess whole
// while it does, so no test is in flight to have its files clobbered; they go
// back on the way out even when a reset fails, or the next test would wait
// forever.
func resetAllFixtures(t *testing.T) {
	t.Helper()
	for _, pool := range allPools() {
		held := pool.acquireAll()
		func() {
			defer pool.releaseAll(held)
			for _, s := range held {
				resetFixture(t, s)
			}
		}()
	}
}

// resetFixture POSTs /api/test/reset-fixture to one subprocess, wiping its
// fixture apart from .juggler/ session state. The caller must hold every lane
// of that subprocess.
func resetFixture(t *testing.T, s testServerEntry) {
	t.Helper()
	if err := resetFixtureErr(s); err != nil {
		t.Fatal(err)
	}
}

// resetFixtureErr is resetFixture, reporting its failure as an error.
func resetFixtureErr(s testServerEntry) error {
	url := fmt.Sprintf("/api/test/reset-fixture?fixture=unit-test-fixture&dir=%s",
		neturlEscape(s.fixture))
	client := &http.Client{Timeout: harnessHTTPTimeout}
	resp, err := client.Post("http://"+s.addr+url, "application/json", nil)
	if err != nil {
		return fmt.Errorf("reset-fixture failed for %s: %w", s.addr, err)
	}
	// The handler's error body names the entry and the OS error; without it a
	// failed reset says only that something in the fixture could not be cleared.
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("reset-fixture %s returned %d: %s", s.addr, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// awaitAbandonedSuite returns once a suite the harness gave up on has ended —
// its lane posted the result, which this takes so a later run of the same name
// cannot read it — or its subprocess has died. A lane that never posts keeps
// this waiting, and its lane stays out of the pool: it is not free.
func awaitAbandonedSuite(srv testServerEntry, name string) {
	var late json.RawMessage
	for pollServer(srv, "/api/test/result?name="+name, resultSilenceWindow, &late) != nil {
		if srv.proc.dead() {
			return
		}
	}
}

// reportLeakedConversations queries every pool server's test-mode ownership
// ledger and fails the run if any conversation created by a test still
// exists. Runs from TestBrowser's cleanup, after all subtests (and their
// lanes' own cleanup deletes) have finished, so anything still owned is a
// genuine leak — the entry's lane id plus the per-lane delete attribution in
// the server log identify the leaking test.
func reportLeakedConversations(t *testing.T) {
	t.Helper()
	for _, pool := range allPools() {
		for _, s := range pool.entries() {
			for _, problem := range conversationOwnerProblems(s) {
				t.Error(problem)
			}
		}
	}
}

// conversationOwnerProblems is reportLeakedConversations for one pool server:
// each failure it finds there, as a message. A server that died after its last
// suite finished is noticed here and nowhere else, so an unreachable one gets
// the post-mortem a failing subtest would have written.
func conversationOwnerProblems(s testServerEntry) []string {
	client := &http.Client{Timeout: harnessHTTPTimeout}
	resp, err := client.Get("http://" + s.addr + "/api/test/conversation-owners")
	if err != nil {
		return []string{fmt.Sprintf("conversation-owners check failed for %s: %v%s", s.addr, err, prefixedPoolDeath(s))}
	}
	defer resp.Body.Close()
	var problems []string
	// A non-200 means the ownership endpoint is unwired — which also means the
	// cross-lane delete guard is unwired. Fail loudly rather than letting the
	// leak check pass vacuously (that exact silent unwiring has happened: the
	// sessionAPI field was zeroed by a wholesale struct reassignment).
	if resp.StatusCode != http.StatusOK {
		problems = append(problems, fmt.Sprintf("conversation-owners returned %d on %s — the ownership "+
			"guard/leak check is not wired; see RegisterTestRoutes", resp.StatusCode, s.addr))
	}
	var body struct {
		Owners map[string]struct {
			Lane   string `json:"lane"`
			Reason string `json:"reason"`
		} `json:"owners"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err == nil && len(body.Owners) > 0 {
		lines := make([]string, 0, len(body.Owners))
		for id, o := range body.Owners {
			reason := o.Reason
			if reason == "" {
				reason = "unknown test"
			}
			lines = append(lines, fmt.Sprintf("%s (created by %s, lane %s)", id, reason, o.Lane))
		}
		sort.Strings(lines)
		problems = append(problems, fmt.Sprintf("LEAKED CONVERSATIONS on %s (created by a test, never deleted): %s — "+
			"these accumulate in the shared session toward the MAX_CONVERSATIONS cap; "+
			"the creating test must delete what it creates", s.addr, strings.Join(lines, "; ")))
	}
	return problems
}

// neturlEscape is a tiny inline url.QueryEscape stand-in to avoid pulling
// net/url just for one call site.
func neturlEscape(s string) string {
	const hex = "0123456789ABCDEF"
	var b []byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' || c == '/' {
			b = append(b, c)
		} else {
			b = append(b, '%', hex[c>>4], hex[c&15])
		}
	}
	return string(b)
}

// listBrowserTests triggers list mode on the Wails subprocess and waits for the
// names to be POSTed back to /api/test/names. It returns every test name plus
// the subset that must run with no sibling in flight on their server (see the
// exclusive tests in TestBrowser).
func listBrowserTests(srv testServerEntry) (names, exclusive []string, err error) {
	if err := postToServer(srv, "/api/test/run", map[string]any{
		"name": "__list__",
	}); err != nil {
		return nil, nil, fmt.Errorf("POST __list__: %w%s", err, prefixedPoolDeath(srv))
	}

	var payload struct {
		Names     []string `json:"names"`
		Exclusive []string `json:"exclusive"`
	}
	started := time.Now()
	for {
		err := pollServer(srv, "/api/test/names", listQuietWindow, &payload)
		if err == nil {
			return payload.Names, payload.Exclusive, nil
		}
		age, ok := listProgressAge(srv.addr)
		switch {
		case srv.proc.dead() || !ok || age >= listQuietWindow:
			return nil, nil, fmt.Errorf("waiting for test names: %w — the pool got no further for %v%s",
				err, listQuietWindow, poolStall(srv, "__list__"))
		case time.Since(started) >= listCeiling:
			return nil, nil, fmt.Errorf("waiting for test names: %w — the pool was still getting further after %v, the ceiling%s",
				err, listCeiling, poolStall(srv, "__list__"))
		}
	}
}

// listProgressAge is how long ago the pool behind addr last got further
// towards answering __list__: its page or a lane's page served, a lane's page
// booting, or a lane taking __list__. A lane's polls are not progress — the first one takes
// __list__, and every later one is a lane idling. ok is false when the server
// could not say.
func listProgressAge(addr string) (age time.Duration, ok bool) {
	trace, err := fetchLaneTrace(addr)
	if err != nil {
		return 0, false
	}
	youngest := trace.PoolServed.AgoMs
	consider := func(ms int64) {
		if ms >= 0 && (youngest < 0 || ms < youngest) {
			youngest = ms
		}
	}
	for _, l := range trace.Lanes {
		consider(l.PageServed.AgoMs)
		consider(l.Booting.AgoMs)
	}
	if a, err := fetchAudit(addr, "__list__"); err == nil {
		consider(a.DispatchedAgeMs)
	}
	if youngest < 0 {
		return 0, false
	}
	return time.Duration(youngest) * time.Millisecond, true
}

// poolStall is the evidence for a wait on srv that gave up with no lane having
// answered name: the death block if the subprocess died, and otherwise the
// queue audit, how far each lane got, and the machine's load.
func poolStall(srv testServerEntry, name string) string {
	if death := prefixedPoolDeath(srv); death != "" {
		return death
	}
	return "\n" + queueAudit(srv.addr, name) + laneReport(srv.addr) + loadreport.Line()
}

// The lane in the browser is the authority on when a test has failed: it fails
// one that has made no progress for its window (`perTestTimeoutMs`, 25s), then
// spends up to 5s building the failure block, which it posts with tapes and a
// trace attached. The harness's wait exists for the case where no result is
// posted at all: the lane itself died, or the server stopped answering.
//
// So the harness waits while the lane keeps saying its test is moving
// (POST /api/test/progress, reportTestProgress in
// web/js-tests/utilities/progress-report.js), and gives up only after
// resultSilenceWindow with neither a result nor a report. A fixed wall-clock
// wait failed every long test on a slow core while it was still running, as a
// bare "timeout polling /api/test/result" naming nothing.
const (
	// resultSilenceWindow sits clear of the lane's own worst case for a test
	// that has stopped (its 25s window, the diagnostics build, the result
	// POST's retries), so a stopped test is reported by the lane, not here.
	resultSilenceWindow = 120 * time.Second
	// resultCeiling is the backstop for a lane that reports progress forever.
	// Under the package's 15m -timeout (Makefile), so it reports first.
	resultCeiling = 12 * time.Minute
)

// pollResultWhileProgressing waits for name's result on srv for as long as its
// lane keeps reporting progress, up to resultCeiling.
func pollResultWhileProgressing(srv testServerEntry, name string, out any) error {
	started := time.Now()
	for {
		err := pollServer(srv, "/api/test/result?name="+name, resultSilenceWindow, out)
		if err == nil || srv.proc.dead() {
			return err
		}
		a, aerr := fetchAudit(srv.addr, name)
		if aerr != nil {
			return err
		}
		lanes, _ := fetchLaneTrace(srv.addr)
		if !stillMoving(a, lanes, resultSilenceWindow) {
			return fmt.Errorf("%w — no result, and the lane last reported progress %s", err, progressAgo(a.ProgressAgeMs))
		}
		if time.Since(started) >= resultCeiling {
			return fmt.Errorf("%w — the lane was still reporting progress (%d reports, the last %s ago) after %v, the ceiling for one test",
				err, a.Progress, agoString(a.ProgressAgeMs), resultCeiling)
		}
	}
}

// stillMoving reports whether a test with no result yet is still on its way,
// so the harness keeps waiting: its lane reported progress within window, or
// took it within window, or, while no lane has taken it, some lane of its
// server booted or polled within window. A queued test has no progress of its
// own to report, and a lane starved by a sibling's long suite in the content
// process they share can take minutes to reach its poll loop while pinging that
// it is booting; bounding that wait by the clock alone gave up on a pool that
// was being served slowly. The taking is the lane's first word on the test: a
// lane on a starved content process can take a while to send its first report,
// and a test taken late in one of the harness's waits is owed a whole window
// from then, not what was left of that wait.
func stillMoving(a testAudit, lanes laneTrace, window time.Duration) bool {
	if youngerThan(a.ProgressAgeMs, window) {
		return true
	}
	if a.Dispatched > 0 {
		return youngerThan(a.DispatchedAgeMs, window)
	}
	for _, l := range lanes.Lanes {
		if youngerThan(l.Booting.AgoMs, window) || youngerThan(l.Polled.AgoMs, window) {
			return true
		}
	}
	return false
}

// youngerThan reports whether an age in milliseconds (-1 for never) is under
// window.
func youngerThan(ageMs int64, window time.Duration) bool {
	return ageMs >= 0 && time.Duration(ageMs)*time.Millisecond < window
}

// progressAgo renders a progress report's age for a failure line.
func progressAgo(ms int64) string {
	if ms < 0 {
		return "never"
	}
	return agoString(ms) + " ago"
}

// runOneBrowserTest triggers one named test via the HTTP API and polls for its
// result. It returns true when it gave up with no result while the subprocess
// lives: the lane may still be running the suite.
func runOneBrowserTest(t *testing.T, srv testServerEntry) (abandoned bool) {
	name := t.Name()[len("TestBrowser/"):]

	// Outer watchdog: dumps goroutines if the inner polling deadline somehow
	// doesn't fire (e.g. the goroutine running this test is itself stuck).
	helpers.PerTestTimeout(t, resultCeiling+resultSilenceWindow)

	// All iframes in a subprocess share the SessionManager's working dir
	// (srv.fixture) — the server-side path validator joins relative tool-
	// input paths against THAT, so a per-test scratch sub-dir wouldn't
	// actually isolate file IO. Tests collaborate on the shared fixture by
	// using unique filename prefixes (see comments at the top of every
	// *-tests.js file).
	if err := postToServer(srv, "/api/test/run", map[string]any{
		"name":        name,
		"projectPath": srv.fixture,
	}); err != nil {
		t.Fatalf("POST test run: %v%s", err, prefixedPoolDeath(srv))
	}

	var result struct {
		Passed        bool     `json:"passed"`
		Details       string   `json:"details"`
		Errors        []string `json:"errors"`
		BudgetWarning string   `json:"budgetWarning"`
		Notes         []string `json:"notes"`
	}
	if err := pollResultWhileProgressing(srv, name, &result); err != nil {
		// A dead server makes the queue audit unanswerable, so the audit's own
		// "unavailable (connection refused)" would be the only clue. Report the
		// death instead: it says what the audit cannot.
		if death := poolDeath(srv); death != "" {
			t.Fatalf("waiting for test result: %v\n%s", err, death)
		}
		// The machine reading is ours to take here: no result came back, so the
		// lane never assembled a failure block to carry one of its own.
		keepTestLogs("a lane went silent")
		t.Errorf("waiting for test result: %v\n%s%s\n%s%s", err,
			queueAudit(srv.addr, name), projectSize(srv.addr), laneReport(srv.addr), loadreport.Line())
		return true
	}

	// A suite's measurements, shown under -v whether it passed or not.
	for _, note := range result.Notes {
		t.Log(note)
	}
	if !result.Passed {
		// The server's own account of the failure — fixture copies and deletes,
		// engine reconnects — is in its server.log and nowhere else.
		keepTestLogs("a test failed")
		errs := result.Errors
		if len(errs) == 0 {
			errs = []string{result.Details}
		}
		for _, e := range errs {
			t.Error(e)
		}
		if precursor := samplePrecursor(srv, errs); precursor != "" {
			t.Log(precursor)
		}
		return false
	}
	recordSuiteBudget(t, result.BudgetWarning)
	return false
}

// suiteBudgetLogEnv names a file each passing unit suite that crossed its split
// line appends one line to — the lane's warning, then the machine's reading.
// A passing subtest prints nothing without -v, so this file is the only place
// such a suite is heard of; the parent's `check` and `test-all` set it and
// report what was written.
const suiteBudgetLogEnv = "JUGGLER_SUITE_BUDGET_LOG"

// recordSuiteBudget reports a passing suite's budget warning (empty for one
// within its line): logged, which -v and the CI legs that run with it show,
// and appended to the suiteBudgetLogEnv file when one is named. Never a
// failure: the time is concurrent wall time, which the reader weighs against
// the load before splitting anything.
func recordSuiteBudget(t *testing.T, warning string) {
	t.Helper()
	if warning == "" {
		return
	}
	line := loadreport.Line()
	t.Logf("SUITE OVER ITS SPLIT LINE (passing): %s\n%s", warning, line)
	path := os.Getenv(suiteBudgetLogEnv)
	if path == "" {
		return
	}
	// O_APPEND, one short line per suite: the subtests of a run write it
	// concurrently.
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Logf("could not record the budget warning in %s: %v", path, err)
		return
	}
	defer func() { _ = f.Close() }()
	_, _ = fmt.Fprintf(f, "%s\t%s\n", warning, strings.TrimSpace(line))
}

// postToServer is helpers.PostJSON to a pool subprocess, which stops retrying
// once the subprocess has exited.
func postToServer(srv testServerEntry, path string, body any) error {
	return helpers.PostJSON(srv.addr, path, body, srv.proc.dead)
}

// pollServer is helpers.PollJSON against a pool subprocess, which ends the
// poll once the subprocess has exited.
func pollServer(srv testServerEntry, path string, timeout time.Duration, out any) error {
	return helpers.PollJSON(srv.addr, path, timeout, out, srv.proc.dead)
}

// poolStderrTailLines is how much of a dead subprocess's stderr poolDeath
// quotes. The evidence that matters is always at the very end — the fatal line
// the process wrote on its way out — and the file also holds the Wails startup
// banner and any WebKit chatter from the whole run, which is not worth pasting
// into a test failure.
const poolStderrTailLines = 40

// poolDeath returns "" while the subprocess behind srv is alive, and otherwise
// an evidence block for a test failure message.
//
// Every lane lives in ONE subprocess, so its death fails every remaining test
// with the same anonymous transport error: "connection refused" reads
// identically whether the server force-exited on the macOS main-thread watchdog,
// quit gracefully through its own shutdown path, or was killed by the OS. Those
// want completely different fixes, and the exit status plus the last thing the
// process said are what separate them — neither of which appears anywhere else.
// The subprocess writes its stderr to a file under the platform temp dir that
// no CI job reads (and whose path is not /tmp on macOS or Windows), so quoting
// its tail HERE is the only way that line reaches whoever reads the failure.
//
// The full block is printed once per subprocess; every later test gets a
// one-liner pointing at it, so a hundred cascaded failures stay readable.
func poolDeath(srv testServerEntry) string {
	if !srv.proc.dead() {
		return ""
	}
	p := srv.proc
	first := false
	p.reported.Do(func() { first = true })
	if !first {
		return fmt.Sprintf("POOL SERVER: already dead (pid %d) — see the first failure for the post-mortem.", p.pid)
	}
	keepTestLogs("a pool server died")

	var b strings.Builder
	fmt.Fprintf(&b, "POOL SERVER DIED: pid %d %s after %s of the run — every lane lives in this one "+
		"subprocess, so every test from here on fails on a refused connection regardless of what it asserts.\n",
		p.pid, p.status(), p.exitedAt.Sub(p.started).Round(time.Second))
	if p.stderrPath == "" {
		b.WriteString("Its stderr was discarded (JUGGLER_TEST_DISCARD_STDERR=1), so there is nothing to quote.\n")
		return b.String()
	}
	fmt.Fprintf(&b, "Last %d lines of %s:\n", poolStderrTailLines, p.stderrPath)
	data, err := os.ReadFile(p.stderrPath)
	if err != nil {
		fmt.Fprintf(&b, "  (unreadable: %v)\n", err)
		return b.String()
	}
	lines := strings.Split(strings.TrimRight(string(data), "\n"), "\n")
	samplePath := ""
	var webKitPaths []string
	for _, line := range lines {
		if after, ok := strings.CutPrefix(line, stallSampleStderrPrefix); ok {
			samplePath = strings.TrimSpace(after)
		}
		if after, ok := strings.CutPrefix(line, webKitSampleStderrPrefix); ok {
			webKitPaths = append(webKitPaths, strings.TrimSpace(after))
		}
	}
	if len(lines) > poolStderrTailLines {
		lines = lines[len(lines)-poolStderrTailLines:]
	}
	for _, line := range lines {
		fmt.Fprintf(&b, "  | %s\n", line)
	}
	if samplePath != "" {
		b.WriteString(stallSampleReport(samplePath, "Main-thread sample",
			fmt.Sprintf("juggler-stall-sample-%d.log", p.pid), p))
	}
	for _, path := range webKitPaths {
		// The watchdog names a peer's sample <own sample>-pid<peer>.sample.log.
		peer := strings.TrimSuffix(filepath.Base(path), ".sample.log")
		if i := strings.LastIndex(peer, "-pid"); i >= 0 {
			peer = peer[i+1:]
		}
		b.WriteString(stallSampleReport(path, "WebKit process sample ("+peer+")",
			fmt.Sprintf("juggler-stall-sample-%d-%s.log", p.pid, peer), p))
	}
	return b.String()
}

// stallSampleStderrPrefix opens the line a pool server's main-thread watchdog
// writes to stderr when it force-exits with a native sample of the wedged
// thread (stallSampleNote, cmd/juggler/app).
const stallSampleStderrPrefix = "Main-thread sample: "

// webKitSampleStderrPrefix opens each line naming the sample of a WebKit
// process behind the wedged server's pages, taken with its own
// (webKitSampleNotePrefix, cmd/juggler/app).
const webKitSampleStderrPrefix = "WebKit process sample: "

// stallSampleMainThreadLines caps how much of the main thread's call graph
// stallSampleReport quotes. A wedged thread is one stack standing still, so the
// tree is narrow; the cap only guards against a sample that caught it moving.
const stallSampleMainThreadLines = 120

// stallSampleReport quotes the main thread's call graph from a sample a
// wedged pool server took, of itself or of a WebKit process behind its pages
// (what names it in the report), and keeps the whole sample beside the stderr
// logs as keptName. The sample is written into the pool's log dir
// (testLogDir), which CI's dump step never reads: it prints every log beside
// the stderr files, so the copy kept there is printed in full. The main thread
// alone names where it is stuck; the other threads are what say who holds the
// lock it waits on, which is why the whole file is kept.
func stallSampleReport(samplePath, what, keptName string, p *poolProc) string {
	var b strings.Builder
	data, err := os.ReadFile(samplePath)
	if err != nil {
		fmt.Fprintf(&b, "%s %s unreadable: %v\n", what, samplePath, err)
		return b.String()
	}
	kept := filepath.Join(filepath.Dir(p.stderrPath), keptName)
	if err := os.WriteFile(kept, data, 0o644); err != nil {
		fmt.Fprintf(&b, "%s (couldn't keep a copy at %s: %v):\n", what, kept, err)
	} else {
		fmt.Fprintf(&b, "%s (all threads kept at %s):\n", what, kept)
	}
	b.WriteString(mainThreadGraph(string(data), stallSampleMainThreadLines))
	return b.String()
}

// mainThreadGraph quotes up to limit lines of the main thread's call graph
// from a /usr/bin/sample file, one "  ¦ " line each, saying so when it cuts
// it short or finds none.
func mainThreadGraph(sample string, limit int) string {
	var b strings.Builder
	// /usr/bin/sample's call graph gives each thread a heading line naming it,
	// then its frames, each opening "    +".
	inMain, quoted := false, 0
	for _, line := range strings.Split(sample, "\n") {
		if !inMain {
			inMain = strings.Contains(line, "com.apple.main-thread")
			if !inMain {
				continue
			}
		} else if !strings.HasPrefix(line, "    +") {
			break
		}
		if quoted == limit {
			fmt.Fprintf(&b, "  ¦ … (cut at %d lines; the kept copy has the rest)\n", limit)
			break
		}
		fmt.Fprintf(&b, "  ¦ %s\n", line)
		quoted++
	}
	if quoted == 0 {
		b.WriteString("  (no main-thread call graph in it)\n")
	}
	return b.String()
}

// prefixedPoolDeath is poolDeath for appending to an error line: it opens with a
// newline when there is something to say and is empty when the server is alive,
// so a failure with a living server doesn't grow a trailing blank line.
func prefixedPoolDeath(srv testServerEntry) string {
	death := poolDeath(srv)
	if death == "" {
		return ""
	}
	return "\n" + death
}

// testAudit is the server's account of one test's queue/result transitions.
// An age is negative when that transition never happened.
type testAudit struct {
	Name              string   `json:"name"`
	Queued            int      `json:"queued"`
	Dispatched        int      `json:"dispatched"`
	ResultPosted      int      `json:"resultPosted"`
	ResultServed      int      `json:"resultServed"`
	QueuedAgeMs       int64    `json:"queuedAgeMs"`
	DispatchedAgeMs   int64    `json:"dispatchedAgeMs"`
	ResultPostedAgeMs int64    `json:"resultPostedAgeMs"`
	ResultServedAgeMs int64    `json:"resultServedAgeMs"`
	Progress          int      `json:"progress"`
	ProgressAgeMs     int64    `json:"progressAgeMs"`
	PendingDepth      int      `json:"pendingDepth"`
	PendingNames      []string `json:"pendingNames"`
	BufferedResults   int      `json:"bufferedResults"`
}

// fetchAudit reads the server's audit record for one test.
func fetchAudit(addr, testName string) (testAudit, error) {
	var a testAudit
	client := &http.Client{Timeout: harnessHTTPTimeout}
	resp, err := client.Get("http://" + addr + "/api/test/audit?name=" + neturlEscape(testName))
	if err != nil {
		return a, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return a, fmt.Errorf("endpoint returned %d (unwired?)", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&a); err != nil {
		return a, fmt.Errorf("undecodable (%v)", err)
	}
	return a, nil
}

// agoString renders a millisecond age as a short duration.
func agoString(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	return fmt.Sprintf("%.1fs", float64(ms)/1000)
}

// queueAudit renders the server's own record of what happened to a timed-out
// test, and names the hop that lost it.
//
// A bare "timeout polling /api/test/result" cannot distinguish a test that no
// consumer ever picked up, one picked up and dropped, and one that ran and
// answered into a reply the harness failed to read — and those want different
// fixes. Only the server saw every transition, and it is the only participant
// that can: both the pending queue and the result buffer are destructive reads,
// so each hop's evidence is consumed by the read that takes it.
func queueAudit(addr, testName string) string {
	a, err := fetchAudit(addr, testName)
	if err != nil {
		return fmt.Sprintf("QUEUE AUDIT: unavailable (%v)", err)
	}

	var b strings.Builder
	fmt.Fprintf(&b, "QUEUE AUDIT for %s: queued=%d dispatched=%d resultPosted=%d resultServed=%d "+
		"progress reports=%d, last %s (pending depth %d, buffered results %d)\n",
		a.Name, a.Queued, a.Dispatched, a.ResultPosted, a.ResultServed,
		a.Progress, progressAgo(a.ProgressAgeMs), a.PendingDepth, a.BufferedResults)

	switch {
	case a.Queued == 0:
		b.WriteString("LOST AT: the run request never reached the server's queue at all.\n")
	case a.Dispatched == 0:
		fmt.Fprintf(&b, "LOST AT: the entry was queued %s ago and no consumer ever took it. The "+
			"pending queue still holds %d entr(y/ies): %s\n",
			agoString(a.QueuedAgeMs), a.PendingDepth, strings.Join(a.PendingNames, ", "))
	case a.ResultPosted == 0:
		fmt.Fprintf(&b, "LOST AT: a consumer took the entry %s ago and never posted a result. The "+
			"dispatch is a destructive read, so a reply that failed to arrive intact destroyed the "+
			"run: the consumer cannot re-queue work it never managed to read.\n",
			agoString(a.DispatchedAgeMs))
	case a.ResultServed > 0:
		fmt.Fprintf(&b, "LOST AT: the browser posted a result %s ago and the server served it %s "+
			"ago — the harness's own read consumed it and then discarded it, so the test ran fine "+
			"and only the answer was lost.\n",
			agoString(a.ResultPostedAgeMs), agoString(a.ResultServedAgeMs))
	default:
		fmt.Fprintf(&b, "LOST AT: a result was posted %s ago and is still buffered unserved — the "+
			"harness was polling a key the result was not filed under.\n", agoString(a.ResultPostedAgeMs))
	}
	return b.String()
}

// laneMark is one count in the server's lane trace: how many came and how
// long ago the last did, -1 when none ever did.
type laneMark struct {
	Count int   `json:"count"`
	AgoMs int64 `json:"agoMs"`
}

// laneTrace is GET /api/test/lanes: how far the pool window and each lane got.
type laneTrace struct {
	UptimeMs   int64    `json:"uptimeMs"`
	PoolServed laneMark `json:"poolServed"`
	Lanes      []struct {
		Lane       string   `json:"lane"`
		PageServed laneMark `json:"pageServed"`
		Booting    laneMark `json:"booting"`
		Polled     laneMark `json:"polled"`
		Refused    int      `json:"refused"`
	} `json:"lanes"`
}

// fetchLaneTrace reads the lane trace of the server behind addr.
func fetchLaneTrace(addr string) (laneTrace, error) {
	var rep laneTrace
	client := &http.Client{Timeout: harnessHTTPTimeout}
	resp, err := client.Get("http://" + addr + "/api/test/lanes")
	if err != nil {
		return rep, fmt.Errorf("unavailable (%v)", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return rep, fmt.Errorf("endpoint returned %d", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&rep); err != nil {
		return rep, fmt.Errorf("undecodable (%v)", err)
	}
	return rep, nil
}

// laneReport says how far each lane of the server behind addr got: whether the
// pool window loaded its page, whether each lane's page was served, and when
// each lane last asked for work. It is for a wait that gave up on the pool as a
// whole — the listing, or a test no lane ever took — where the queue audit can
// only say the work was never taken, not why. Best-effort, like projectSize.
func laneReport(addr string) string {
	rep, err := fetchLaneTrace(addr)
	if err != nil {
		return fmt.Sprintf("LANES: %v", err)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "LANES (server up %s): pool page served %d time(s), last %s\n",
		agoString(rep.UptimeMs), rep.PoolServed.Count, progressAgo(rep.PoolServed.AgoMs))
	if rep.PoolServed.Count == 0 {
		b.WriteString("  STALLED AT: the pool window never requested /test-pool — it never navigated.\n")
	}
	for _, l := range rep.Lanes {
		fmt.Fprintf(&b, "  lane %s: page served %d time(s), last %s; booting %d time(s), last %s; polled %d time(s), last %s\n",
			l.Lane, l.PageServed.Count, progressAgo(l.PageServed.AgoMs), l.Booting.Count, progressAgo(l.Booting.AgoMs),
			l.Polled.Count, progressAgo(l.Polled.AgoMs))
		if l.Refused > 0 {
			fmt.Fprintf(&b, "  lane %s was handed no work %d time(s): it asked from a pool load being replaced.\n", l.Lane, l.Refused)
		}
		if l.PageServed.Count > 0 && l.Polled.Count == 0 {
			fmt.Fprintf(&b, "  STALLED AT: lane %s loaded its page and never reached its poll loop.\n", l.Lane)
		}
	}
	if rep.PoolServed.Count > 0 && len(rep.Lanes) == 0 {
		b.WriteString("  STALLED AT: the pool page loaded and no lane page was ever requested.\n")
	}
	return b.String()
}

// projectSize reports how many conversations the lanes' shared project held at
// the moment a test was given up on.
//
// Every lane in the pool works inside one session on disk, and each lane
// rebuilds a Yjs document per conversation in it on every session load, so that
// count is the run's background load. A test lost with the project at a handful
// of conversations and one lost with it near MAX_CONVERSATIONS are different
// failures wanting opposite fixes, and until this line existed nothing recorded
// which had happened. Browser-side failures carry the same number themselves;
// this covers the case where no result comes back at all. Best-effort: the
// probe is a diagnostic and must never replace the failure it annotates.
func projectSize(addr string) string {
	client := &http.Client{Timeout: harnessHTTPTimeout}
	resp, err := client.Get("http://" + addr + "/api/session")
	if err != nil {
		return fmt.Sprintf("PROJECT SIZE: unavailable (%v)", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Sprintf("PROJECT SIZE: endpoint returned %d", resp.StatusCode)
	}
	var sess struct {
		ConversationOrder []string `json:"conversationOrder"`
		BinnedCount       int      `json:"binnedCount"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&sess); err != nil {
		return fmt.Sprintf("PROJECT SIZE: undecodable (%v)", err)
	}
	return fmt.Sprintf("PROJECT SIZE: %d conversation(s), %d binned — [%s]",
		len(sess.ConversationOrder), sess.BinnedCount, strings.Join(sess.ConversationOrder, ", "))
}
