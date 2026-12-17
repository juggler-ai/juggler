//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import (
	"encoding/binary"

	"golang.org/x/sys/unix"
)

// commandLineOf is the command line process pid was started with, its
// arguments joined by spaces, or "" when it cannot be read.
//
// kern.procargs2 is the argument count, the executable's path, NUL padding,
// then the arguments, each ending in a NUL, then the environment.
func commandLineOf(pid int) string {
	b, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil || len(b) < 4 {
		return ""
	}
	argc := int(binary.LittleEndian.Uint32(b[:4]))
	rest := b[4:]
	// Skip the executable's path and the padding after it.
	i := 0
	for i < len(rest) && rest[i] != 0 {
		i++
	}
	for i < len(rest) && rest[i] == 0 {
		i++
	}
	return joinArgs(splitNUL(rest[i:], argc))
}
