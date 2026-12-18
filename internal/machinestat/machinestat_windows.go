//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package machinestat

import (
	"fmt"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	kernel32                 = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemTimes       = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
	procGetTickCount64       = kernel32.NewProc("GetTickCount64")
)

func readInfo() Info {
	info := baseInfo()
	info.OSName = "Windows"
	if v := windows.RtlGetVersion(); v != nil {
		// Windows 11 still reports itself as 10.0; its builds start at 22000.
		marketing := fmt.Sprint(v.MajorVersion)
		if v.MajorVersion == 10 && v.BuildNumber >= 22000 {
			marketing = "11"
		}
		info.OSVersion = fmt.Sprintf("%s (%d)", marketing, v.BuildNumber)
	}
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, registry.QUERY_VALUE); err == nil {
		if name, _, err := k.GetStringValue("ProcessorNameString"); err == nil {
			info.CPUModel = strings.TrimSpace(name)
		}
		_ = k.Close()
	}
	return info
}

func filetime(ft windows.Filetime) uint64 {
	return uint64(ft.HighDateTime)<<32 | uint64(ft.LowDateTime)
}

func readCounters() counters {
	c := counters{at: time.Now()}
	// GetSystemTimes' kernel time includes the idle time.
	var idle, kernel, user windows.Filetime
	if r, _, _ := procGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user)),
	); r != 0 {
		total := filetime(kernel) + filetime(user)
		if idleTicks := filetime(idle); total >= idleTicks {
			c.cpuBusy, c.cpuTotal, c.cpuOK = total-idleTicks, total, true
		}
	}
	c.netRx, c.netTx, c.netOK = netBytes()
	return c
}

// netBytes sums the octet counters of the hardware interfaces that are up, so
// virtual adapters (Hyper-V switches, VPN tunnels) do not count the same
// traffic twice.
func netBytes() (rx, tx uint64, ok bool) {
	var table *windows.MibIfTable2
	if err := windows.GetIfTable2Ex(windows.MibIfEntryNormal, &table); err != nil || table == nil {
		return 0, 0, false
	}
	defer windows.FreeMibTable(unsafe.Pointer(table))
	const hardwareInterface = 0x01 // InterfaceAndOperStatusFlags.HardwareInterface
	rows := unsafe.Slice(&table.Table[0], table.NumEntries)
	for i := range rows {
		row := &rows[i]
		if row.InterfaceAndOperStatusFlags&hardwareInterface == 0 ||
			row.Type == windows.IF_TYPE_SOFTWARE_LOOPBACK || row.OperStatus != windows.IfOperStatusUp {
			continue
		}
		rx += row.InOctets
		tx += row.OutOctets
	}
	return rx, tx, true
}

// memoryStatusEx is MEMORYSTATUSEX.
type memoryStatusEx struct {
	length               uint32
	memoryLoad           uint32
	totalPhys            uint64
	availPhys            uint64
	totalPageFile        uint64
	availPageFile        uint64
	totalVirtual         uint64
	availVirtual         uint64
	availExtendedVirtual uint64
}

func readOther(diskPath string, s *Status) {
	ms := memoryStatusEx{length: uint32(unsafe.Sizeof(memoryStatusEx{}))}
	if r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&ms))); r != 0 && ms.totalPhys >= ms.availPhys {
		s.MemoryTotal = ms.totalPhys
		s.MemoryUsed = ms.totalPhys - ms.availPhys
	}
	if r, _, _ := procGetTickCount64.Call(); r != 0 {
		s.UptimeSeconds = int64(r / 1000)
	}
	if diskPath != "" {
		if p, err := windows.UTF16PtrFromString(diskPath); err == nil {
			var avail, total, totalFree uint64
			if windows.GetDiskFreeSpaceEx(p, &avail, &total, &totalFree) == nil {
				s.DiskFree, s.DiskTotal = avail, total
			}
		}
	}
}
