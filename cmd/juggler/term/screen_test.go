//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

var sgrRe = regexp.MustCompile(`\x1b\[[0-9;]*m`)

// plainLines is rendered output as lines of text, without colours.
func plainLines(b []byte) []string {
	return strings.Split(sgrRe.ReplaceAllString(string(b), ""), "\r\n")
}

// shown is what a viewer drawing a Reset event shows, as lines of text
// without colours, its divider drawn as "--".
func shown(ev Event) string {
	s := newScreen(ev.Cols, ev.Rows)
	s.write([]byte(ev.History))
	if ev.Divider {
		s.write([]byte("--"))
	}
	s.write([]byte(ev.Data))
	return strings.Join(plainLines(s.render()), "\n")
}

// The scrollback of a Git Bash terminal saved as raw ConPTY output across
// several restarts (testdata/conpty-restored-sessions.scrollback): each
// restored shell redrew its screen from a row part-way down, again at every
// resize, on a ConPTY a row taller than the screen. Read back, the commands
// come in the order they ran, each followed by its whole output, and nothing
// is left that moves the cursor. (The last session's redraws landed on rows
// of a screen that held more than the file does, and covered a command and
// its output; nothing in the file says where they were.)
func TestHistoryOfARawConPTYScrollback(t *testing.T) {
	raw, err := os.ReadFile("testdata/conpty-restored-sessions.scrollback")
	if err != nil {
		t.Fatal(err)
	}
	history := historyOf(raw, 134, 102)
	if rest := sgrRe.ReplaceAllString(string(history), ""); strings.Contains(rest, "\x1b") {
		t.Fatalf("the history still moves the cursor or sets a mode: %q", rest)
	}
	lines := plainLines(history)
	var commands []string
	for i, l := range lines {
		cmd, ok := strings.CutPrefix(l, "$ ")
		if !ok {
			continue
		}
		commands = append(commands, cmd)
		if cmd == "make build" {
			if i+7 >= len(lines) || !strings.HasPrefix(lines[i+1], "Building pro server") || !strings.Contains(lines[i+7], " built juggler/bin") {
				t.Fatalf("make build at line %d is not followed by its output: %q", i, lines[i:min(i+8, len(lines))])
			}
		}
	}
	if got := strings.Join(commands, ", "); got != "ls, make build, make build, make build" {
		t.Fatalf("commands = %s; history:\n%s", got, strings.Join(lines, "\n"))
	}
	for i := 1; i < len(lines); i++ {
		if lines[i] == "" && lines[i-1] == "" {
			t.Fatalf("blank lines are not closed up at line %d", i)
		}
	}
	if again := historyOf(history, 134, 102); string(again) != string(history) {
		t.Fatalf("a history read back again changed:\n%q\n%q", history, again)
	}
}

func TestScreenRendersWhatItShows(t *testing.T) {
	for _, tc := range []struct {
		name       string
		cols, rows int
		in         string
		want       string
	}{
		{"overwritten by moves", 20, 5, "aaaa\r\nbbbb\x1b[1;2HX\x1b[2;4H\x1b[K", "aXaa\r\nbbb"},
		{"a long line wraps as one", 5, 5, "abcdefgh\r\nnext", "abcdefgh\r\nnext"},
		{"double-width characters", 6, 3, "日本語x", "日本語x"},
		{"a combining mark stays with its letter", 10, 3, "e\u0301!", "e\u0301!"},
		{"colours from the default on each line", 20, 3, "\x1b[1;31mred\r\nstill\x1b[0m plain", "\x1b[0;1;31mred\x1b[0m\r\n\x1b[0;1;31mstill\x1b[0m plain"},
		{"a 256-colour and a reset colour", 20, 3, "\x1b[38;5;208mo\x1b[39mx", "\x1b[0;38;5;208mo\x1b[0mx"},
		{"blank rows above the first text are left out", 10, 5, "\x1b[3;1Hlow", "low"},
		{"lines scrolled off are kept", 10, 2, "1\r\n2\r\n3\r\n4", "1\r\n2\r\n3\r\n4"},
		{"a cleared screen is kept above", 10, 3, "old\x1b[2J\x1b[Hnew", "old\r\nnew"},
		{"clear erases the scrollback", 10, 2, "1\r\n2\r\n3\x1b[H\x1b[2J\x1b[3Jnew", "new"},
		{"a full-screen program leaves nothing", 10, 3, "before\r\n\x1b[?1049h\x1b[Hvim stuff\x1b[?1049lafter", "before\r\nafter"},
		{"a scrolling region scrolls inside", 10, 4, "top\r\n\x1b[2;3r\x1b[2;1HA\r\nB\r\nC\x1b[r\x1b[4;1Hfoot", "top\r\nB\r\nC\r\nfoot"},
		{"titles and queries are read past", 10, 3, "\x1b]0;title\x07a\x1b[6nb\x1bP1$r\x1b\\c", "abc"},
		{"a UTF-8 character split across writes", 10, 3, "é", "é"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newScreen(tc.cols, tc.rows)
			for i := range len(tc.in) {
				s.write([]byte{tc.in[i]})
			}
			if got := string(s.render()); got != tc.want {
				t.Fatalf("render = %q, want %q", got, tc.want)
			}
		})
	}
}

