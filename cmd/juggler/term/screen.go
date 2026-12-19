//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import (
	"runtime"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/width"
)

// screen is a minimal terminal emulator: what a terminal shows, worked out
// from what its shell printed, so that it can be kept as the lines it shows
// rather than as the bytes that drew them.
//
// The bytes are no record of a session on their own. A program may draw by
// moving the cursor to a row of the screen — Windows' ConPTY draws everything
// so, again at every resize — and those moves land where they did only on the
// screen they were printed to. Replayed on any other, after other lines, at
// another size, they land somewhere else. What a screen renders (render) is
// plain lines, which read the same at any size and after anything.
//
// The same screen is what a viewer attaching is sent (replay): drawn at its
// size, it puts every row and the cursor where the shell's next output
// expects them, whatever sizes that output was printed at before.
//
// It does as much as that needs: the cursor, scrolling, erasing, the main and
// alternate screens and the colours and styles of each character. Whatever
// else a program sends (titles, queries, modes no line shows) is read past.
type screen struct {
	cols, rows int
	// conpty is whether it is resized as a ConPTY resizes its own screen,
	// which its viewers are told to do too (Info.ConPTYBuild): rows added
	// come in blank at the foot, none back from the scrollback.
	conpty     bool
	lines      []line // the screen in view: rows of them
	scrollback []line // what scrolled off the top of the main screen, oldest first

	main  []line // the main screen while the alternate one is in view, else nil
	saved cursor // where the cursor was saved (ESC 7, CSI s)
	alt   cursor // the main screen's cursor while the alternate one is in view

	x, y     int
	wrapNext bool // the last column was written: the next character goes on the next line
	pen      pen
	top, bot int // the scrolling region's first and last rows
	origin   bool
	noWrap   bool

	state  int
	params []byte
	carry  []byte // the start of a UTF-8 sequence a write split
}

// maxScrollbackLines is how many lines a screen keeps scrolled back.
const maxScrollbackLines = 10000

// conptyScreens is whether screens are resized as a ConPTY resizes: every
// shell runs on one on Windows. A variable so tests can say.
var conptyScreens = runtime.GOOS == "windows"

// line is one row of characters, and whether it carries on in the next row
// (the text ran past the last column). A divider is the row between a
// restored history and what followed it, which a viewer draws its own words
// in (restoreHistory).
type line struct {
	cells   []cell
	wrapped bool
	divider bool
}

// cell is one column of a line: the character drawn there, "" for nothing,
// and how it is drawn. The column after a double-width character is its tail.
type cell struct {
	ch   string
	pen  pen
	wide bool // a double-width character
	tail bool // the second column of one
}

// pen is how characters are drawn: the SGR attributes in force.
type pen struct {
	flags  uint16 // bit n is SGR attribute n (1 bold ... 9 strike)
	fg, bg string // SGR parameters of each colour: "31", "38;5;208", "38;2;1;2;3"; "" for the default
}

type cursor struct {
	x, y int
	pen  pen
}

// Parser states.
const (
	vtGround = iota
	vtEsc
	vtEscSkip // an escape that takes one byte more, which is read past
	vtCSI
	vtString    // a control string (OSC, DCS, APC, PM, SOS): read past
	vtStringEsc // an ESC inside one: perhaps its end
)

const maxCSIParams = 64

func newScreen(cols, rows int) *screen {
	s := &screen{conpty: conptyScreens}
	s.cols, s.rows = clampSize(cols, rows)
	s.lines = make([]line, s.rows)
	s.bot = s.rows - 1
	return s
}

// write reads what a program printed.
func (s *screen) write(b []byte) {
	for _, c := range b {
		s.feed(c)
	}
}

