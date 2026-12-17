//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import "strings"

// maxCommandLine caps a job's command line as it is listed: it names the job
// for a person, and an argument list can be enormous.
const maxCommandLine = 1024

// joinArgs is a command's arguments as one line, capped at maxCommandLine.
func joinArgs(args []string) string {
	line := strings.TrimSpace(strings.Join(args, " "))
	if len(line) > maxCommandLine {
		line = strings.ToValidUTF8(line[:maxCommandLine], "") + "…"
	}
	return line
}
