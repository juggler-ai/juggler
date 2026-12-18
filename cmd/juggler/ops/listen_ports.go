//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"bufio"
	"context"
	"encoding/hex"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
)

// ListeningPorts returns the TCP ports that each running background task under
// projectRoot is listening on, where a connection to this machine's loopback
// reaches them: bound to a loopback address or to every address. Keyed by task
// id, each list ascending; a task listening on nothing is absent.
//
// A task is its process group — every background command is started as the
// leader of a group of its own — so a dev server a script started is found
// with the script. A process that left the group (a daemon that called
// setsid) is not.
//
// It is read from the system on each call, on macOS through lsof and on Linux
// from /proc. Windows answers nothing: a task there is a job object, which
// nothing here can enumerate yet. ctx is the asker's: lsof is given as long as
// it takes, on a busy machine several seconds, and stopped only when the asker
// is gone, since an answer cut short would say a listening task listens on
// nothing.
func ListeningPorts(ctx context.Context, projectRoot string) map[string][]int {
	groups := runningGroups(projectRoot)
	if len(groups) == 0 {
		return map[string][]int{}
	}
	pgids := make([]int, 0, len(groups))
	for _, pgid := range groups {
		pgids = append(pgids, pgid)
	}
	var byGroup map[int][]int
	switch runtime.GOOS {
	case "darwin":
		byGroup = lsofListeningPorts(ctx, pgids)
	case "linux":
		byGroup = procListeningPorts("/proc", pgids)
	}
	result := make(map[string][]int, len(groups))
	for id, pgid := range groups {
		if ports := byGroup[pgid]; len(ports) > 0 {
			result[id] = ports
		}
	}
	return result
}

// runningGroups names the process group of every running background task under
// projectRoot whose process is started and not yet reaped, by task id. A reaped
// task's pid may already belong to something else, so it is never named.
func runningGroups(projectRoot string) map[string]int {
	resp := make(chan registryResp, 1)
	registryCh() <- registryOp{kind: regRunningGroups, projectRoot: projectRoot, resp: resp}
	return (<-resp).groups
}

// lsofListeningPorts asks lsof which TCP ports the processes of these groups
// listen on.
func lsofListeningPorts(ctx context.Context, pgids []int) map[int][]int {
	set := make([]string, len(pgids))
	for i, pgid := range pgids {
		set[i] = strconv.Itoa(pgid)
	}
	// lsof exits 1 when nothing matched, with nothing written; any output there
	// is is read either way. -b keeps it off kernel calls that can block (a
	// stalled network mount), so it finishes however the machine's files are.
	out, _ := exec.CommandContext(ctx, "/usr/sbin/lsof", "-b", "-w", "-nP", "-a", "-iTCP", "-sTCP:LISTEN",
		"-g", strings.Join(set, ","), "-Fgn").Output()
	return parseLsofListen(string(out))
}

// parseLsofListen reads lsof's field output (-Fgn: a "g<pgid>" line per process,
// an "n<address>:<port>" line per socket) into the ports each group listens on
// that loopback reaches.
func parseLsofListen(out string) map[int][]int {
	result := map[int][]int{}
	pgid := -1
	for line := range strings.Lines(out) {
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			continue
		}
		switch line[0] {
		case 'p':
			pgid = -1
		case 'g':
			if n, err := strconv.Atoi(line[1:]); err == nil {
				pgid = n
			}
		case 'n':
			if pgid < 0 {
				continue
			}
			addr := line[1:]
			colon := strings.LastIndexByte(addr, ':')
			if colon < 0 {
				continue
			}
			port, err := strconv.Atoi(addr[colon+1:])
			host := strings.Trim(addr[:colon], "[]")
			if err != nil || !reachedFromLoopback(host) {
				continue
			}
			result[pgid] = addPort(result[pgid], port)
		}
	}
	return result
}