func (s *screen) feed(c byte) {
	switch s.state {
	case vtGround:
		switch {
		case len(s.carry) > 0 || c >= 0x80:
			s.carry = append(s.carry, c)
			if utf8.FullRune(s.carry) {
				r, _ := utf8.DecodeRune(s.carry)
				s.carry = s.carry[:0]
				s.print(r)
			}
		case c >= 0x20 && c < 0x7f:
			s.print(rune(c))
		default:
			s.control(c)
		}
	case vtEsc:
		s.state = vtGround
		s.escape(c)
	case vtEscSkip:
		s.state = vtGround
	case vtCSI:
		switch {
		case c >= 0x40 && c <= 0x7e:
			s.state = vtGround
			s.csi(string(s.params), c)
		case c >= 0x20:
			if len(s.params) < maxCSIParams {
				s.params = append(s.params, c)
			}
		default:
			s.control(c)
		}
	case vtString:
		switch c {
		case 0x07:
			s.state = vtGround
		case 0x1b:
			s.state = vtStringEsc
		}
	case vtStringEsc:
		if c == '\\' {
			s.state = vtGround
		} else {
			s.state = vtEsc
			s.feed(c)
		}
	}
}

// control carries out a C0 control character.
func (s *screen) control(c byte) {
	switch c {
	case 0x1b:
		s.state = vtEsc
		s.carry = s.carry[:0]
	case '\r':
		s.x, s.wrapNext = 0, false
	case '\n', 0x0b, 0x0c:
		s.lineFeed()
	case '\b':
		if s.x > 0 {
			s.x--
		}
		s.wrapNext = false
	case '\t':
		s.x = min((s.x/8+1)*8, s.cols-1)
		s.wrapNext = false
	}
}

// escape carries out ESC c.
func (s *screen) escape(c byte) {
	switch c {
	case '[':
		s.state = vtCSI
		s.params = s.params[:0]
	case ']', 'P', 'X', '^', '_':
		s.state = vtString
	case '(', ')', '*', '+', '-', '.', '/', '#', '%', ' ':
		s.state = vtEscSkip
	case '7':
		s.saved = cursor{s.x, s.y, s.pen}
	case '8':
		s.restoreCursor(s.saved)
	case 'D':
		s.lineFeed()
	case 'E':
		s.x = 0
		s.lineFeed()
	case 'M':
		s.reverseIndex()
	case 'c':
		s.reset()
	}
}

// reset is a full reset (ESC c): the screen cleared, the scrollback kept.
func (s *screen) reset() {
	if s.main != nil {
		s.lines, s.main = s.main, nil
	}
	s.eraseDisplay(2)
	s.x, s.y, s.wrapNext = 0, 0, false
	s.pen = pen{}
	s.top, s.bot = 0, s.rows-1
	s.origin, s.noWrap = false, false
}

// csi carries out CSI params final. A prefix (? > = <) is the first byte of
// params, and an intermediate its last.
func (s *screen) csi(params string, final byte) {
	prefix := byte(0)
	if params != "" && params[0] >= '<' && params[0] <= '?' {
		prefix, params = params[0], params[1:]
	}
	if params != "" && params[len(params)-1] >= 0x20 && params[len(params)-1] <= 0x2f {
		return // with an intermediate: nothing a line shows
	}
	if prefix == '?' {
		if final == 'h' || final == 'l' {
			for _, n := range csiNumbers(params) {
				s.privateMode(n, final == 'h')
			}
		}
		return
	}
	if prefix != 0 {
		return
	}
	nums := csiNumbers(params)
	arg := func(i, def int) int {
		if i < len(nums) && nums[i] > 0 {
			return nums[i]
		}
		return def
	}
	if final != 'm' {
		s.wrapNext = false
	}
	switch final {
	case 'A':
		s.cursorUp(arg(0, 1))
	case 'B', 'e':
		s.cursorDown(arg(0, 1))
	case 'C', 'a':
		s.x = min(s.x+arg(0, 1), s.cols-1)
	case 'D':
		s.x = max(s.x-arg(0, 1), 0)
	case 'E':
		s.cursorDown(arg(0, 1))
		s.x = 0
	case 'F':
		s.cursorUp(arg(0, 1))
		s.x = 0
	case 'G', '`':
		s.x = min(arg(0, 1), s.cols) - 1
	case 'd':
		s.moveTo(s.x, arg(0, 1)-1)
	case 'H', 'f':
		s.moveTo(arg(1, 1)-1, arg(0, 1)-1)
	case 'J':
		s.eraseDisplay(arg(0, 0))
	case 'K':
		s.eraseLine(arg(0, 0))
	case 'X':
		s.blank(s.y, s.x, min(s.x+arg(0, 1), s.cols))
	case 'P':
		s.deleteChars(arg(0, 1))
	case '@':
		s.insertChars(arg(0, 1))
	case 'L':
		if s.y >= s.top && s.y <= s.bot {
			s.scrollDown(s.y, arg(0, 1))
			s.x = 0
		}
	case 'M':
		if s.y >= s.top && s.y <= s.bot {
			s.scrollUp(s.y, arg(0, 1))
			s.x = 0
		}
	case 'S':
		s.scrollUp(s.top, arg(0, 1))
	case 'T':
		if len(nums) <= 1 {
			s.scrollDown(s.top, arg(0, 1))
		}
	case 'r':
		top, bot := arg(0, 1)-1, arg(1, s.rows)-1
		if top < bot && bot < s.rows {
			s.top, s.bot = top, bot
			s.moveTo(0, 0)
		}
	case 'm':
		s.sgr(params)
	case 's':
		s.saved = cursor{s.x, s.y, s.pen}
	case 'u':
		s.restoreCursor(s.saved)
	}
}

