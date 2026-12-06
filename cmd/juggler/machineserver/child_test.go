//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"juggler/internal/apipaths"
	"juggler/internal/ingress"
)

// helperChildEnv marks a run of this test binary as a stand-in session child
// (see TestHelperSessionChild).
const helperChildEnv = "JUGGLER_MACHINESERVER_HELPER_CHILD"

// helperHangEnv, set to an address, makes the stand-in child hang in its
// handshake: it dials that address and then waits, never reporting its own.
// The test listening there knows from the connection that the child is inside
// spawnChild's handshake, and from the connection closing that it has died.
const helperHangEnv = "JUGGLER_MACHINESERVER_HELPER_HANG"

// helperRetireEnv, set to a file's path, makes the stand-in child answer a
// retirement request as a real child does: refused (409) while that file
// exists, and otherwise accepted (202), after which it exits. Each refusal
// appends a line to the file, so a test can tell it was asked. Unset, a
// retirement request is answered like any other, which refuses it.
const helperRetireEnv = "JUGGLER_MACHINESERVER_HELPER_RETIRE"

// helperOtherBuildEnv, set to 1, makes the stand-in child exit at once with
// ExitOtherBuild, as a child of another build than its server's does.
const helperOtherBuildEnv = "JUGGLER_MACHINESERVER_HELPER_OTHER_BUILD"

// helperStartForEnv, set to a duration, makes the stand-in child spend that
// long starting, printing a progress line every helperPace, before it
// listens.
const helperStartForEnv = "JUGGLER_MACHINESERVER_HELPER_START_FOR"

// helperStallEnv, set to 1, makes the stand-in child print a few progress
// lines as it starts, then hang, never reporting its address.
const helperStallEnv = "JUGGLER_MACHINESERVER_HELPER_STALL"

// helperStopForEnv, set to a duration, makes the stand-in child spend that
// long shutting down once asked to stop, then write helperFlushedEnv's file
// and exit 0, reporting progress all the while (helperShutDown).
const helperStopForEnv = "JUGGLER_MACHINESERVER_HELPER_STOP_FOR"

// helperFlushedEnv names the file the stand-in child writes once its shutdown
// is complete, standing in for the state a real child flushes.
const helperFlushedEnv = "JUGGLER_MACHINESERVER_HELPER_FLUSHED"

// helperLastStepEnv, set to a duration, makes the stand-in child's last step
// of shutting down, after its flush and before it exits, take that long. It
// stands in for what the runtime does inside os.Exit, which no line can
// report: built with -race, a clean exit sleeps a second first (the race
// detector's atexit_sleep_ms).
const helperLastStepEnv = "JUGGLER_MACHINESERVER_HELPER_LAST_STEP"

// helperStopWedgedEnv, set to 1, makes the stand-in child ignore a request to
// stop and print nothing more, as a wedged child would.
const helperStopWedgedEnv = "JUGGLER_MACHINESERVER_HELPER_STOP_WEDGED"

// helperPace is how often a stand-in child that is starting or stopping
// slowly prints a progress line.
const helperPace = 20 * time.Millisecond

// helperProgressFor prints a progress line for stage every helperPace for d.
func helperProgressFor(stage string, d time.Duration) {
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(helperPace) {
		fmt.Printf("%s%s\n", ingress.ProgressPrefix, stage)
	}
}

