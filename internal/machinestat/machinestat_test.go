//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machinestat

import (
	"runtime"
	"testing"
	"time"
)

func TestBetween(t *testing.T) {
	t0 := time.Unix(1000, 0)
	at := func(secs float64) time.Time { return t0.Add(time.Duration(secs * float64(time.Second))) }
	base := counters{at: t0, cpuBusy: 100, cpuTotal: 400, cpuOK: true, netRx: 1000, netTx: 500, netOK: true}

	t.Run("rates over the interval", func(t *testing.T) {
		r := between(base, counters{at: at(2), cpuBusy: 150, cpuTotal: 600, cpuOK: true, netRx: 3000, netTx: 900, netOK: true})
		if r.cpuPercent == nil || *r.cpuPercent != 25 {
			t.Fatalf("cpu = %v, want 25", r.cpuPercent)
		}
		if r.netRx == nil || *r.netRx != 1000 || *r.netTx != 200 {
			t.Fatalf("net = %v/%v, want 1000/200", r.netRx, r.netTx)
		}
	})
	t.Run("a counter that went backwards gives no rate", func(t *testing.T) {
		r := between(base, counters{at: at(1), cpuBusy: 50, cpuTotal: 500, cpuOK: true, netRx: 10, netTx: 900, netOK: true})
		if r.cpuPercent != nil || r.netRx != nil || r.netTx != nil {
			t.Fatalf("got %+v, want nothing", r)
		}
	})
	t.Run("no time passed gives no rate", func(t *testing.T) {
		r := between(base, base)
		if r.cpuPercent != nil || r.netRx != nil {
			t.Fatalf("got %+v, want nothing", r)
		}
	})
	t.Run("a side the platform cannot read gives no rate", func(t *testing.T) {
		r := between(counters{at: t0}, counters{at: at(1), cpuBusy: 1, cpuTotal: 2, cpuOK: true})
		if r.cpuPercent != nil || r.netRx != nil {
			t.Fatalf("got %+v, want nothing", r)
		}
	})
}

// fakeClock drives a Sampler: every read is the clock's time and a counter
// that has risen by one busy tick in two, and one byte a millisecond.
type fakeClock struct {
	now   time.Time
	reads int
	slept time.Duration
}

func (f *fakeClock) read() counters {
	f.reads++
	ms := uint64(f.now.Sub(time.Unix(0, 0)).Milliseconds())
	return counters{at: f.now, cpuBusy: ms, cpuTotal: 2 * ms, cpuOK: true, netRx: ms, netTx: ms, netOK: true}
}

func newFakeSampler(f *fakeClock) *Sampler {
	s := NewSampler()
	s.read = f.read
	s.sleep = func(d time.Duration) { f.slept += d; f.now = f.now.Add(d) }
	s.readInfo = func() Info { return Info{OS: "test"} }
	s.readOther = func(string, *Status) {}
	return s
}

func TestSamplerPrimesAndShares(t *testing.T) {
	f := &fakeClock{now: time.Unix(1000, 0)}
	s := newFakeSampler(f)

	first := s.Read("")
	if f.slept != primeInterval || f.reads != 2 {
		t.Fatalf("first read slept %v over %d reads, want one prime interval over two", f.slept, f.reads)
	}
	if first.CPUPercent == nil || *first.CPUPercent != 50 || first.NetRxRate == nil || *first.NetRxRate != 1000 {
		t.Fatalf("first read = cpu %v rx %v, want 50 and 1000", first.CPUPercent, first.NetRxRate)
	}

	// Another reader soon after shares those rates rather than taking a
	// reading over a few milliseconds.
	f.now = f.now.Add(100 * time.Millisecond)
	f.slept = 0
	again := s.Read("")
	if f.slept != 0 || again.CPUPercent == nil || *again.CPUPercent != 50 {
		t.Fatalf("a read inside minInterval slept %v and gave %v", f.slept, again.CPUPercent)
	}

	// A reading after a long gap primes again rather than averaging the gap.
	f.now = f.now.Add(staleAfter + time.Second)
	_ = s.Read("")
	if f.slept != primeInterval {
		t.Fatalf("a read after a long gap slept %v, want a fresh prime", f.slept)
	}
}

// TestReadThisMachine reads the real machine. Only what every supported
// platform reports is asserted; the rest is logged for a person to judge.
func TestReadThisMachine(t *testing.T) {
	st := NewSampler().Read(t.TempDir())
	t.Logf("%+v cpu=%v load=%v rx=%v tx=%v", st.Info, deref(st.CPUPercent), st.Load, deref(st.NetRxRate), deref(st.NetTxRate))
	if st.OS != runtime.GOOS || st.Arch != runtime.GOARCH || st.CPUs < 1 {
		t.Fatalf("identity = %+v", st.Info)
	}
	switch runtime.GOOS {
	case "darwin", "linux", "windows":
	default:
		return
	}
	if st.OSName == "" || st.UptimeSeconds <= 0 {
		t.Errorf("os name %q, uptime %d", st.OSName, st.UptimeSeconds)
	}
	if st.MemoryTotal == 0 || st.MemoryUsed == 0 || st.MemoryUsed > st.MemoryTotal {
		t.Errorf("memory %d of %d", st.MemoryUsed, st.MemoryTotal)
	}
	if st.DiskTotal == 0 || st.DiskFree > st.DiskTotal {
		t.Errorf("disk %d free of %d", st.DiskFree, st.DiskTotal)
	}
	if st.CPUPercent == nil || *st.CPUPercent < 0 || *st.CPUPercent > 100 {
		t.Errorf("cpu %v", deref(st.CPUPercent))
	}
}

func deref(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}