// csiNumbers is a CSI's numeric parameters; an empty one is 0. Colons, which
// separate the parts of one parameter, are read as semicolons.
func csiNumbers(params string) []int {
	if params == "" {
		return nil
	}
	var out []int
	for _, p := range strings.Split(strings.ReplaceAll(params, ":", ";"), ";") {
		n, _ := strconv.Atoi(p)
		out = append(out, n)
	}
	return out
}

// privateMode sets DEC private mode n.
func (s *screen) privateMode(n int, on bool) {
	switch n {
	case 6:
		s.origin = on
		s.moveTo(0, 0)
	case 7:
		s.noWrap = !on
	case modeAltScreenOld, modeAltScreen, modeAltScreenSaved:
		if on && s.main == nil {
			s.alt = cursor{s.x, s.y, s.pen}
			s.main, s.lines = s.lines, make([]line, s.rows)
			s.top, s.bot = 0, s.rows-1
		} else if !on && s.main != nil {
			s.lines, s.main = s.main, nil
			s.top, s.bot = 0, s.rows-1
			s.restoreCursor(s.alt)
		}
	}
}

func (s *screen) restoreCursor(c cursor) {
	s.x, s.y, s.pen = min(c.x, s.cols-1), min(c.y, s.rows-1), c.pen
	s.wrapNext = false
}

// moveTo moves the cursor to column x and row y, rows counted from the top of
// the scrolling region in origin mode.
func (s *screen) moveTo(x, y int) {
	if s.origin {
		y = min(y+s.top, s.bot)
	}
	s.x = min(max(x, 0), s.cols-1)
	s.y = min(max(y, 0), s.rows-1)
	s.wrapNext = false
}

func (s *screen) cursorUp(n int) {
	limit := 0
	if s.y >= s.top {
		limit = s.top
	}
	s.y = max(s.y-n, limit)
}

func (s *screen) cursorDown(n int) {
	limit := s.rows - 1
	if s.y <= s.bot {
		limit = s.bot
	}
	s.y = min(s.y+n, limit)
}

// lineFeed moves the cursor down a row, scrolling at the region's foot.
func (s *screen) lineFeed() {
	s.wrapNext = false
	switch {
	case s.y == s.bot:
		s.scrollUp(s.top, 1)
	case s.y < s.rows-1:
		s.y++
	}
}

// reverseIndex moves the cursor up a row, scrolling at the region's head.
func (s *screen) reverseIndex() {
	s.wrapNext = false
	switch {
	case s.y == s.top:
		s.scrollDown(s.top, 1)
	case s.y > 0:
		s.y--
	}
}

// scrollUp moves the rows from `from` to the region's foot up by n, blank rows
// coming in at the foot. Rows scrolled off the top of the main screen are kept
// in the scrollback.
func (s *screen) scrollUp(from, n int) {
	n = min(n, s.bot-from+1)
	if n <= 0 {
		return
	}
	if from == 0 && s.main == nil {
		s.keep(s.lines[:n]...)
	}
	copy(s.lines[from:], s.lines[from+n:s.bot+1])
	for i := s.bot - n + 1; i <= s.bot; i++ {
		s.lines[i] = line{}
	}
}

