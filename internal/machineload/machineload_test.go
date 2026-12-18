//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineload

import (
	"runtime"
	"testing"
)

// maxCredibleLoad bounds a per-platform reading. Its real job is catching a
// fixed-point average returned without its scale: on macOS the kernel's fscale
// is 2048, so a machine at a load of 0.5 reads as 1024 if the divide is ever
// dropped. No machine this suite runs on has 256 runnable threads, so anything
// past that is a decoding fault rather than a busy box.
const maxCredibleLoad = 256

func TestReadGivesACredibleLoadAverageWhereTheOSHasOne(t *testing.T) {
	r, ok := Read()
	hasLoadAverage := runtime.GOOS == "darwin" || runtime.GOOS == "linux"
	if ok != hasLoadAverage {
		t.Fatalf("Read() ok = %v on %s; want %v — either the platform gained a load average or the decode stopped working", ok, runtime.GOOS, hasLoadAverage)
	}
	if !ok {
		return
	}
	for _, c := range []struct {
		name string
		v    float64
	}{{"one", r.One}, {"five", r.Five}, {"fifteen", r.Fifteen}} {
		if c.v < 0 || c.v > maxCredibleLoad {
			t.Errorf("%s-minute average is %v, outside [0, %d] — the kernel's fixed-point scale is probably not being applied", c.name, c.v, maxCredibleLoad)
		}
	}
	if r.CPUs < 1 {
		t.Errorf("CPUs = %d; a reading with no cores to divide by cannot produce a per-CPU figure", r.CPUs)
	}
}
