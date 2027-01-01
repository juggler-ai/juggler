//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/gofrs/flock"

	"juggler/cmd/juggler/providers/mcptool"
	"juggler/cmd/juggler/providers/provider"
	"juggler/internal/atomicio"
	"juggler/internal/jlog"
)

// toolFile is the JSON file read by [RunHook].
type toolFile struct {
	Tools     []string       `json:"tools"`
	Overrides *ToolOverrides `json:"overrides,omitempty"`
}

// parkedCall is a tool call waiting for its result.
type parkedCall struct {
	id    string
	name  string
	input map[string]any
	reply chan mcptool.CallResult // buffered(1), written once
	// from and request are the connection and MCP request id it came in on.
	from    *transport
	request string
	// gone reports that the caller no longer waits. Needs the host's guard.
	gone bool
}

// toolHost serves one thread's tools over MCP on a unix socket, and holds each
// call until it is answered. A toolHost is safe for concurrent use. The zero
// value is not usable. Call newToolHost.
type toolHost struct {
	dir      string       // private to the user; holds the file and the socket
	held     *flock.Flock // locked until close
	file     string
	socket   string
	token    string // a connection sends it first
	listener net.Listener
	// overrides must be set only between turns.
	overrides *ToolOverrides

	// arrived is signalled when a call is waiting to be taken.
	arrived chan struct{}

	guard lock
	tools []mcptool.Tool
	// queued are the calls not yet taken, in arrival order.
	queued []*parkedCall
	// taken are the calls handed out and not yet answered.
	taken  map[string]*parkedCall
	conns  map[net.Conn]struct{}
	closed bool
}

const (
	// hostLock is the file in a toolHost's folder that it holds locked.
	hostLock = "lock"
	// hostPrefix starts the name of a toolHost's folder.
	hostPrefix = "jacp-"
	// staleAfter is the age below which a folder is never removed.
	staleAfter = time.Minute
)

// sweep removes stale folders once per process.
var sweep sync.Once

// removeStaleHosts removes the toolHost folders in parent whose process has
// ended.
func removeStaleHosts(parent string) {
	dirs, err := filepath.Glob(filepath.Join(parent, hostPrefix+"*"))
	if err != nil {
		jlog.Debug("[acp] find stale tool directories: %v", err)
	}
	for _, dir := range dirs {
		info, err := os.Lstat(dir)
		// A young folder may not be locked yet.
		if err != nil || !info.IsDir() || time.Since(info.ModTime()) < staleAfter {
			continue
		}
		path := filepath.Join(dir, hostLock)
		if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
			_ = os.Remove(dir) // only if empty
			continue
		}
		held := flock.New(path)
		if taken, err := held.TryLock(); err != nil || !taken {
			continue
		}
		// Unlocked first: Windows does not remove a locked file.
		_ = held.Unlock()
		if err := os.RemoveAll(dir); err != nil {
			jlog.Debug("[acp] remove stale tool directory: %v", err)
		}
	}
}

// newToolHost listens for one thread's tool calls. The caller closes it.
func newToolHost() (*toolHost, error) {
	sweep.Do(func() { removeStaleHosts(os.TempDir()) })
	// Short names: a unix socket's path has a small limit.
	dir, err := os.MkdirTemp("", hostPrefix+"*")
	if err != nil {
		return nil, fmt.Errorf("acp: create tool directory: %w", err)
	}
	h := &toolHost{
		dir:     dir,
		file:    filepath.Join(dir, "tools.json"),
		socket:  filepath.Join(dir, "s"),
		token:   rand.Text(),
		arrived: make(chan struct{}, 1),
		guard:   newLock(),
		tools:   []mcptool.Tool{},
		taken:   make(map[string]*parkedCall),
		conns:   make(map[net.Conn]struct{}),
		held:    flock.New(filepath.Join(dir, hostLock)),
	}
	if err := h.held.Lock(); err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("acp: lock tool directory: %w", err)
	}
	if h.listener, err = net.Listen("unix", h.socket); err != nil {
		_ = h.held.Unlock()
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("acp: listen for tool calls: %w", err)
	}
	go h.accept()
	return h, nil
}