// helperShutDown is the stand-in child's answer to a request to stop: it
// spends helperStopForEnv's span shutting down, if set, records that it
// finished (helperFlushedEnv), takes helperLastStepEnv's span, if set, and
// exits 0. Throughout, until the process has gone, it prints a progress line
// every helperPace from a goroutine of its own, as a real child reports every
// stage of its stop: one printed only while it waited out its span would fall
// silent for whatever followed, and inside os.Exit a -race build is silent for
// as long as testProgressWindow.
func helperShutDown() {
	go func() {
		for {
			fmt.Printf("%s%s\n", ingress.ProgressPrefix, "stopping")
			time.Sleep(helperPace)
		}
	}()
	if span := os.Getenv(helperStopForEnv); span != "" {
		d, _ := time.ParseDuration(span)
		time.Sleep(d)
	}
	if flushed := os.Getenv(helperFlushedEnv); flushed != "" {
		if err := os.WriteFile(flushed, []byte("flushed\n"), 0o644); err != nil {
			os.Exit(1)
		}
	}
	if span := os.Getenv(helperLastStepEnv); span != "" {
		d, _ := time.ParseDuration(span)
		time.Sleep(d)
	}
	os.Exit(0)
}

// TestHelperSessionChild is not a test: it is the session child that
// spawnHelperChildren execs, this test binary run again with helperChildEnv
// set. It does what a child must for spawnChild — prints JUGGLER_ADDR= once it
// is listening — and answers every request with the ingress secret its
// environment gave it and the ingress header the request carried. GET
// /exit/<code> makes it answer, then exit with that code, as a crash (non-zero)
// or a deliberate shutdown (0) would. With helperHangEnv set it never gets as
// far as listening, and with helperOtherBuildEnv it exits before it starts.
// Spawned under ingress.LifecycleEnv, it shuts down once its standard input
// ends (helperShutDown); helperStartForEnv, helperStallEnv, helperStopForEnv
// and helperStopWedgedEnv set how it paces its start and stop.
func TestHelperSessionChild(t *testing.T) {
	if os.Getenv(helperChildEnv) != "1" {
		t.Skip("run only as the stand-in session child")
	}
	if os.Getenv(helperOtherBuildEnv) == "1" {
		os.Exit(ExitOtherBuild)
	}
	if os.Getenv(ingress.LifecycleEnv) == "1" && os.Getenv(helperStopWedgedEnv) != "1" {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			helperShutDown()
		}()
	}
	if span := os.Getenv(helperStartForEnv); span != "" {
		d, _ := time.ParseDuration(span)
		helperProgressFor("starting", d)
	}
	if os.Getenv(helperStallEnv) == "1" {
		helperProgressFor("starting", 3*helperPace)
		time.Sleep(time.Hour)
		os.Exit(0)
	}
	if addr := os.Getenv(helperHangEnv); addr != "" {
		conn, err := net.Dial("tcp", addr) //nolint:gosec // the test's own loopback listener
		if err != nil {
			os.Exit(1)
		}
		time.Sleep(time.Hour)
		_ = conn.Close()
		os.Exit(0)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		os.Exit(1)
	}
	fmt.Printf("JUGGLER_ADDR=%s\n", ln.Addr())
	// An exit asked for over a connection happens once this server has closed
	// that connection, after the whole answer: exiting sooner resets it, and
	// on Windows a reset discards what the caller has not read yet — the
	// answer itself, on a busy machine.
	var exitOn sync.Map // net.Conn -> exit code
	exitAfterAnswer := func(w http.ResponseWriter, r *http.Request, code int) {
		exitOn.Store(r.Context().Value(helperConnKey{}), code)
		w.Header().Set("Connection", "close")
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(http.StatusAccepted)
	}
	srv := &http.Server{
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, helperConnKey{}, c)
		},
		ConnState: func(c net.Conn, state http.ConnState) {
			if code, ok := exitOn.Load(c); ok && state == http.StateClosed {
				os.Exit(code.(int))
			}
		},
		ReadHeaderTimeout: time.Minute,
	}
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hold := os.Getenv(helperRetireEnv); hold != "" && r.URL.Path == apipaths.HealthRetire {
			if f, err := os.OpenFile(hold, os.O_APPEND|os.O_WRONLY, 0); err == nil {
				_, _ = f.WriteString("asked\n")
				_ = f.Close()
				w.WriteHeader(http.StatusConflict)
				return
			}
			exitAfterAnswer(w, r, 0)
			return
		}
		if code, ok := strings.CutPrefix(r.URL.Path, "/exit/"); ok {
			n, _ := strconv.Atoi(code)
			exitAfterAnswer(w, r, n)
			return
		}
		_ = json.NewEncoder(w).Encode(helperReport{
			EnvSecret:          os.Getenv(ingress.SecretEnv),
			EnvToken:           os.Getenv(ingress.TokenEnv),
			EnvSupervisorAddr:  os.Getenv(ingress.SupervisorAddrEnv),
			EnvSupervisorToken: os.Getenv(ingress.SupervisorTokenEnv),
			EnvSupervisorSess:  os.Getenv(ingress.SupervisorSessionEnv),
			Header:             r.Header.Get(ingress.Header),
			TokenHeader:        r.Header.Get(TokenHeader),
			BundleID:           os.Getenv("__CFBundleIdentifier"),
			XPCJob:             os.Getenv("XPC_SERVICE_NAME"),
		})
	})
	_ = srv.Serve(ln)
	os.Exit(0)
}