// reachedFromLoopback says whether a listener bound to host answers a
// connection to loopback: host is a loopback address, or every address.
func reachedFromLoopback(host string) bool {
	if host == "*" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsUnspecified())
}

// addPort adds a port to an ascending list, once.
func addPort(ports []int, port int) []int {
	if port <= 0 || port > 65535 {
		return ports
	}
	at, found := slices.BinarySearch(ports, port)
	if found {
		return ports
	}
	return slices.Insert(ports, at, port)
}

// procListeningPorts reads, from a /proc tree, which TCP ports the processes of
// these groups listen on: the listening sockets from net/tcp and net/tcp6, then
// each group member's open descriptors, matched by socket inode.
func procListeningPorts(proc string, pgids []int) map[int][]int {
	listening := map[string]int{}
	for _, name := range []string{"tcp", "tcp6"} {
		if data, err := os.ReadFile(filepath.Join(proc, "net", name)); err == nil {
			for inode, port := range parseProcNetTCP(string(data)) {
				listening[inode] = port
			}
		}
	}
	result := map[int][]int{}
	if len(listening) == 0 {
		return result
	}
	entries, err := os.ReadDir(proc)
	if err != nil {
		return result
	}
	for _, entry := range entries {
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		stat, err := os.ReadFile(filepath.Join(proc, entry.Name(), "stat"))
		if err != nil {
			continue
		}
		pgid, ok := parseStatGroup(string(stat))
		if !ok || !slices.Contains(pgids, pgid) {
			continue
		}
		fdDir := filepath.Join(proc, entry.Name(), "fd")
		fds, err := os.ReadDir(fdDir)
		if err != nil {
			continue
		}
		for _, fd := range fds {
			target, err := os.Readlink(filepath.Join(fdDir, fd.Name()))
			if err != nil {
				continue
			}
			inode, ok := strings.CutPrefix(target, "socket:[")
			if !ok {
				continue
			}
			if port, ok := listening[strings.TrimSuffix(inode, "]")]; ok {
				result[pgid] = addPort(result[pgid], port)
			}
		}
	}
	return result
}

// parseStatGroup reads the process group from a /proc/<pid>/stat line. The
// command name in parentheses may hold spaces and parentheses itself, so the
// fields are counted from the last ")": state, ppid, then pgrp.
func parseStatGroup(stat string) (int, bool) {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return 0, false
	}
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 3 {
		return 0, false
	}
	pgid, err := strconv.Atoi(fields[2])
	return pgid, err == nil
}

// tcpListenState is the state column's value for a listening socket in
// /proc/net/tcp.
const tcpListenState = "0A"

// parseProcNetTCP reads /proc/net/tcp or tcp6 into the port of each listening
// socket that loopback reaches, by socket inode.
func parseProcNetTCP(data string) map[string]int {
	result := map[string]int{}
	scanner := bufio.NewScanner(strings.NewReader(data))
	for scanner.Scan() {
		// sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
		fields := strings.Fields(scanner.Text())
		if len(fields) < 10 || fields[3] != tcpListenState {
			continue
		}
		hostHex, portHex, ok := strings.Cut(fields[1], ":")
		if !ok {
			continue
		}
		port, err := strconv.ParseUint(portHex, 16, 16)
		if err != nil {
			continue
		}
		if !reachedFromLoopback(procAddress(hostHex).String()) {
			continue
		}
		result[fields[9]] = int(port)
	}
	return result
}

// procAddress decodes an address as /proc/net/tcp writes it: hex, in 32-bit
// words each in the machine's byte order — little-endian on every platform
// Juggler builds for.
func procAddress(hexAddr string) net.IP {
	raw, err := hex.DecodeString(hexAddr)
	if err != nil || (len(raw) != net.IPv4len && len(raw) != net.IPv6len) {
		return nil
	}
	ip := make(net.IP, len(raw))
	for word := 0; word < len(raw); word += 4 {
		for i := range 4 {
			ip[word+i] = raw[word+3-i]
		}
	}
	return ip
}
