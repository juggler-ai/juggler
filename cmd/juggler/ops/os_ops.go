//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"juggler/internal/jlog"
)

// OSOperations launches host-OS shell integrations: opening a path with its
// default handler and revealing it in the platform file manager. These back
// the right-click "Open file" / "Reveal in Finder" commands. They run on the
// machine hosting the juggler binary (the user's own machine in the normal
// local-first setup), exactly like double-clicking the file in Finder/Explorer.
// Its registration is HostDesktop, so a viewer on another machine is refused
// rather than opening a window on a screen it cannot see.
type OSOperations struct {
	scope PathScope
	// lingerWait is how long a launcher that may become the application is
	// watched for a refusal; zero means defaultLingerWait. A field so a test does
	// not have to wait it out.
	lingerWait time.Duration
	// run launches the platform command, defaulting to settleLaunch. A test
	// swaps it to drive the outcomes a GUI handler produces on a machine that
	// has one.
	run func(ctx context.Context, l launcher, lingerWait time.Duration) (launchOutcome, error)
}

// NewOSOperations creates a new OS integration operations handler.
func NewOSOperations(scope PathScope) *OSOperations {
	return &OSOperations{scope: scope}
}

// osAction is what is asked of the platform: open a path, or reveal it.
type osAction string

const (
	actionOpen   osAction = "open"
	actionReveal osAction = "reveal"
)

// launcher is one way of handing a path to the OS, with what its process's life
// says about how the hand-off went.
type launcher struct {
	cmd  *exec.Cmd
	exit launcherExit
}

// launcherExit is what a launcher's exit tells about the outcome.
type launcherExit int

const (
	// exitsOnHandoff: the launcher returns as soon as the path has been handed
	// off, and a non-zero status is a refusal — macOS `open`, which returns once
	// LaunchServices has accepted the path, and dbus-send --print-reply, which
	// returns with the method's reply. It is waited for to the end, however long
	// a slow machine makes that, bounded only by the request itself.
	exitsOnHandoff launcherExit = iota
	// mayBecomeApp: a non-zero status is a refusal, but the launcher may run the
	// application itself and not exit until it is closed — `xdg-open` on a
	// desktop it does not recognise runs the handler in the foreground. It is
	// watched for lingerWait; one still running then is reported as handed off,
	// its outcome unknown, and a refusal after that reaches only the log.
	mayBecomeApp
	// exitSaysNothing: the status is no account of the outcome — Windows'
	// opener exits 0 whatever happens, and `explorer` non-zero after doing
	// exactly what was asked. That it started is all there is to know.
	exitSaysNothing
)

// launchOutcome is how a launch that was not refused went, as far as can be
// told.
type launchOutcome string

const (
	// launchOpened: the launcher exited saying it had taken the path.
	launchOpened launchOutcome = "opened"
	// launchHandedOff: the launcher took the path and has said nothing about
	// what became of it, and may never.
	launchHandedOff launchOutcome = "handed-off"
)

// defaultLingerWait is how long a launcher that may become the application is
// watched for a refusal before the request stops waiting on it.
//
// It is a clock only because nothing else can end the wait: such a launcher
// gives no sign of having handed off short of exiting, which it may not do
// until the user closes the window. Its expiry claims nothing — the outcome is
// reported unknown, not opened — so a slow refusal is misreported as nothing
// worse than "handed off", and is logged when it comes.
const defaultLingerWait = 2 * time.Second

// Execute dispatches an OS operation by name.
func (o *OSOperations) Execute(ctx context.Context, operation string, params map[string]any) (any, error) {
	switch action := osAction(operation); action {
	case actionOpen, actionReveal:
		return o.launch(ctx, params, action)
	default:
		return nil, fmt.Errorf("unknown operation: %s", operation)
	}
}

