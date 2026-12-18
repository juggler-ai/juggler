//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package machineload reports how busy the machine is, for tests to record when
// they fail.
//
// A test that waited a fixed number of seconds and did not get what it wanted
// has two explanations — the code is wrong, or nothing ran — and a failure
// message that carries neither reading cannot tell them apart. Reconstructing it
// afterwards does not work: by the time anyone reads the log the load is gone,
// and wall-clock time for the whole suite is too coarse to attribute to one
// subtest. So a failing test asks the machine directly, and the answer goes in
// the block next to the assertion.
//
// The figure to read is the load per CPU (loadreport.PerCPU). A load
// average of 12 is idle on a 64-core machine and hopeless on a 4-vCPU runner,
// and the same suite runs on both.
package machineload

import "runtime"

// Reading is one sample of the machine's run-queue length, averaged by the
// kernel over the last minute, five minutes and fifteen minutes.
type Reading struct {
	One     float64
	Five    float64
	Fifteen float64
	// CPUs is what the load is being shared between.
	CPUs int
}

// Read samples the load average. ok is false on platforms with no such number
// (Windows keeps no run-queue average), where callers say so rather than
// printing a zero that reads like an idle machine.
func Read() (r Reading, ok bool) {
	one, five, fifteen, ok := readLoadAverage()
	if !ok {
		return Reading{}, false
	}
	return Reading{One: one, Five: five, Fifteen: fifteen, CPUs: runtime.NumCPU()}, true
}
