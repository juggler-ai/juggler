//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Production stub for ycrdt_lock_order.go: the check costs a stack walk per
// acquisition, so release builds leave it out.

//go:build production

package worker

// checkYcrdtLockOrder is a no-op in production builds.
func checkYcrdtLockOrder(*watchedMutex) int64 { return 0 }

// noteYcrdtLockTaken is a no-op in production builds.
func noteYcrdtLockTaken(*watchedMutex, int64) {}

// noteYcrdtLockReleased is a no-op in production builds.
func noteYcrdtLockReleased(*watchedMutex) {}
