//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build darwin

package machinestat

/*
#include <mach/mach.h>
#include <mach/mach_host.h>
#include <net/if.h>
#include <net/if_types.h>
#include <net/route.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/sysctl.h>

// juggler_cpu_ticks sums the ticks every core has spent busy and in all,
// since boot.
static int juggler_cpu_ticks(uint64_t *busy, uint64_t *total) {
	host_cpu_load_info_data_t info;
	mach_msg_type_number_t count = HOST_CPU_LOAD_INFO_COUNT;
	if (host_statistics(mach_host_self(), HOST_CPU_LOAD_INFO, (host_info_t)&info, &count) != KERN_SUCCESS) return 0;
	uint64_t user = info.cpu_ticks[CPU_STATE_USER];
	uint64_t sys = info.cpu_ticks[CPU_STATE_SYSTEM];
	uint64_t nice = info.cpu_ticks[CPU_STATE_NICE];
	uint64_t idle = info.cpu_ticks[CPU_STATE_IDLE];
	*busy = user + sys + nice;
	*total = user + sys + nice + idle;
	return 1;
}

// juggler_memory_used is Activity Monitor's "Memory Used": app memory (anonymous
// pages that cannot be purged), wired memory and the compressor's pages. Cached
// files are not in it, because the system gives them up the moment anything
// needs the room.
static int juggler_memory_used(uint64_t *used) {
	vm_statistics64_data_t vm;
	mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
	if (host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t)&vm, &count) != KERN_SUCCESS) return 0;
	vm_size_t page = 0;
	if (host_page_size(mach_host_self(), &page) != KERN_SUCCESS || page == 0) return 0;
	uint64_t app = vm.internal_page_count > vm.purgeable_count ? vm.internal_page_count - vm.purgeable_count : 0;
	*used = (app + vm.wire_count + vm.compressor_page_count) * (uint64_t)page;
	return 1;
}

// juggler_net_bytes sums the bytes in and out of the Ethernet-type interfaces
// that are up (Wi-Fi is one too), from the 64-bit counters NET_RT_IFLIST2
// carries. Tunnels and bridges are left out, so traffic through a VPN or a VM
// is not counted twice.
static int juggler_net_bytes(uint64_t *rx, uint64_t *tx) {
	int mib[6] = {CTL_NET, PF_ROUTE, 0, 0, NET_RT_IFLIST2, 0};
	size_t len = 0;
	if (sysctl(mib, 6, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
	char *buf = malloc(len);
	if (!buf) return 0;
	if (sysctl(mib, 6, buf, &len, NULL, 0) < 0) { free(buf); return 0; }
	uint64_t r = 0, t = 0;
	for (char *p = buf; p + sizeof(struct if_msghdr) <= buf + len;) {
		struct if_msghdr *ifm = (struct if_msghdr *)p;
		if (ifm->ifm_msglen == 0) break;
		if (ifm->ifm_type == RTM_IFINFO2) {
			struct if_msghdr2 *if2 = (struct if_msghdr2 *)ifm;
			if ((if2->ifm_flags & IFF_UP) && !(if2->ifm_flags & IFF_LOOPBACK) && if2->ifm_data.ifi_type == IFT_ETHER) {
				r += if2->ifm_data.ifi_ibytes;
				t += if2->ifm_data.ifi_obytes;
			}
		}
		p += ifm->ifm_msglen;
	}
	free(buf);
	*rx = r;
	*tx = t;
	return 1;
}
*/
import "C"

import (
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

func readInfo() Info {
	info := baseInfo()
	info.OSName = "macOS"
	if v, err := unix.Sysctl("kern.osproductversion"); err == nil {
		info.OSVersion = strings.TrimSpace(v)
	}
	if v, err := unix.Sysctl("machdep.cpu.brand_string"); err == nil {
		info.CPUModel = strings.TrimSpace(v)
	}
	return info
}

func readCounters() counters {
	c := counters{at: time.Now()}
	var busy, total, rx, tx C.uint64_t
	if C.juggler_cpu_ticks(&busy, &total) != 0 {
		c.cpuBusy, c.cpuTotal, c.cpuOK = uint64(busy), uint64(total), true
	}
	if C.juggler_net_bytes(&rx, &tx) != 0 {
		c.netRx, c.netTx, c.netOK = uint64(rx), uint64(tx), true
	}
	return c
}

func readOther(diskPath string, s *Status) {
	if total, err := unix.SysctlUint64("hw.memsize"); err == nil {
		s.MemoryTotal = total
		var used C.uint64_t
		if C.juggler_memory_used(&used) != 0 {
			s.MemoryUsed = min(uint64(used), total)
		}
	}
	if tv, err := unix.SysctlTimeval("kern.boottime"); err == nil && tv.Sec > 0 {
		s.UptimeSeconds = int64(time.Since(time.Unix(tv.Sec, int64(tv.Usec)*1000)).Seconds())
	}
	readDisk(diskPath, s)
}