// helperConnKey keys the stand-in child's connection in its requests' context.
type helperConnKey struct{}

// helperReport is what the stand-in child answers.
type helperReport struct {
	EnvSecret string `json:"envSecret"`
	EnvToken  string `json:"envToken"`
	Header    string `json:"header"`
	// TokenHeader is the API token the request quoted (TokenHeader).
	TokenHeader string `json:"tokenHeader"`
	// EnvSupervisorAddr and EnvSupervisorToken are how the child was told to
	// reach its machine server's control API, if it was.
	EnvSupervisorAddr  string `json:"envSupervisorAddr"`
	EnvSupervisorToken string `json:"envSupervisorToken"`
	// EnvSupervisorSess is the child's session id at its machine server.
	EnvSupervisorSess string `json:"envSupervisorSess"`
	// BundleID and XPCJob are the launch identity the child inherited, if
	// any (see launchIdentityEnv).
	BundleID string `json:"bundleId"`
	XPCJob   string `json:"xpcJob"`
}

// spawnHelperChildren spawns n stand-in session children through spawnChild,
// stopped when the test ends.
func spawnHelperChildren(t *testing.T, n int) []*child {
	t.Helper()
	return spawnHelperChildrenWith(t, n, nil)
}

// spawnHelperChildrenWith is spawnHelperChildren with env passed to spawnChild
// as the supervisor's own additions to each child's environment.
func spawnHelperChildrenWith(t *testing.T, n int, env []string) []*child {
	t.Helper()
	t.Setenv("JUGGLER_LOG_DIR", t.TempDir())
	// An ingress secret in the supervisor's own environment must not reach a
	// child in place of the one spawnChild mints for it.
	t.Setenv(ingress.SecretEnv, "the-supervisor-s-own")
	t.Setenv(ingress.TokenEnv, "the-supervisor-s-own")
	// Nor may a control link the supervisor inherited from a supervisor of
	// its own.
	t.Setenv(ingress.SupervisorAddrEnv, "127.0.0.1:1")
	t.Setenv(ingress.SupervisorTokenEnv, "the-supervisor-s-own")
	t.Setenv(ingress.SupervisorSessionEnv, "the-supervisor-s-own")
	// Nor may the launch identity of the app that started the supervisor.
	t.Setenv("__CFBundleIdentifier", "studio.juggler.juggler")
	t.Setenv("XPC_SERVICE_NAME", "application.studio.juggler.juggler.1.2")
	orig := newChildCommand
	newChildCommand = func(string, string, []string) *exec.Cmd {
		cmd := exec.Command(os.Args[0], "-test.run=^TestHelperSessionChild$") //nolint:gosec // this test binary
		cmd.Env = append(os.Environ(), helperChildEnv+"=1")
		return cmd
	}
	t.Cleanup(func() { newChildCommand = orig })

	out := make([]*child, n)
	for i := range out {
		c, err := spawnChild(context.Background(), "unused", t.TempDir(), nil, env)
		if err != nil {
			t.Fatalf("spawn stand-in child: %v", err)
		}
		t.Cleanup(c.stop)
		out[i] = c
	}
	return out
}