// scrollDown moves the rows from `from` to the region's foot down by n, blank
// rows coming in at `from`.
func (s *screen) scrollDown(from, n int) {
	n = min(n, s.bot-from+1)
	if n <= 0 {
		return
	}
	copy(s.lines[from+n:s.bot+1], s.lines[from:s.bot+1-n])
	for i := from; i < from+n; i++ {
		s.lines[i] = line{}
	}
}

// keep adds lines to the scrollback, dropping the oldest beyond its size.
func (s *screen) keep(lines ...line) {
	s.scrollback = append(s.scrollback, lines...)
	if over := len(s.scrollback) - maxScrollbackLines; over > maxScrollbackLines/4 {
		s.scrollback = append([]line{}, s.scrollback[over:]...)
	}
}

// eraseDisplay is CSI n J. Erasing the whole main screen keeps what it showed
// in the scrollback, as the Terminal pin's xterm.js does
// (scrollOnEraseInDisplay).
func (s *screen) eraseDisplay(n int) {
	switch n {
	case 0:
		s.eraseLine(0)
		for y := s.y + 1; y < s.rows; y++ {
			s.lines[y] = line{}
		}
	case 1:
		for y := 0; y < s.y; y++ {
			s.lines[y] = line{}
		}
		s.blank(s.y, 0, s.x+1)
	case 2:
		if s.main == nil {
			last := -1
			for y := range s.lines {
				if !s.lines[y].blank() {
					last = y
				}
			}
			s.keep(s.lines[:last+1]...)
		}
		for y := range s.lines {
			s.lines[y] = line{}
		}
	case 3:
		s.scrollback = nil
	}
}

// eraseLine is CSI n K.
func (s *screen) eraseLine(n int) {
	l := &s.lines[s.y]
	switch n {
	case 0:
		if s.x < len(l.cells) {
			l.cells = l.cells[:s.x]
		}
		l.wrapped = false
	case 1:
		s.blank(s.y, 0, s.x+1)
	case 2:
		*l = line{}
	}
}

// blank empties the columns from..to (exclusive) of row y.
func (s *screen) blank(y, from, to int) {
	l := &s.lines[y]
	for x := from; x < to && x < len(l.cells); x++ {
		l.cells[x] = cell{}
	}
}

func (s *screen) deleteChars(n int) {
	l := &s.lines[s.y]
	if s.x >= len(l.cells) {
		return
	}
	n = min(n, len(l.cells)-s.x)
	l.cells = append(l.cells[:s.x], l.cells[s.x+n:]...)
}

func (s *screen) insertChars(n int) {
	l := &s.lines[s.y]
	if s.x >= len(l.cells) {
		return
	}
	n = min(n, s.cols-s.x)
	l.cells = append(l.cells[:s.x], append(make([]cell, n), l.cells[s.x:]...)...)
	if len(l.cells) > s.cols {
		l.cells = l.cells[:s.cols]
	}
}

// print draws one character at the cursor and moves past it.
func (s *screen) print(r rune) {
	w := runeWidth(r)
	if w == 0 {
		// A combining mark: part of the character before it.
		x := s.x - 1
		if s.wrapNext {
			x = s.x
		}
		l := &s.lines[s.y]
		if x > 0 && x < len(l.cells) && l.cells[x].tail {
			x--
		}
		if x >= 0 && x < len(l.cells) && l.cells[x].ch != "" {
			l.cells[x].ch += string(r)
		}
		return
	}
	if s.wrapNext || (w == 2 && s.x == s.cols-1 && !s.noWrap) {
		if s.noWrap {
			s.wrapNext = false
		} else {
			s.lines[s.y].wrapped = true
			s.x = 0
			s.lineFeed()
		}
	}
	if w > s.cols-s.x {
		return // a double-width character with no room for it
	}
	l := &s.lines[s.y]
	for len(l.cells) < s.x+w {
		l.cells = append(l.cells, cell{})
	}
	// A double-width character half overwritten leaves nothing of it.
	if l.cells[s.x].tail {
		l.cells[s.x-1] = cell{}
	}
	if end := s.x + w; end < len(l.cells) && l.cells[end].tail {
		l.cells[end] = cell{}
	}
	l.cells[s.x] = cell{ch: string(r), pen: s.pen, wide: w == 2}
	if w == 2 {
		l.cells[s.x+1] = cell{pen: s.pen, tail: true}
	}
	s.x += w
	if s.x >= s.cols {
		s.x = s.cols - 1
		s.wrapNext = true
	}
}

