//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import (
	"net/url"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

// The terminal modes a viewer must be put in when it attaches after the
// program set them: without them a full-screen program's keys, mouse and
// pastes would be read wrongly. Everything else a program sets is drawing,
// which the ring replays.
const (
	modeAppCursor      = 1
	modeCursorVisible  = 25
	modeAltScreenOld   = 47
	modeMouseClick     = 1000
	modeMouseDrag      = 1002
	modeMouseAny       = 1003
	modeFocusEvents    = 1004
	modeMouseSGR       = 1006
	modeAltScreen      = 1047
	modeAltScreenSaved = 1049
	modeBracketedPaste = 2004
)

// trackedModes are the private modes kept, and whether each is on in a
// terminal that has just been reset.
var trackedModes = map[int]bool{
	modeAppCursor: false, modeCursorVisible: true, modeAltScreenOld: false,
	modeMouseClick: false, modeMouseDrag: false, modeMouseAny: false, modeFocusEvents: false,
	modeMouseSGR: false, modeAltScreen: false, modeAltScreenSaved: false, modeBracketedPaste: false,
}

// resetModes puts a terminal back in the modes it starts in, leaving whatever
// it showed: written after the output of a shell that has ended, so a program
// that died full-screen or with the mouse captured leaves no trace of it.
const resetModes = "\x1b[?1049l\x1b[?1l\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?2004l\x1b[0m"

// modes is the private-mode state a program's output has set, read from
// `CSI ? Pm h` and `CSI ? Pm l` as they pass. A sequence split between two
// reads is carried over.
type modes struct {
	set   map[int]bool // the tracked modes not in their reset state
	state int
	param []byte
}

const (
	scanGround = iota
	scanEsc
	scanCSI
	scanPrivate
)

// scan reads b for mode changes.
func (m *modes) scan(b []byte) {
	for _, c := range b {
		switch m.state {
		case scanGround:
			if c == 0x1b {
				m.state = scanEsc
			}
		case scanEsc:
			if c == '[' {
				m.state = scanCSI
			} else {
				m.state = scanGround
			}
		case scanCSI:
			if c == '?' {
				m.state = scanPrivate
				m.param = m.param[:0]
			} else {
				m.state = scanGround
			}
		case scanPrivate:
			switch {
			case (c >= '0' && c <= '9') || c == ';':
				if len(m.param) < 64 {
					m.param = append(m.param, c)
				}
			case c == 'h' || c == 'l':
				m.apply(string(m.param), c == 'h')
				m.state = scanGround
			default:
				m.state = scanGround
			}
		}
	}
}

// apply records each mode a sequence names.
func (m *modes) apply(params string, on bool) {
	for _, p := range strings.Split(params, ";") {
		n, err := strconv.Atoi(p)
		if err != nil {
			continue
		}
		reset, tracked := trackedModes[n]
		if !tracked {
			continue
		}
		if m.set == nil {
			m.set = map[int]bool{}
		}
		if on == reset {
			delete(m.set, n)
		} else {
			m.set[n] = on
		}
	}
}

func (m *modes) on(n int) bool {
	if v, ok := m.set[n]; ok {
		return v
	}
	return trackedModes[n]
}

// bracketedPaste reports whether the program asked for pastes to be marked.
func (m *modes) bracketedPaste() bool { return m.on(modeBracketedPaste) }

// altScreen reports whether a full-screen program is showing.
func (m *modes) altScreen() bool {
	return m.on(modeAltScreenSaved) || m.on(modeAltScreen) || m.on(modeAltScreenOld)
}

// restore is what puts a reset terminal in these modes, but for which screen
// is in view: the screen's replay puts that right.
func (m *modes) restore() string {
	nums := make([]int, 0, len(m.set))
	for n := range m.set {
		if n != modeAltScreenOld && n != modeAltScreen && n != modeAltScreenSaved {
			nums = append(nums, n)
		}
	}
	sort.Ints(nums)
	var b strings.Builder
	for _, n := range nums {
		b.WriteString("\x1b[?")
		b.WriteString(strconv.Itoa(n))
		if m.set[n] {
			b.WriteByte('h')
		} else {
			b.WriteByte('l')
		}
	}
	return b.String()
}

// oscScanner reads the working directory a shell reports: OSC 7
// (`file://host/path`), which zsh, fish and many prompts send, and OSC 9;9
// (`"C:\path"`), which PowerShell and cmd prompts send for Windows Terminal.
type oscScanner struct {
	state int
	body  []byte
}

const (
	oscGround = iota
	oscEsc
	oscBody
	oscBodyEsc
)

const maxOSCBody = 4096

// scan reads b, and returns the last directory it reported, or "".
func (s *oscScanner) scan(b []byte) string {
	found := ""
	for _, c := range b {
		switch s.state {
		case oscGround:
			if c == 0x1b {
				s.state = oscEsc
			}
		case oscEsc:
			if c == ']' {
				s.state = oscBody
				s.body = s.body[:0]
			} else {
				s.state = oscGround
			}
		case oscBody:
			switch c {
			case 0x07:
				if d := oscDir(string(s.body)); d != "" {
					found = d
				}
				s.state = oscGround
			case 0x1b:
				s.state = oscBodyEsc
			default:
				if len(s.body) < maxOSCBody {
					s.body = append(s.body, c)
				} else {
					s.state = oscGround
				}
			}
		case oscBodyEsc:
			if c == '\\' {
				if d := oscDir(string(s.body)); d != "" {
					found = d
				}
			}
			s.state = oscGround
		}
	}
	return found
}

// oscDir is the directory one OSC body reports, or "".
func oscDir(body string) string {
	if rest, ok := strings.CutPrefix(body, "7;"); ok {
		u, err := url.Parse(rest)
		if err != nil || u.Scheme != "file" || u.Path == "" {
			return ""
		}
		p := u.Path
		if runtime.GOOS == "windows" && len(p) > 2 && p[0] == '/' && p[2] == ':' {
			p = p[1:]
		}
		return p
	}
	if rest, ok := strings.CutPrefix(body, "9;9;"); ok {
		return strings.Trim(rest, `"`)
	}
	return ""
}
