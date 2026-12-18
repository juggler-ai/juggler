//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build linux

package machinestat

import "testing"

func TestCPUTicks(t *testing.T) {
	// user nice system idle iowait irq softirq steal guest guest_nice
	busy, total, ok := cpuTicks("cpu  100 10 50 800 40 0 0 0 7 7\ncpu0 1 2 3 4\n")
	if !ok || busy != 160 || total != 1000 {
		t.Fatalf("busy %d total %d ok %v, want 160 1000 true (iowait idle, guest not added again)", busy, total, ok)
	}
	if _, _, ok := cpuTicks("intr 1 2 3\n"); ok {
		t.Fatal("a file without the cpu line read as ok")
	}
}

func TestNetBytes(t *testing.T) {
	dev := `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999 1 0 0 0 0 0 0 9999 1 0 0 0 0 0 0
  eth0: 1000 1 0 0 0 0 0 0 200 1 0 0 0 0 0 0
docker0: 5000 1 0 0 0 0 0 0 5000 1 0 0 0 0 0 0
`
	rx, tx, ok := netBytes(dev, func(name string) bool { return name == "eth0" })
	if !ok || rx != 1000 || tx != 200 {
		t.Fatalf("physical only: %d/%d %v, want 1000/200", rx, tx, ok)
	}
	rx, tx, _ = netBytes(dev, func(string) bool { return false })
	if rx != 6000 || tx != 5200 {
		t.Fatalf("no physical interface (a container): %d/%d, want every one but lo", rx, tx)
	}
}

func TestMemInfo(t *testing.T) {
	used, total := memInfo("MemTotal:       1000 kB\nMemFree:  100 kB\nMemAvailable:    600 kB\n")
	if total != 1000*1024 || used != 400*1024 {
		t.Fatalf("used %d total %d", used, total)
	}
	if used, total := memInfo("MemTotal: 1000 kB\n"); used != 0 || total != 1000*1024 {
		t.Fatalf("without MemAvailable: used %d total %d, want 0 (unknown) and the total", used, total)
	}
}

func TestOSRelease(t *testing.T) {
	name, version := osRelease("PRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nNAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\n")
	if name != "Ubuntu" || version != "24.04" {
		t.Fatalf("%q %q", name, version)
	}
}