// publish replaces the served tools.
func (h *toolHost) publish(tools []provider.ToolDefinition) error {
	// These edit the transcript, which an agent keeping its own history never
	// reads back.
	tools = slices.DeleteFunc(slices.Clone(tools), func(t provider.ToolDefinition) bool {
		return t.Name == "fresh_context" || t.Name == "drop_context_items"
	})
	list, withheld := mcptool.List(tools, nil)
	for _, w := range withheld {
		jlog.Info("[acp] tool %q withheld from tools/list: %s", w.Name, w.Reason)
	}
	names := make([]string, 0, len(list))
	for _, tool := range list {
		names = append(names, tool.Name)
	}
	data, err := json.Marshal(toolFile{Tools: names, Overrides: h.overrides})
	if err != nil {
		return fmt.Errorf("acp: encode tools: %w", err)
	}
	if err := atomicio.WriteFile(h.file, data, 0o600); err != nil {
		return fmt.Errorf("acp: write tool file: %w", err)
	}
	h.guard.acquire()
	h.tools = list
	h.guard.release()
	return nil
}

// serves reports whether an agent's tool call of this name and input is one of
// a served tool.
func (h *toolHost) serves(name string, input map[string]any) bool {
	h.guard.acquire()
	defer h.guard.release()
	return slices.ContainsFunc(h.tools, func(t mcptool.Tool) bool {
		return isToolCall(name, t.Name, input)
	})
}

func (h *toolHost) accept() {
	for {
		conn, err := h.listener.Accept()
		if err != nil {
			return
		}
		h.serve(conn)
	}
}

// serve answers conn's requests until it ends, or closes it if h is closed.
func (h *toolHost) serve(conn net.Conn) {
	h.guard.acquire()
	defer h.guard.release()
	if h.closed {
		_ = conn.Close()
		return
	}
	h.conns[conn] = struct{}{}
	go h.authorize(conn)
}

// authorize answers conn's requests if its first line is h's token, and drops
// it otherwise.
func (h *toolHost) authorize(conn net.Conn) {
	r := bufio.NewReader(conn)
	line, err := r.ReadSlice('\n')
	if err != nil || subtle.ConstantTimeCompare(bytes.TrimSuffix(line, []byte("\n")), []byte(h.token)) != 1 {
		jlog.Info("[acp] refused a tool connection without the token")
		h.drop(conn)
		return
	}
	// r, not conn: it may hold what followed the token.
	var rpc *transport
	rpc = newTransport(conn, r, func() {
		h.giveUp(func(c *parkedCall) bool { return c.from == rpc })
		h.drop(conn)
	}, nil)
	rpc.start(&mcpPeer{host: h, rpc: rpc})
}

// drop closes conn and forgets it.
func (h *toolHost) drop(conn net.Conn) {
	h.guard.acquire()
	delete(h.conns, conn)
	h.guard.release()
	_ = conn.Close()
}

// mcpPeer answers the MCP requests of one connection.
type mcpPeer struct {
	host *toolHost
	rpc  *transport
}

func (p *mcpPeer) handleNotification(method string, params json.RawMessage) {
	var n struct {
		RequestID json.RawMessage `json:"requestId"`
	}
	if method != "notifications/cancelled" || json.Unmarshal(params, &n) != nil {
		return
	}
	id := idKey(n.RequestID)
	p.host.giveUp(func(c *parkedCall) bool { return c.from == p.rpc && c.request == id })
}