// runeWidth is how many columns r takes.
func runeWidth(r rune) int {
	switch {
	case r == 0x200d || unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Me, r) || unicode.Is(unicode.Cf, r):
		return 0
	case r >= 0xfe00 && r <= 0xfe0f: // variation selectors
		return 0
	}
	switch width.LookupRune(r).Kind() {
	case width.EastAsianWide, width.EastAsianFullwidth:
		return 2
	}
	return 1
}

// sgr sets the pen from SGR parameters.
func (s *screen) sgr(params string) {
	nums := csiNumbers(params)
	if len(nums) == 0 {
		s.pen = pen{}
		return
	}
	for i := 0; i < len(nums); i++ {
		n := nums[i]
		switch {
		case n == 0:
			s.pen = pen{}
		case n >= 1 && n <= 9:
			s.pen.flags |= 1 << n
		case n == 21 || n == 22:
			s.pen.flags &^= 1<<1 | 1<<2
		case n >= 23 && n <= 29:
			s.pen.flags &^= 1 << (n - 20)
		case n >= 30 && n <= 37, n >= 90 && n <= 97:
			s.pen.fg = strconv.Itoa(n)
		case n == 39:
			s.pen.fg = ""
		case n >= 40 && n <= 47, n >= 100 && n <= 107:
			s.pen.bg = strconv.Itoa(n)
		case n == 49:
			s.pen.bg = ""
		case n == 38 || n == 48:
			colour, used := extendedColour(nums[i:])
			i += used - 1
			if colour != "" {
				if n == 38 {
					s.pen.fg = colour
				} else {
					s.pen.bg = colour
				}
			}
		}
	}
}

// extendedColour reads a 38 or 48 colour, nums starting at it: the SGR
// parameters that draw it, and how many of nums it took.
func extendedColour(nums []int) (string, int) {
	if len(nums) >= 3 && nums[1] == 5 {
		return strconv.Itoa(nums[0]) + ";5;" + strconv.Itoa(nums[2]), 3
	}
	if len(nums) >= 5 && nums[1] == 2 {
		return strconv.Itoa(nums[0]) + ";2;" + strconv.Itoa(nums[2]) + ";" + strconv.Itoa(nums[3]) + ";" + strconv.Itoa(nums[4]), 5
	}
	return "", len(nums)
}

// sgrCode is what draws in p, from the default pen.
func (p pen) sgrCode() string {
	var b strings.Builder
	b.WriteString("\x1b[0")
	for n := 1; n <= 9; n++ {
		if p.flags&(1<<n) != 0 {
			b.WriteByte(';')
			b.WriteString(strconv.Itoa(n))
		}
	}
	if p.fg != "" {
		b.WriteByte(';')
		b.WriteString(p.fg)
	}
	if p.bg != "" {
		b.WriteByte(';')
		b.WriteString(p.bg)
	}
	b.WriteByte('m')
	return b.String()
}

// visibleWidth is how many of a line's first n columns text writes: up to
// the last that shows anything.
func visibleWidth(l line, n int) int {
	cells := l.cells[:min(n, len(l.cells))]
	for len(cells) > 0 && !cells[len(cells)-1].shows() {
		cells = cells[:len(cells)-1]
	}
	return len(cells)
}

// shows reports whether a cell shows anything: a character, the second
// column of one, or a background.
func (c cell) shows() bool {
	return c.tail || (c.ch != "" && c.ch != " ") || c.pen.bg != "" || c.pen.flags&(1<<7) != 0
}

func (l line) blank() bool {
	for _, c := range l.cells {
		if c.shows() {
			return false
		}
	}
	return true
}

