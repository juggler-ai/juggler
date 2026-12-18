//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package loadreport renders a machine load reading for a failure block. Tests
// and the test server's machine route quote it, so a browser failure and a Go
// one carry the identical wording. It lives apart from machineload, which
// release programs link, so that only tests and test-capable builds carry it.
package loadreport

import (
	"fmt"
	"runtime"

	"juggler/internal/machineload"
)

// PerCPU is a reading's one-minute average divided by the number of CPUs: runnable work
// per core, which compares across machines where the raw average does not. At or
// under 1 the machine is keeping up; a test starved of a core for seconds needs
// a figure well above that.
func PerCPU(r machineload.Reading) float64 {
	if r.CPUs <= 0 {
		return 0
	}
	return r.One / float64(r.CPUs)
}

// Line renders a reading for a failure block: the three averages, the cores
// they are spread over, and the per-core figure that decides whether this run is
// evidence of anything.
//
// Best-effort by design — it is called while assembling a failure message, and a
// diagnostic must never be the reason a test reports nothing.
func Line() string {
	r, ok := machineload.Read()
	if !ok {
		return fmt.Sprintf("MACHINE LOAD: unavailable on %s (no run-queue average), %d CPUs", runtime.GOOS, runtime.NumCPU())
	}
	return fmt.Sprintf("MACHINE LOAD: %.2f %.2f %.2f over %d CPUs — %.2f per CPU%s",
		r.One, r.Five, r.Fifteen, r.CPUs, PerCPU(r), verdict(r))
}

// verdict names what the number means, so a reader who has never had to care
// about load averages still gets the point. The thresholds are deliberately
// coarse: this decides whether a sighting is worth investigating, not what is
// wrong with it.
func verdict(r machineload.Reading) string {
	switch p := PerCPU(r); {
	case p >= 2:
		return " (SATURATED — this run is not evidence of anything; re-run it on a quiet machine)"
	case p >= 1:
		return " (busy — a timeout here is as likely to be the machine as the code)"
	default:
		return " (quiet — a timeout here is worth investigating)"
	}
}