// fetchReport GETs url and decodes the stand-in child's report.
func fetchReport(t *testing.T, url string) helperReport {
	t.Helper()
	code, body := get(t, url)
	if code != http.StatusOK {
		t.Fatalf("GET %s: status %d: %s", url, code, body)
	}
	var rep helperReport
	if err := json.Unmarshal([]byte(body), &rep); err != nil {
		t.Fatalf("decode %q: %v", body, err)
	}
	return rep
}

// TestASpawnedChildDoesNotInheritAnAppsLaunchIdentity: macOS gives a launched
// app its bundle identifier and launchd job in its environment, and a server
// the desktop app starts inherits them. A child runs AppKit (the engine
// WebView), so one carrying them checks in with LaunchServices as the app —
// and opening the app then brings the child forward instead of launching it.
// A child is spawned without them.
func TestASpawnedChildDoesNotInheritAnAppsLaunchIdentity(t *testing.T) {
	c := spawnHelperChildren(t, 1)[0]
	if rep := fetchReport(t, "http://"+c.addr+"/"); rep.BundleID != "" || rep.XPCJob != "" {
		t.Fatalf("child inherited bundle id %q and launchd job %q; want neither", rep.BundleID, rep.XPCJob)
	}
}

// TestSpawnedChildGetsItsOwnIngressSecret runs the supervisor's whole half of
// caller identity against real processes: spawnChild hands each child a
// secret of its own in its environment, and a remote caller's request through
// the proxy reaches that child carrying exactly that secret.
func TestSpawnedChildGetsItsOwnIngressSecret(t *testing.T) {
	children := spawnHelperChildren(t, 2)

	first := fetchReport(t, "http://"+children[0].addr+"/")
	second := fetchReport(t, "http://"+children[1].addr+"/")
	if first.EnvSecret == "" || first.EnvSecret == second.EnvSecret || first.EnvSecret == "the-supervisor-s-own" {
		t.Fatalf("children were spawned with secrets %q and %q, want two fresh distinct ones", first.EnvSecret, second.EnvSecret)
	}
	if first.EnvSecret != children[0].ingressSecret {
		t.Fatalf("child's environment has %q, but the supervisor holds %q for it", first.EnvSecret, children[0].ingressSecret)
	}

	s := &Server{reg: newRegistry()}
	s.lan.Store(true)
	sess, _ := s.reg.reserve("/p")
	s.reg.setRunning(sess.ID, children[0], children[0].cmd.Process.Pid)
	front := httptest.NewServer(asCaller("203.0.113.7:54321", s.routes()))
	defer front.Close()

	if got := fetchReport(t, front.URL+sess.Link); got.Header != first.EnvSecret {
		t.Fatalf("remote caller through the proxy: child saw %s %q, want its own secret %q", ingress.Header, got.Header, first.EnvSecret)
	}
}

// TestSpawnedChildGetsItsOwnAPIToken: whoever spawns a session child mints its
// API token and hands it over in the child's environment, so the spawner holds
// the credential for the child's API without asking the child for it. Each
// child gets a fresh one, and a token the spawner itself inherited never
// stands in for it.
func TestSpawnedChildGetsItsOwnAPIToken(t *testing.T) {
	children := spawnHelperChildren(t, 2)

	first := fetchReport(t, "http://"+children[0].addr+"/")
	second := fetchReport(t, "http://"+children[1].addr+"/")
	if first.EnvToken == "" || first.EnvToken == second.EnvToken || first.EnvToken == "the-supervisor-s-own" {
		t.Fatalf("children were spawned with tokens %q and %q, want two fresh distinct ones", first.EnvToken, second.EnvToken)
	}
	if first.EnvToken != children[0].apiToken {
		t.Fatalf("child's environment has token %q, but its spawner holds %q for it", first.EnvToken, children[0].apiToken)
	}
}

