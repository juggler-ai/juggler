//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package gitclockstest provides the single test helper for taking the git
// clocks out of what a test measures. It lives apart from gitclocks so that
// only tests carry it.
package gitclockstest

import (
	"time"

	"juggler/cmd/juggler/internal/gitclocks"
)

// Lend replaces every git clock — the card's, the review's and the diff's —
// with perCmd for one command and budget for a whole request, and returns the
// func that puts the shipped values back. A test asking what git reports over a
// fixture of a handful of files is not asking how fast a loaded machine runs
// git, and the shipped seconds would make it measure the second. Not safe to
// call while a read is in flight.
func Lend(perCmd, budget time.Duration) (restore func()) {
	status, review, diff := gitclocks.Status, gitclocks.Review, gitclocks.Diff
	lent := gitclocks.Clock{PerCmd: perCmd, Budget: budget}
	gitclocks.Status, gitclocks.Review, gitclocks.Diff = lent, lent, lent
	return func() {
		gitclocks.Status, gitclocks.Review, gitclocks.Diff = status, review, diff
	}
}
