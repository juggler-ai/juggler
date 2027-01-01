//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package gitcmd is the one way the server runs git: the reads that locate a
// repository (gitrepo), the reads behind the git views (gitview) and the writes
// the git client makes (gitops) build their commands here, and differ only in
// whether git may take its optional locks.
package gitcmd

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"
)

// Mode is what a command is allowed to do to the repository.
type Mode int

const (
	// Read is a command that must leave the repository as it found it.
	Read Mode = iota
	// Write is a command whose purpose is to change it.
	Write
	// Interactive is a command a person runs at a terminal (a CLI subcommand):
	// it takes the locks it needs, and unlike a Write may ask that person for
	// credentials.
	Interactive
)

// Observe, when set, is told of every command built here — its context and its
// arguments, without the flags Command adds — before it runs. It is how a test
// counts the processes a read costs, telling its own reads from a parallel
// test's by a value it put in the context. Nothing in the server sets it; a
// test sets it before any command is built (in TestMain) and leaves it set.
var Observe func(ctx context.Context, args []string)

// Command builds one git invocation with the flags every command here carries;
// on a machine without git it is one that fails to start with ErrMissing.
// core.quotePath=false stops git escaping non-ASCII paths into \303\251.
// diff.external is emptied for the same reason every diff is built by DiffArgs:
// working in a project is not consent to run commands its configuration names.
// --literal-pathspecs makes a path a path: without it a file the user named `*`
// or `:(glob)x` would be read as a pattern over the whole repository.
//
// A Read adds --no-optional-locks, which keeps it from taking index.lock and
// contending with the user's own git client mid-operation. It is not on its own
// enough to keep a read from writing, and this is why every comparison against a
// tree in gitview is asked of the plumbing diff-index rather than of diff.
// Porcelain diff refreshes the index and writes the refreshed stat information
// back whatever GIT_OPTIONAL_LOCKS says, so a user who only looked at a review
// would find their index rewritten underneath whatever their own git client was
// doing with it. diff-index answers the same question — the same records, byte
// for byte, given the rename and abbreviation options porcelain applies from
// configuration — and refreshes nothing.
//
// A Write takes the locks it needs, which is what serializes it against every
// other writer of the repository; see Exec for how one is run. It is also told
// never to wait on a terminal or an editor nobody can see. An Interactive
// command is left to use the terminal it was run from.
//
// Every command runs in the inherited environment less the variables that
// would point it at another repository (strippedEnv), so a caller adding its
// own appends to cmd.Env rather than to os.Environ().
func Command(ctx context.Context, dir string, mode Mode, args ...string) *exec.Cmd {
	return command(ctx, dir, mode, true, args)
}

// command is Command, with --literal-pathspecs left off when literal is false
// (see Request.NoPathspecs).
func command(ctx context.Context, dir string, mode Mode, literal bool, args []string) *exec.Cmd {
	flags := []string{"-c", "core.quotePath=false", "-c", "diff.external="}
	if literal {
		flags = append([]string{"--literal-pathspecs"}, flags...)
	}
	if mode == Read {
		flags = append([]string{"--no-optional-locks"}, flags...)
	}
	if Observe != nil {
		Observe(ctx, args)
	}
	cmd := exec.CommandContext(ctx, "git", append(flags, args...)...)
	cmd.Dir = dir
	cmd.Env = commandEnv(mode)
	// With no git that can run (see Available), the command is never started:
	// Start, Run and Output all return the error that says so, and on macOS the
	// stub that would open the Command Line Tools dialog is never touched.
	if err := Available(); err != nil {
		cmd.Err = err
	}
	return cmd
}

// DiffArgs is the start of every git command that compares two states of a
// repository: verb (diff, diff-index, diff-tree or diff-files), then
// --no-ext-diff and --no-textconv, then opts. A repository's configuration can
// name an external diff, or a textconv command for its files, and working in a
// project is not consent to run the commands it names. Building every diff
// here is what makes that hold for every diff rather than for each diff whose
// author remembered; Command empties diff.external besides.
// TestDiffCommandsAreBuiltByDiffArgs (gitview) refuses a diff built any other
// way in the git packages.
func DiffArgs(verb string, opts ...string) []string {
	return append([]string{verb, "--no-ext-diff", "--no-textconv"}, opts...)
}

// Output is what was read from a stream that may be larger than anything worth
// returning.
//
// Revision fingerprints every byte of the stream, including the ones past the
// ceiling that were dropped: a change is not a different change because the part
// that differs fell off the end, and an anchor that moved when nothing moved is
// worse than no anchor. Lines counts the whole stream for the same reason, so an
// untracked file can say how long it is without being held in memory.
type Output struct {
	Kept      []byte
	Lines     int
	Truncated bool
	Revision  string
}