func (p *mcpPeer) handleRequest(id json.RawMessage, method string, params json.RawMessage) {
	var req struct {
		ProtocolVersion string         `json:"protocolVersion"`
		Name            string         `json:"name"`
		Arguments       map[string]any `json:"arguments"`
	}
	var result any
	err := json.Unmarshal(params, &req)
	switch {
	case method == "initialize":
		version := req.ProtocolVersion
		if version == "" {
			version = "2024-11-05"
		}
		result = map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": toolServerName, "version": "1.0.0"},
			// MCP's own way to tell any agent how to use a server.
			"instructions": toolsPrompt,
		}
	case method == "ping":
		result = map[string]any{}
	case method == "tools/list":
		p.host.guard.acquire()
		result = map[string]any{"tools": p.host.tools}
		p.host.guard.release()
	case method == "tools/call" && err == nil:
		result = p.host.call(&parkedCall{name: req.Name, input: req.Arguments, from: p.rpc, request: idKey(id)})
	default:
		if err := p.rpc.respondError(id, rpcCodeMethodNotFound, "method not found: "+method); err != nil {
			jlog.Debug("[acp] tool server: %v", err)
		}
		return
	}
	if err := p.rpc.respond(id, result); err != nil {
		jlog.Debug("[acp] tool server: %s: %v", method, err)
	}
}

// call queues p, giving it an id, and blocks until it is answered.
func (h *toolHost) call(p *parkedCall) mcptool.CallResult {
	var raw [12]byte
	_, _ = rand.Read(raw[:]) // never fails
	if p.input == nil {
		p.input = map[string]any{}
	}
	p.id, p.reply = "toolu_acp_"+hex.EncodeToString(raw[:]), make(chan mcptool.CallResult, 1)

	h.guard.acquire()
	if h.closed {
		h.guard.release()
		return mcptool.Result("Juggler closed the conversation.", nil, true)
	}
	h.queued = append(h.queued, p)
	h.guard.release()
	select {
	case h.arrived <- struct{}{}:
	default: // already signalled
	}
	return <-p.reply
}

// take hands out every call waiting to be taken.
func (h *toolHost) take() []*parkedCall {
	h.guard.acquire()
	defer h.guard.release()
	calls := h.queued
	h.queued = nil
	for _, c := range calls {
		h.taken[c.id] = c
	}
	return calls
}

// giveUp records that the callers of the calls match picks no longer wait. One
// not yet taken is never handed out.
func (h *toolHost) giveUp(match func(*parkedCall) bool) {
	h.guard.acquire()
	defer h.guard.release()
	h.queued = slices.DeleteFunc(h.queued, func(c *parkedCall) bool {
		if !match(c) {
			return false
		}
		c.reply <- mcptool.Result("The caller gave up.", nil, true)
		return true
	})
	for _, c := range h.taken {
		c.gone = c.gone || match(c)
	}
}

// abandoned reports whether the caller of any of calls gave up on it.
func (h *toolHost) abandoned(calls []*parkedCall) bool {
	h.guard.acquire()
	defer h.guard.release()
	return slices.ContainsFunc(calls, func(c *parkedCall) bool { return c.gone })
}

// answer answers the taken call id, if it is still waiting.
func (h *toolHost) answer(id string, reply mcptool.CallResult) {
	h.guard.acquire()
	defer h.guard.release()
	if c := h.taken[id]; c != nil {
		delete(h.taken, id)
		c.reply <- reply
	}
}

// release answers every call still waiting, taken or not, with the error text.
func (h *toolHost) release(text string) {
	h.guard.acquire()
	defer h.guard.release()
	reply := mcptool.Result(text, nil, true)
	for _, c := range h.queued {
		c.reply <- reply
	}
	h.queued = nil
	for id, c := range h.taken {
		delete(h.taken, id)
		c.reply <- reply
	}
}

// close stops listening, releases every call, ends the connections and removes
// the files.
func (h *toolHost) close() {
	h.guard.acquire()
	h.closed = true
	conns := slices.Collect(maps.Keys(h.conns))
	h.guard.release()
	if err := h.listener.Close(); err != nil {
		jlog.Debug("[acp] close tool socket: %v", err)
	}
	h.release("Juggler closed the conversation.")
	for _, conn := range conns {
		h.drop(conn)
	}
	if err := h.held.Unlock(); err != nil {
		jlog.Debug("[acp] unlock tool directory: %v", err)
	}
	if err := os.RemoveAll(h.dir); err != nil {
		jlog.Debug("[acp] remove tool directory: %v", err)
	}
}