// A screen made smaller keeps its rows in the scrollback, and made larger
// takes them back, as the Terminal pin's xterm.js does: what a shell draws by
// row after a resize lands on the rows the viewers show.
func TestScreenResizesAsTheViewersDo(t *testing.T) {
	s := newScreen(10, 4)
	s.conpty = false
	s.write([]byte("1\r\n2\r\n3\r\n4"))
	s.resize(10, 2)
	if s.y != 1 || len(s.scrollback) != 2 {
		t.Fatalf("shrunk: cursor row %d, %d scrolled back", s.y, len(s.scrollback))
	}
	s.write([]byte("\x1b[1;1HX"))
	s.resize(10, 4)
	if s.y != 2 || len(s.scrollback) != 0 {
		t.Fatalf("grown: cursor row %d, %d scrolled back", s.y, len(s.scrollback))
	}
	if got := string(s.render()); got != "1\r\n2\r\nX\r\n4" {
		t.Fatalf("render = %q", got)
	}
	// A ConPTY's screen, grown, takes nothing back: its shell redraws as if
	// the rows came in at the foot.
	c := newScreen(10, 4)
	c.conpty = true
	c.write([]byte("1\r\n2\r\n3\r\n4"))
	c.resize(10, 2)
	c.resize(10, 4)
	if c.y != 1 || len(c.scrollback) != 2 {
		t.Fatalf("ConPTY grown: cursor row %d, %d scrolled back", c.y, len(c.scrollback))
	}
	// Blank rows below the cursor go first.
	b := newScreen(10, 5)
	b.write([]byte("a\r\nb"))
	b.resize(10, 2)
	if len(b.scrollback) != 0 || b.y != 1 {
		t.Fatalf("blank rows: cursor row %d, %d scrolled back", b.y, len(b.scrollback))
	}
}

// A viewer drawing a screen's replay on a fresh terminal of its size shows
// what the screen shows, with the cursor where it is: what the shell prints
// next, by absolute moves too, lands where it would have on the screen.
func TestScreenReplayDrawsTheSameScreen(t *testing.T) {
	for _, conpty := range []bool{false, true} {
		s := newScreen(20, 5)
		s.conpty = conpty
		s.restoreHistory([]byte("old 1\r\nold 2"))
		s.write([]byte("\x1b[1;31m$ ls\r\nfile\r\n$ "))
		s.resize(20, 3)
		s.write([]byte("\x1b[0mwide line longer than twenty\r\n$ "))
		history, divider, data := s.replay()
		if !divider || history != "old 1\r\nold 2\r\n" {
			t.Fatalf("conpty %v: history %q, divider %v", conpty, history, divider)
		}
		v := newScreen(20, 3)
		v.conpty = conpty
		v.write([]byte(history))
		v.write([]byte("--"))
		v.write([]byte(data))
		// The next output, by an absolute move to the prompt's row.
		for _, sc := range []*screen{s, v} {
			sc.write([]byte("\x1b[3;1H$ next"))
		}
		if v.y != s.y || v.x != s.x || v.pen != s.pen {
			t.Fatalf("conpty %v: viewer cursor %d,%d pen %+v; screen %d,%d pen %+v", conpty, v.x, v.y, v.pen, s.x, s.y, s.pen)
		}
		want := "old 1\nold 2\n\n$ ls\nfile\n$ wide line longer than twenty\n$ next"
		got := strings.Join(plainLines(s.render()), "\n")
		if got != want {
			t.Fatalf("conpty %v: screen shows\n%q\nwant\n%q", conpty, got, want)
		}
		if seen := strings.Replace(strings.Join(plainLines(v.render()), "\n"), "--", "", 1); seen != want {
			t.Fatalf("conpty %v: viewer shows\n%q\nwant\n%q", conpty, seen, want)
		}
	}
}

func TestScreenClearKeepsTheCursorLine(t *testing.T) {
	s := newScreen(10, 3)
	s.write([]byte("1\r\n2\r\n3\r\n$ typed"))
	s.clearKeepingCursorLine()
	if got := string(s.render()); got != "$ typed" {
		t.Fatalf("render = %q", got)
	}
}