// ReadBounded reads r to the end, keeping at most limit bytes of it and hashing
// all of it.
//
// What is kept ends at a record boundary whenever anything was dropped: just
// after the last end byte kept, which is '\n' for lines and NUL for git's -z
// output (see RecordEnd). Half a record parses as a real record holding half its
// text — a quieter wrong answer than a missing one — and cutting after an ASCII
// byte is also what keeps a multi-byte character whole, since no byte of one
// can be ASCII.
func ReadBounded(ctx context.Context, r io.Reader, limit int, end byte) (Output, error) {
	var (
		out    Output
		kept   bytes.Buffer
		digest = sha256.New()
		buf    = make([]byte, 64*1024)
		total  int64
		last   byte
	)
	for {
		if err := ctx.Err(); err != nil {
			return out, err
		}
		n, err := r.Read(buf)
		if chunk := buf[:n]; len(chunk) > 0 {
			digest.Write(chunk)
			out.Lines += bytes.Count(chunk, []byte{'\n'})
			last = chunk[len(chunk)-1]
			total += int64(len(chunk))
			if room := limit - kept.Len(); room > 0 {
				if room > len(chunk) {
					room = len(chunk)
				}
				kept.Write(chunk[:room])
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return out, err
		}
	}

	// A final line nobody terminated is still a line.
	if total > 0 && last != '\n' {
		out.Lines++
	}
	out.Revision = hex.EncodeToString(digest.Sum(nil))
	out.Kept = kept.Bytes()
	if total > int64(len(out.Kept)) {
		out.Truncated = true
		if i := bytes.LastIndexByte(out.Kept, end); i >= 0 {
			out.Kept = out.Kept[:i+1]
		} else {
			out.Kept = nil
		}
	}
	return out, nil
}

// RecordEnd is the byte that ends each record of what git prints for args: NUL
// when they ask for -z, whose records may hold newlines inside a path, and
// otherwise a newline. Only the options before a "--" are git's; past it every
// argument is a path.
func RecordEnd(args []string) byte {
	for _, a := range args {
		switch a {
		case "--":
			return '\n'
		case "-z":
			return 0
		}
	}
	return '\n'
}

// Capture runs one read and streams its output under a ceiling, so that nothing
// git can produce has to fit in memory first. Every failure is a failure: read
// as an empty diff, a command that could not run becomes the claim that a file
// did not change, which is the one thing a read must never say wrongly. The
// budget is the caller's, because how long one command may take is a property
// of what is being served: a status that wants an answer now, or a diff
// somebody is waiting to read.
func Capture(ctx context.Context, dir string, budget time.Duration, limit int, args ...string) (Output, error) {
	return CaptureStdin(ctx, dir, nil, budget, limit, args...)
}

// CaptureStdin is Capture for a read that takes its input on stdin: paths for
// check-attr, a file's contents for blame. A nil stdin is the null device, as
// Capture gives every read.
func CaptureStdin(ctx context.Context, dir string, stdin io.Reader, budget time.Duration, limit int, args ...string) (Output, error) {
	cctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	cmd := Command(cctx, dir, Read, args...)
	if stdin != nil {
		cmd.Stdin = stdin
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return Output{}, err
	}
	if err := cmd.Start(); err != nil {
		return Output{}, err
	}

	out, readErr := ReadBounded(cctx, stdout, limit, RecordEnd(args))
	// The output is read to the end even when it is past the ceiling, so git is
	// never left blocked on a pipe nobody is draining.
	_, _ = io.Copy(io.Discard, stdout)
	waitErr := cmd.Wait()

	switch {
	case cctx.Err() != nil:
		return Output{}, DeadlineError(ctx, cctx, budget)
	case readErr != nil:
		return Output{}, readErr
	case waitErr != nil:
		return Output{}, Failure(waitErr, stderr.String())
	}
	return out, nil
}

// DeadlineError says which clock ran out: the request's, meaning the caller is
// gone or the whole budget is spent, or this one command's.
func DeadlineError(ctx, cctx context.Context, budget time.Duration) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fmt.Errorf("git took longer than %s", budget)
}

// Failure names what git complained about, since "exit status 128" names
// nothing. It unwraps to err, so a caller can still ask (errors.As with an
// *exec.ExitError) whether git ran and said no, and with which status.
func Failure(err error, stderr string) error {
	if line, _, _ := strings.Cut(strings.TrimSpace(stderr), "\n"); line != "" {
		return &failure{line: line, err: err}
	}
	return err
}

// failure is git's first line of complaint about a command that failed with
// err.
type failure struct {
	line string
	err  error
}

func (f *failure) Error() string { return f.line }
func (f *failure) Unwrap() error { return f.err }
