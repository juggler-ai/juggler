//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

// lsof's -Fgn output: a process per group, then one listening on loopback and
// every address, one on a LAN address only, and a group with a v6 loopback.
const lsofFixture = `p24452
g24451
f3
n[::1]:47124
f4
n127.0.0.1:5173
p24453
g24451
f4
n*:47125
f5
n192.168.1.5:9000
p30001
g30000
f7
n[::]:8000
f8
n127.0.0.1:5173
`

func TestListeningPorts_ParsesLsof(t *testing.T) {
	got := parseLsofListen(lsofFixture)
	want := map[int][]int{24451: {5173, 47124, 47125}, 30000: {5173, 8000}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseLsofListen = %v, want %v", got, want)
	}
	if got := parseLsofListen(""); len(got) != 0 {
		t.Fatalf("no output gave %v", got)
	}
}

// /proc/net/tcp and tcp6 as Linux writes them: listening on 127.0.0.1:5173,
// 0.0.0.0:3000, a LAN address, and a connection that is not listening; then
// ::1:8000, :::8888 and ::ffff:127.0.0.1:80.
const procTCPFixture = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1001 1 0000000000000000 100 0 0 10 0
   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1002 1 0000000000000000 100 0 0 10 0
   2: 0501A8C0:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1003 1 0000000000000000 100 0 0 10 0
   3: 0100007F:1435 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 1004 1 0000000000000000 20 4 30 10 -1
`

const procTCP6Fixture = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:1F40 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2001 1 0000000000000000 100 0 0 10 0
   1: 00000000000000000000000000000000:22B8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2002 1 0000000000000000 100 0 0 10 0
   2: 0000000000000000FFFF00000100007F:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2003 1 0000000000000000 100 0 0 10 0
`

func TestListeningPorts_ParsesProcNetTCP(t *testing.T) {
	if got, want := parseProcNetTCP(procTCPFixture), map[string]int{"1001": 5173, "1002": 3000}; !reflect.DeepEqual(got, want) {
		t.Fatalf("tcp = %v, want %v", got, want)
	}
	if got, want := parseProcNetTCP(procTCP6Fixture), map[string]int{"2001": 8000, "2002": 8888, "2003": 80}; !reflect.DeepEqual(got, want) {
		t.Fatalf("tcp6 = %v, want %v", got, want)
	}
}

func TestListeningPorts_ParsesStatGroup(t *testing.T) {
	// A command name can hold spaces and parentheses of its own.
	if pgid, ok := parseStatGroup("4242 (we (ird) n) S 1 4200 4200 0 -1 4194560"); !ok || pgid != 4200 {
		t.Fatalf("parseStatGroup = %d, %v", pgid, ok)
	}
	if _, ok := parseStatGroup("4242 (cut"); ok {
		t.Fatal("parsed a stat line with no fields")
	}
}

// A /proc tree: group 100 has two members holding a v4 and a v6 listener, and
// a pipe; group 200 holds another listener; group 300 is not asked about.
func TestListeningPorts_ReadsProcTree(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fixture tree is built from symlinks")
	}
	proc := t.TempDir()
	write := func(rel, data string) {
		path := filepath.Join(proc, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	link := func(rel, target string) {
		path := filepath.Join(proc, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, path); err != nil {
			t.Fatal(err)
		}
	}
	write("net/tcp", procTCPFixture)
	write("net/tcp6", procTCP6Fixture)
	write("100/stat", "100 (sh) S 1 100 100 0")
	link("100/fd/3", "socket:[1001]")
	link("100/fd/4", "pipe:[5]")
	write("101/stat", "101 (node) S 100 100 100 0")
	link("101/fd/9", "socket:[2001]")
	write("200/stat", "200 (vite) S 1 200 200 0")
	link("200/fd/3", "socket:[1002]")
	write("300/stat", "300 (other) S 1 300 300 0")
	link("300/fd/3", "socket:[2002]")
	write("self/stat", "not a pid")

	got := procListeningPorts(proc, []int{100, 200})
	want := map[int][]int{100: {5173, 8000}, 200: {3000}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("procListeningPorts = %v, want %v", got, want)
	}
}

// TestListeningPorts_Helper is not a test of its own: it is the listener the
// end-to-end test runs as a child of a background task's shell.
func TestListeningPorts_Helper(t *testing.T) {
	if os.Getenv("JUGGLER_LISTEN_HELPER") != "1" {
		t.Skip("run only as a background task's child")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	fmt.Printf("port=%d\n", listener.Addr().(*net.TCPAddr).Port)
	time.Sleep(time.Minute)
}

// A port a process in a background task's group listens on is reported against
// that task, and only within its project.
func TestListeningPorts_FindsATaskListener(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("ports are read on macOS and Linux only")
	}
	root := t.TempDir()
	shellOps := NewShellOperations(NewPathScope(root, nil))
	// The shell stays the group's leader, so the listener is a member, not it.
	command := fmt.Sprintf("JUGGLER_LISTEN_HELPER=1 %s -test.run='^TestListeningPorts_Helper$' -test.v; true",
		strconv.Quote(os.Args[0]))
	res, err := shellOps.Execute(context.Background(), "startBackground", map[string]any{"command": command})
	if err != nil {
		t.Fatalf("startBackground: %v", err)
	}
	id, _ := res.(map[string]any)["task_id"].(string)
	defer KillTask(id)

	// The helper prints its port once it is listening.
	var port int
	stop := time.After(20 * time.Second)
	for port == 0 {
		for line := range strings.Lines(getShellState(id).Output) {
			if n, ok := strings.CutPrefix(strings.TrimSpace(line), "port="); ok {
				port, _ = strconv.Atoi(n)
			}
		}
		if port != 0 {
			break
		}
		select {
		case <-stop:
			t.Fatalf("the helper never said it was listening: %q", getShellState(id).Output)
		case <-time.After(20 * time.Millisecond):
		}
	}

	listed, err := shellOps.Execute(context.Background(), "listeningPorts", nil)
	if err != nil {
		t.Fatalf("listeningPorts: %v", err)
	}
	if got := listed.(map[string]any)["ports"].(map[string][]int)[id]; !reflect.DeepEqual(got, []int{port}) {
		t.Fatalf("task %s ports = %v, want [%d] (all: %v)", id, got, port, listed)
	}
	if other := ListeningPorts(context.Background(), t.TempDir()); len(other) != 0 {
		t.Fatalf("another project saw this task's ports: %v", other)
	}
}
