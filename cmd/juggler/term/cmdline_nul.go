//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build darwin || linux

package term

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
