//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build darwin || linux

package machinestat

import "golang.org/x/sys/unix"

// readDisk fills in the volume holding path: the blocks an unprivileged
// process may still use (Bavail, not Bfree, which counts root's reserve), and
// the volume's size.
func readDisk(path string, s *Status) {
	if path == "" {
		return
	}
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return
	}
	bsize := uint64(st.Bsize) //nolint:unconvert,gosec // int64 on Linux, uint32 on macOS; never negative
	s.DiskFree = st.Bavail * bsize
	s.DiskTotal = st.Blocks * bsize
}