// resize makes the screen cols by rows, as xterm.js does its own: rows taken
// away go from the blank foot below the cursor first, then from the top into
// the scrollback; rows added come back from the scrollback first, or on a
// ConPTY's screen come in blank at the foot. Lines wider than the screen keep
// what is past its edge.
func (s *screen) resize(cols, rows int) {
	cols, rows = clampSize(cols, rows)
	if s.main != nil {
		s.main = resizeRows(s.main, rows, s.alt.y)
		s.lines = resizeRows(s.lines, rows, s.y)
	} else {
		var moved int
		s.lines, moved = resizeMain(s, rows)
		s.y += moved
	}
	s.cols, s.rows = cols, rows
	s.x, s.y = min(s.x, cols-1), min(max(s.y, 0), rows-1)
	s.alt.x, s.alt.y = min(s.alt.x, cols-1), min(s.alt.y, rows-1)
	s.top, s.bot = 0, rows-1
	s.wrapNext = false
}

// resizeMain resizes the main screen in view to rows, and returns its lines
// and how far the cursor moved down.
func resizeMain(s *screen, rows int) ([]line, int) {
	lines := s.lines
	moved := 0
	for len(lines) > rows && len(lines)-1 > s.y && lines[len(lines)-1].blank() {
		lines = lines[:len(lines)-1]
	}
	if over := len(lines) - rows; over > 0 {
		s.keep(lines[:over]...)
		lines = lines[over:]
		moved -= over
	}
	if short := rows - len(lines); short > 0 && s.conpty {
		return append(append([]line{}, lines...), make([]line, short)...), moved
	}
	if short := rows - len(lines); short > 0 {
		back := min(short, len(s.scrollback))
		lines = append(append(append([]line{}, s.scrollback[len(s.scrollback)-back:]...), lines...), make([]line, short-back)...)
		s.scrollback = s.scrollback[:len(s.scrollback)-back]
		moved += back
	}
	return append([]line{}, lines...), moved
}

// resizeRows resizes a screen with no scrollback to rows.
func resizeRows(lines []line, rows, cursorY int) []line {
	for len(lines) > rows && len(lines)-1 > cursorY && lines[len(lines)-1].blank() {
		lines = lines[:len(lines)-1]
	}
	if over := len(lines) - rows; over > 0 {
		lines = lines[over:]
	}
	return append(append([]line{}, lines...), make([]line, rows-len(lines))...)
}

// restoreHistory draws a history restored from a snapshot (screen.render's
// lines), a divider row under it, and leaves the cursor on the row below:
// where a shell started after a restart begins. A viewer draws the same rows
// at the same size, its own words in the divider (replay).
func (s *screen) restoreHistory(history []byte) {
	if len(history) == 0 {
		return
	}
	s.write(history)
	s.write([]byte("\r\n"))
	s.lines[s.y].divider = true
	s.write([]byte("\r\n"))
}