// TestChildrenAreToldHowToReachTheirMachineServer: a session's Settings →
// Connectivity is where its viewer switches LAN access and tunnels, which are
// the machine server's, and shares links to the session, so a child the
// machine server spawns is given the server's loopback address and control
// token, and its own session id there. A child spawned for a caller of its own
// (`juggler run`'s) is given none of them, nor one its spawner inherited.
func TestChildrenAreToldHowToReachTheirMachineServer(t *testing.T) {
	s := &Server{addr: "127.0.0.1:3939", token: "control-token"}
	got := fetchReport(t, "http://"+spawnHelperChildrenWith(t, 1, s.childEnv("sess-1"))[0].addr+"/")
	if got.EnvSupervisorAddr != "127.0.0.1:3939" || got.EnvSupervisorToken != "control-token" || got.EnvSupervisorSess != "sess-1" {
		t.Fatalf("machine server's child got supervisor %q with token %q as session %q, want 127.0.0.1:3939 and control-token as sess-1",
			got.EnvSupervisorAddr, got.EnvSupervisorToken, got.EnvSupervisorSess)
	}
	own := fetchReport(t, "http://"+spawnHelperChildren(t, 1)[0].addr+"/")
	if own.EnvSupervisorAddr != "" || own.EnvSupervisorToken != "" || own.EnvSupervisorSess != "" {
		t.Fatalf("a child with no machine server got supervisor %q with token %q as session %q, want none",
			own.EnvSupervisorAddr, own.EnvSupervisorToken, own.EnvSupervisorSess)
	}
}

// TestChildrenGetTheServersDeveloperFlags: --dev and --assets-from-disk are
// flags of the server, which passes them to every child it spawns, since a
// child is where the pages they change are served. A server given neither
// passes neither, and a test server's children are not handed the assets flag
// twice.
func TestChildrenGetTheServersDeveloperFlags(t *testing.T) {
	for _, c := range []struct {
		name string
		s    *Server
		want []string
		not  []string
	}{
		{"plain", &Server{}, nil, []string{"--dev", "--assets-from-disk", "--test"}},
		{"dev", &Server{childDev: true}, []string{"--dev"}, []string{"--assets-from-disk"}},
		{"assets from disk", &Server{childAssetsFromDisk: true}, []string{"--assets-from-disk"}, []string{"--dev"}},
		{"test with assets from disk", &Server{testChildren: true, childAssetsFromDisk: true}, []string{"--test", "--assets-from-disk"}, nil},
	} {
		got := c.s.childExtraArgs("/p/proj-00000000/")
		for _, flag := range c.want {
			if n := countArg(got, flag); n != 1 {
				t.Errorf("%s: %s appears %d times in %q, want once", c.name, flag, n, got)
			}
		}
		for _, flag := range c.not {
			if countArg(got, flag) != 0 {
				t.Errorf("%s: %q passes %s", c.name, got, flag)
			}
		}
	}
}

// TestTestChildrenWindowOpensTheirLink: a test server's child drives its
// browser tests through this server's proxy, so its window loads the child's
// own session at its address here: its project's link.
func TestTestChildrenWindowOpensTheirLink(t *testing.T) {
	s := &Server{testChildren: true, addr: "127.0.0.1:9"}
	args := s.childExtraArgs("/p/proj-00000000/")
	i := slices.Index(args, "--test-window-url")
	if i < 0 || i+1 >= len(args) || args[i+1] != "http://127.0.0.1:9/p/proj-00000000/" {
		t.Fatalf("test child's flags %q; want --test-window-url http://127.0.0.1:9/p/proj-00000000/", args)
	}
}

// countArg is how many times arg appears in args.
func countArg(args []string, arg string) int {
	n := 0
	for _, a := range args {
		if a == arg {
			n++
		}
	}
	return n
}
