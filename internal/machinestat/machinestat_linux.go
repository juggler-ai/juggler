//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build linux

package machinestat

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func readInfo() Info {
	info := baseInfo()
	info.OSName, info.OSVersion = osRelease(readFile("/etc/os-release"))
	if info.OSName == "" {
		info.OSName = "Linux"
		info.OSVersion = strings.TrimSpace(readFile("/proc/sys/kernel/osrelease"))
	}
	info.CPUModel = cpuModel(readFile("/proc/cpuinfo"))
	return info
}

// osRelease reads the distribution's name and version out of os-release(5).
func osRelease(text string) (name, version string) {
	for _, line := range strings.Split(text, "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		value = strings.Trim(value, `"'`)
		switch key {
		case "NAME":
			name = value
		case "VERSION_ID":
			version = value
		}
	}
	return name, version
}

// cpuModel is the first processor's name: "model name" on x86, and on the ARM
// boards that give a name at all, "Model" or "Hardware".
func cpuModel(text string) string {
	fallback := ""
	for _, line := range strings.Split(text, "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		key, value = strings.TrimSpace(key), strings.TrimSpace(value)
		switch key {
		case "model name":
			return value
		case "Model", "Hardware":
			if fallback == "" {
				fallback = value
			}
		}
	}
	return fallback
}

func readCounters() counters {
	c := counters{at: time.Now()}
	c.cpuBusy, c.cpuTotal, c.cpuOK = cpuTicks(readFile("/proc/stat"))
	c.netRx, c.netTx, c.netOK = netBytes(readFile("/proc/net/dev"), isPhysical)
	return c
}

// cpuTicks reads the all-cores line of /proc/stat. Idle is idle plus iowait:
// a core waiting on the disk is not doing work. Guest time is already inside
// user and nice, so only the first eight columns are summed.
func cpuTicks(text string) (busy, total uint64, ok bool) {
	line, _, _ := strings.Cut(text, "\n")
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, false
	}
	var idle uint64
	for i, f := range fields[1:min(len(fields), 9)] {
		n, err := strconv.ParseUint(f, 10, 64)
		if err != nil {
			return 0, 0, false
		}
		total += n
		if i == 3 || i == 4 {
			idle += n
		}
	}
	return total - idle, total, true
}

// isPhysical says whether a network interface is backed by a device, so that
// bridges, veths and tunnels — which carry the same bytes again — are not
// counted.
func isPhysical(name string) bool {
	_, err := os.Stat(filepath.Join("/sys/class/net", name, "device"))
	return err == nil
}

// netBytes sums /proc/net/dev's received and transmitted bytes over the
// interfaces physical names. Inside a container no interface has a device, so
// then every one but loopback is counted.
func netBytes(text string, physical func(string) bool) (rx, tx uint64, ok bool) {
	type row struct {
		name   string
		rx, tx uint64
	}
	var rows []row
	sc := bufio.NewScanner(strings.NewReader(text))
	for sc.Scan() {
		name, rest, found := strings.Cut(sc.Text(), ":")
		if !found {
			continue
		}
		name = strings.TrimSpace(name)
		fields := strings.Fields(rest)
		if name == "lo" || len(fields) < 9 {
			continue
		}
		r, err1 := strconv.ParseUint(fields[0], 10, 64)
		t, err2 := strconv.ParseUint(fields[8], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		rows = append(rows, row{name, r, t})
	}
	if len(rows) == 0 {
		return 0, 0, false
	}
	anyPhysical := false
	for _, r := range rows {
		if physical(r.name) {
			anyPhysical = true
			rx += r.rx
			tx += r.tx
		}
	}
	if !anyPhysical {
		for _, r := range rows {
			rx += r.rx
			tx += r.tx
		}
	}
	return rx, tx, true
}

func readOther(diskPath string, s *Status) {
	s.MemoryUsed, s.MemoryTotal = memInfo(readFile("/proc/meminfo"))
	if up := strings.Fields(readFile("/proc/uptime")); len(up) > 0 {
		if secs, err := strconv.ParseFloat(up[0], 64); err == nil {
			s.UptimeSeconds = int64(secs)
		}
	}
	readDisk(diskPath, s)
}

// memInfo is MemTotal less MemAvailable — the kernel's own estimate of what can
// be had without swapping, which counts reclaimable cache as free.
func memInfo(text string) (used, total uint64) {
	var avail uint64
	haveAvail := false
	for _, line := range strings.Split(text, "\n") {
		key, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			continue
		}
		n, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			continue
		}
		switch key {
		case "MemTotal":
			total = n * 1024
		case "MemAvailable":
			avail, haveAvail = n*1024, true
		}
	}
	if total == 0 || !haveAvail || avail > total {
		return 0, total
	}
	return total - avail, total
}

func readFile(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return string(data)
}