// replay is what draws the screen on a viewer's fresh terminal of the same
// size: every row, the cursor where it is and the pen it draws with. With a
// divider, history is the rows above it, each ended by a line break, and data
// the rows below it, for the viewer to draw its divider between; without one,
// history is empty and data is every row. Rows in view are cut at the edge,
// so each takes one row and the cursor lands on the row it is on here; a row
// the next carries on from is drawn to the edge, to wrap there as it did.
func (s *screen) replay() (history string, divider bool, data string) {
	view := s.lines
	if s.main != nil {
		view = s.main
	}
	// Each row's text, and what goes after it: a line break, or nothing for a
	// row that wraps into the next.
	rows := make([]string, 0, len(s.scrollback)+len(view))
	ends := make([]string, 0, cap(rows))
	at := -1
	add := func(l line, inView bool) {
		if l.divider {
			at = len(rows)
		}
		switch {
		case l.wrapped && (len(l.cells) == s.cols || inView && len(l.cells) > s.cols):
			rows = append(rows, l.text(s.cols)+strings.Repeat(" ", s.cols-visibleWidth(l, s.cols)))
			ends = append(ends, "")
		case inView:
			rows = append(rows, l.text(s.cols))
			ends = append(ends, "\r\n")
		default:
			rows = append(rows, l.text(len(l.cells)))
			ends = append(ends, "\r\n")
		}
	}
	for _, l := range s.scrollback {
		add(l, false)
	}
	for _, l := range view {
		add(l, true)
	}
	// join is rows from..to, each but the last followed by its end.
	join := func(from, to int) string {
		var b strings.Builder
		for i := from; i < to; i++ {
			b.WriteString(rows[i])
			if i < to-1 {
				b.WriteString(ends[i])
			}
		}
		return b.String()
	}
	var tail strings.Builder
	if s.main != nil {
		// A full-screen program's screen, over the main one: entered with the
		// main screen's cursor where it was left.
		tail.WriteString("\x1b[" + strconv.Itoa(s.alt.y+1) + ";" + strconv.Itoa(s.alt.x+1) + "H\x1b[?1049h\x1b[H")
		for i, l := range s.lines {
			if i > 0 {
				tail.WriteString("\r\n")
			}
			tail.WriteString(l.text(s.cols))
		}
	}
	if s.top != 0 || s.bot != s.rows-1 {
		tail.WriteString("\x1b[" + strconv.Itoa(s.top+1) + ";" + strconv.Itoa(s.bot+1) + "r")
	}
	y := s.y
	if s.origin {
		tail.WriteString("\x1b[?6h")
		y -= s.top
	}
	tail.WriteString("\x1b[" + strconv.Itoa(y+1) + ";" + strconv.Itoa(s.x+1) + "H")
	if s.noWrap {
		tail.WriteString("\x1b[?7l")
	}
	if s.pen != (pen{}) {
		tail.WriteString(s.pen.sgrCode())
	}
	if at < 0 {
		return "", false, join(0, len(rows)) + tail.String()
	}
	if at > 0 {
		history = join(0, at) + "\r\n"
	}
	if at+1 < len(rows) {
		data = "\r\n" + join(at+1, len(rows))
	}
	return history, true, data + tail.String()
}

// text is the line's first n columns as text with their colours, from the
// default pen and back to it, without what shows nothing at its end.
func (l line) text(n int) string {
	cells := l.cells
	if len(cells) > n {
		cells = cells[:n]
	}
	for len(cells) > 0 && !cells[len(cells)-1].shows() {
		cells = cells[:len(cells)-1]
	}
	var b strings.Builder
	cur := pen{}
	for _, c := range cells {
		if c.tail {
			continue
		}
		if c.pen != cur {
			b.WriteString(c.pen.sgrCode())
			cur = c.pen
		}
		if c.ch != "" {
			b.WriteString(c.ch)
		} else {
			b.WriteByte(' ')
		}
	}
	if cur != (pen{}) {
		b.WriteString("\x1b[0m")
	}
	return b.String()
}

// clearKeepingCursorLine forgets everything but the line the cursor is on,
// which becomes the top line: what the Terminal pin's Clear does.
func (s *screen) clearKeepingCursorLine() {
	s.scrollback = nil
	if s.main != nil {
		return
	}
	kept := s.lines[s.y]
	s.lines = make([]line, s.rows)
	s.lines[0] = kept
	s.y = 0
}

// render is what the main screen and its scrollback show, as lines of text
// with their colours, one after another: no cursor moves, so it reads the
// same written anywhere, at any width. Blank rows before the first and after
// the last that show anything are left out, and so is what a full-screen
// program shows.
func (s *screen) render() []byte {
	view := s.lines
	if s.main != nil {
		view = s.main
	}
	all := make([]line, 0, len(s.scrollback)+len(view))
	all = append(all, s.scrollback...)
	all = append(all, view...)
	for len(all) > 0 && all[len(all)-1].blank() {
		all = all[:len(all)-1]
	}
	for len(all) > 0 && all[0].blank() {
		all = all[1:]
	}
	var b strings.Builder
	for i, l := range all {
		if l.wrapped {
			// Its blank columns too, so the next line carries on after them.
			full := l
			full.wrapped = false
			n := len(l.cells)
			b.WriteString(full.text(n))
			for w := visibleWidth(l, n); w < n; w++ {
				b.WriteByte(' ')
			}
			continue
		}
		b.WriteString(l.text(len(l.cells)))
		if i < len(all)-1 {
			b.WriteString("\r\n")
		}
	}
	return []byte(b.String())
}
