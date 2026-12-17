//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import "strings"

// maxCommandLine caps a job's command line as it is listed: it names the job
// for a person, and an argument list can be enormous.
const maxCommandLine = 1024

// splitNUL is the NUL-terminated strings at the start of b, at most n of them
// (all of them when n < 0).
func splitNUL(b []byte, n int) []string {
	var out []string
	for len(b) > 0 && n != 0 {
		end := 0
		for end < len(b) && b[end] != 0 {
			end++
		}
		out = append(out, string(b[:end]))
		n--
		if end == len(b) {
			break
		}
		b = b[end+1:]
	}
	return out
}

// joinArgs is a command's arguments as one line, capped at maxCommandLine.
func joinArgs(args []string) string {
	line := strings.TrimSpace(strings.Join(args, " "))
	if len(line) > maxCommandLine {
		line = strings.ToValidUTF8(line[:maxCommandLine], "") + "…"
	}
	return line
}