// resolvePath canonicalises the requested path against the working directory
// and confirms it exists. No working-directory containment is enforced: these
// commands are explicit, user-initiated UI actions (a right-click on a path the
// user can already see), and pins legitimately point outside the project root.
func (o *OSOperations) resolvePath(params map[string]any) (string, error) {
	rawPath, _ := params["path"].(string)
	if rawPath == "" {
		return "", fmt.Errorf("missing path parameter")
	}
	abs, err := o.scope.Sanitize(rawPath)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(abs); err != nil {
		return "", fmt.Errorf("path not found: %s", rawPath)
	}
	return abs, nil
}

// launch resolves the path and hands it to the platform open/reveal command,
// reporting whether the launcher took it.
//
// The outcome is worth waiting the moment out for. "Nothing happened" is the
// only thing the user sees when this goes wrong — no window opens, and there is
// nothing on screen to distinguish a file type with no handler, an `xdg-open`
// that is not installed, or a path on a volume that has gone. An error here is
// the only chance to say which.
//
// The result's "outcome" says how far that could be told: "opened" when the
// launcher confirmed it, "handed-off" when it took the path and said nothing
// more. "opened" is true only for the first.
func (o *OSOperations) launch(ctx context.Context, params map[string]any, action osAction) (any, error) {
	abs, err := o.resolvePath(params)
	if err != nil {
		return nil, err
	}

	launchers := newOpenCmds(abs)
	if action == actionReveal {
		launchers = newRevealCmds(abs)
	}
	run := o.run
	if run == nil {
		run = settleLaunch
	}
	lingerWait := o.lingerWait
	if lingerWait <= 0 {
		lingerWait = defaultLingerWait
	}

	// Best way first, then whatever else this platform can do. A desktop with no
	// file manager listening on the standard interface still gets its folder
	// opened, and only a path nothing at all would take reports a failure — the
	// last one, which is the plainest way that was tried.
	var refused error
	for _, l := range launchers {
		outcome, err := run(ctx, l, lingerWait)
		if refused = err; err == nil {
			return map[string]any{
				"opened":  outcome == launchOpened,
				"outcome": string(outcome),
				"reveal":  action == actionReveal,
				"path":    abs,
			}, nil
		}
	}
	if refused == nil {
		return nil, fmt.Errorf("no way to %s a path on this platform", action)
	}
	return nil, refused
}

// settleLaunch starts the launcher and waits for as much of an answer as its
// kind gives (see launcherExit).
//
// A launcher that exits non-zero, where that means something, has refused the
// path, and its stderr is the only account of why — so it is captured and
// carried into the error rather than dropped. One the request stops waiting on
// is reaped in the background.
func settleLaunch(ctx context.Context, l launcher, lingerWait time.Duration) (launchOutcome, error) {
	cmd := l.cmd
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("couldn't run %s: %w", cmd.Path, err)
	}

	// Buffered, so the reaping goroutine finishes whether or not anyone is still
	// listening when the launcher exits.
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	refusal := func(err error) error {
		if said := strings.TrimSpace(stderr.String()); said != "" {
			return fmt.Errorf("%s: %w: %s", cmd.Path, err, said)
		}
		return fmt.Errorf("%s: %w", cmd.Path, err)
	}

	// No answer is coming for this request: the launcher is left to finish in
	// the background, and a refusal it makes after all is logged, since the
	// user has nowhere else to hear of it.
	handedOff := func() (launchOutcome, error) {
		go func() {
			if err := <-done; err != nil && l.exit != exitSaysNothing {
				jlog.Info("os: %v (after the request stopped waiting)", refusal(err))
			}
		}()
		return launchHandedOff, nil
	}

	if l.exit == exitSaysNothing {
		return handedOff()
	}
	var linger <-chan time.Time
	if l.exit == mayBecomeApp {
		timer := time.NewTimer(lingerWait)
		defer timer.Stop()
		linger = timer.C
	}

	select {
	case err := <-done:
		if err != nil {
			return "", refusal(err)
		}
		return launchOpened, nil
	case <-linger:
		return handedOff()
	case <-ctx.Done():
		return handedOff()
	}
}
