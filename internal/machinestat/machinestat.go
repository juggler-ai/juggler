//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package machinestat describes the machine a server runs on, for a person
// watching it — often from another computer: what it is (host, OS, CPU,
// memory) and how busy it is right now (CPU, memory, the project's disk, the
// network).
//
// Everything is read through calls any unprivileged process may make: sysctl and
// Mach host statistics on macOS, procfs on Linux, kernel32 and iphlpapi on
// Windows. Nothing here asks for a permission, starts a process or touches the
// network. A figure a platform cannot give is left out rather than reported as
// zero, which would read as an idle machine or an empty disk.
package machinestat

import (
	"os"
	"runtime"
	"sync"
	"time"

	"juggler/internal/machineload"
)

// Info is what the machine is. None of it changes while a server runs, so it
// is read once.
type Info struct {
	Hostname string `json:"hostname,omitempty"`
	// OS is runtime.GOOS; OSName and OSVersion are how the OS names itself
	// ("macOS" "26.1", "Ubuntu" "24.04", "Windows" "11 (26100)").
	OS        string `json:"os"`
	OSName    string `json:"osName,omitempty"`
	OSVersion string `json:"osVersion,omitempty"`
	Arch      string `json:"arch"`
	CPUModel  string `json:"cpuModel,omitempty"`
	CPUs      int    `json:"cpus"`
}

// Status is one reading of the machine. Pointer and zero-omitted fields are the
// ones a platform may not be able to give.
type Status struct {
	Info
	UptimeSeconds int64 `json:"uptimeSeconds,omitempty"`
	// CPUPercent is how much of every core was busy since the reading before.
	CPUPercent *float64 `json:"cpuPercent,omitempty"`
	// Load is the 1, 5 and 15 minute run-queue averages, where the OS keeps them.
	Load        *[3]float64 `json:"load,omitempty"`
	MemoryUsed  uint64      `json:"memoryUsed,omitempty"`
	MemoryTotal uint64      `json:"memoryTotal,omitempty"`
	// DiskFree is what an unprivileged process can still write on the volume
	// holding the path asked about; DiskTotal is that volume's size.
	DiskFree  uint64 `json:"diskFree,omitempty"`
	DiskTotal uint64 `json:"diskTotal,omitempty"`
	// NetRxRate and NetTxRate are bytes per second over the physical network
	// interfaces since the reading before.
	NetRxRate *float64 `json:"netRxRate,omitempty"`
	NetTxRate *float64 `json:"netTxRate,omitempty"`
}

// counters is the platform's running totals at one moment; rates are the
// difference between two of them.
type counters struct {
	at       time.Time
	cpuBusy  uint64
	cpuTotal uint64
	cpuOK    bool
	netRx    uint64
	netTx    uint64
	netOK    bool
}

// rates are what two counters say about the time between them.
type rates struct {
	cpuPercent *float64
	netRx      *float64
	netTx      *float64
}

// between works out the rates from prev to cur. A counter that went backwards
// was reset (an interface came back, a counter wrapped), and says nothing about
// the interval, so its rate is left out rather than read as a huge number.
func between(prev, cur counters) rates {
	var r rates
	secs := cur.at.Sub(prev.at).Seconds()
	if secs <= 0 {
		return r
	}
	if prev.cpuOK && cur.cpuOK && cur.cpuTotal > prev.cpuTotal && cur.cpuBusy >= prev.cpuBusy {
		busy := float64(cur.cpuBusy - prev.cpuBusy)
		total := float64(cur.cpuTotal - prev.cpuTotal)
		pct := min(100, 100*busy/total)
		r.cpuPercent = &pct
	}
	if prev.netOK && cur.netOK && cur.netRx >= prev.netRx && cur.netTx >= prev.netTx {
		rx := float64(cur.netRx-prev.netRx) / secs
		tx := float64(cur.netTx-prev.netTx) / secs
		r.netRx, r.netTx = &rx, &tx
	}
	return r
}

const (
	// minInterval is the shortest span rates are worked out over. Readers
	// asking more often than this — several projects, several windows — share
	// the last rates instead of each getting a jittery figure over a few
	// milliseconds.
	minInterval = time.Second
	// staleAfter is how old the previous counters may be before they are too
	// old to say anything about now: a reading after a long gap takes a short
	// fresh interval of its own.
	staleAfter = 30 * time.Second
	// primeInterval is that short fresh interval.
	primeInterval = 250 * time.Millisecond
)

// Sampler keeps the previous reading, so each reading can say how busy the
// machine was since the last. One serves every caller in the process.
type Sampler struct {
	// turn is held, by sending into it, while a reading compares against and
	// replaces prev.
	turn      chan struct{}
	prev      counters
	last      rates
	infoOnce  sync.Once
	info      Info
	read      func() counters
	sleep     func(time.Duration)
	readInfo  func() Info
	readOther func(diskPath string, s *Status)
}

// Default is the process's sampler.
var Default = NewSampler()

// NewSampler returns a sampler reading this machine.
func NewSampler() *Sampler {
	return &Sampler{
		turn:      make(chan struct{}, 1),
		read:      readCounters,
		sleep:     time.Sleep,
		readInfo:  readInfo,
		readOther: readOther,
	}
}

// Read takes a reading, with the disk figures for the volume holding diskPath
// ("" for none).
//
// The first reading, or one after a long gap, has no recent counters to compare
// with, so it waits primeInterval for a second set rather than returning without
// CPU and network figures.
func (s *Sampler) Read(diskPath string) Status {
	s.infoOnce.Do(func() { s.info = s.readInfo() })
	st := Status{Info: s.info}
	st.CPUs = runtime.NumCPU()
	s.readOther(diskPath, &st)
	if r, ok := machineload.Read(); ok {
		st.Load = &[3]float64{r.One, r.Five, r.Fifteen}
	}

	s.turn <- struct{}{}
	defer func() { <-s.turn }()
	cur := s.read()
	switch age := cur.at.Sub(s.prev.at); {
	case s.prev.at.IsZero() || age > staleAfter:
		s.prev = cur
		s.sleep(primeInterval)
		cur = s.read()
		s.last = between(s.prev, cur)
		s.prev = cur
	case age >= minInterval:
		s.last = between(s.prev, cur)
		s.prev = cur
	}
	st.CPUPercent, st.NetRxRate, st.NetTxRate = s.last.cpuPercent, s.last.netRx, s.last.netTx
	return st
}

// baseInfo is the part of Info every platform answers the same way.
func baseInfo() Info {
	host, _ := os.Hostname()
	return Info{Hostname: host, OS: runtime.GOOS, Arch: runtime.GOARCH, CPUs: runtime.NumCPU()}
}
