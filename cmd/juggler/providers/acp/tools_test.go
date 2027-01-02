//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gofrs/flock"

	"juggler/cmd/juggler/providers/mcptool"
	"juggler/cmd/juggler/providers/provider"
)

func TestServeTools(t *testing.T) {
	host, err := newToolHost()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(host.close)
	// A tool with no usable schema, or one that only edits the transcript, is
	// left out, and the rest are still listed.
	schema := json.RawMessage(`{"type":"object"}`)
	if err := host.publish([]provider.ToolDefinition{
		{Name: "fresh_context", InputSchema: schema},
		{Name: "bash", Description: "Run a command", InputSchema: schema},
		{Name: "drop_context_items", InputSchema: schema},
		{Name: "broken"},
	}); err != nil {
		t.Fatal(err)
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	exit := make(chan int, 1)
	t.Setenv(tokenEnv, host.token)
	go func() { exit <- ServeTools([]string{host.socket}, inR, outW) }()
	out := bufio.NewScanner(outR)
	send := func(line string) {
		t.Helper()
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(want string) {
		t.Helper()
		if !out.Scan() || !strings.Contains(out.Text(), want) {
			t.Fatalf("answer = %s, want it to hold %s", out.Text(), want)
		}
	}

	send(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}`)
	expect(`"protocolVersion":"2025-03-26"`)
	send(`{"jsonrpc":"2.0","method":"notifications/initialized"}`) // takes no answer
	send(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	expect(`"tools":[{"name":"bash","description":"Run a command","inputSchema":{"type":"object"}}]`)

	// A call waits for its result without holding up the requests behind it.
	send(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"bash","arguments":{"command":"ls"}}}`)
	<-host.arrived
	send(`{"jsonrpc":"2.0","id":4,"method":"resources/list"}`)
	expect(`"code":-32601`)
	calls := host.take()
	if len(calls) != 1 || calls[0].name != "bash" || calls[0].input["command"] != "ls" {
		t.Fatalf("calls = %+v, want one bash ls", calls)
	}
	host.answer(calls[0].id, mcptool.Result("a.go", nil, false))
	expect(`"text":"a.go"`)

	_ = inW.Close()
	if code := <-exit; code != 0 {
		t.Fatalf("exit code = %d", code)
	}
}

func TestCloseEndsToolConnections(t *testing.T) {
	host, err := newToolHost()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(host.close)
	conn, err := net.Dial("unix", host.socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	// A round trip, so that the connection is accepted before close.
	if _, err := io.WriteString(conn, host.token+"\n"+`{"jsonrpc":"2.0","id":1,"method":"ping"}`+"\n"); err != nil {
		t.Fatal(err)
	}
	answers := bufio.NewReader(conn)
	if _, err := answers.ReadString('\n'); err != nil {
		t.Fatal(err)
	}

	host.close()
	if err := conn.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := answers.ReadString('\n'); !errors.Is(err, io.EOF) {
		t.Fatalf("read after close: %v, want the connection ended", err)
	}
}

func TestToolConnectionNeedsToken(t *testing.T) {
	host, err := newToolHost()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(host.close)
	call := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bash"}}` + "\n"
	for name, sent := range map[string]string{"no token": call, "a wrong token": "nope\n" + call} {
		conn, err := net.Dial("unix", host.socket)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		_, _ = io.WriteString(conn, sent) // fails if already refused
		if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		// A reset is a refusal too: the host closed with input unread.
		if _, err := conn.Read(make([]byte, 1)); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
			t.Errorf("%s: read = %v, want the connection refused", name, err)
		}
	}
	if calls := host.take(); len(calls) != 0 {
		t.Errorf("calls = %+v, want none", calls)
	}
}

func TestIsToolCall(t *testing.T) {
	for _, c := range []struct {
		name, tool string
		want       bool
	}{
		{name: "mcp_juggler_bash", tool: "bash", want: true},
		{name: "mcp__juggler__bash", tool: "bash", want: true},
		{name: "juggler/batch_read", tool: "batch_read", want: true},
		{name: "juggler.bash", tool: "bash", want: true},
		{name: "bash", tool: "bash"},
		{name: "jugglerbash", tool: "bash"},
		{name: "mcp_other_bash", tool: "bash"},
		{name: "mcp_juggler_bash_extra", tool: "bash"},
		{name: "mcp_juggler_batch_read", tool: "read"},
		{name: "x_mcp_juggler_bash", tool: "bash"},
		{name: "", tool: "bash"},
	} {
		if got := isToolCall(c.name, c.tool, nil); got != c.want {
			t.Errorf("isToolCall(%q, %q) = %v", c.name, c.tool, got)
		}
	}

	// agy's wrapper names the server and tool in its input.
	for _, c := range []struct {
		name, input string
		want        bool
	}{
		{name: "call_mcp_tool", input: `{"ServerName":"juggler","ToolName":"write","Arguments":{}}`, want: true},
		{name: "call_mcp_tool", input: `{"ServerName":"other","ToolName":"write"}`},
		{name: "call_mcp_tool", input: `{"ServerName":"juggler","ToolName":"run_command"}`},
		// Only the wrapper's input says which tool it calls.
		{name: "run_command", input: `{"ServerName":"juggler","ToolName":"write"}`},
	} {
		var input map[string]any
		if err := json.Unmarshal([]byte(c.input), &input); err != nil {
			t.Fatal(err)
		}
		if got := isToolCall(c.name, "write", input); got != c.want {
			t.Errorf("isToolCall(%q, write, %s) = %v", c.name, c.input, got)
		}
	}
}

func TestRemoveStaleHosts(t *testing.T) {
	parent := t.TempDir()
	// folder creates a tool folder holding files, last changed an hour ago.
	folder := func(name string, files ...string) string {
		t.Helper()
		dir := filepath.Join(parent, name)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			if err := os.WriteFile(filepath.Join(dir, f), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		old := time.Now().Add(-time.Hour)
		if err := os.Chtimes(dir, old, old); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	dead := folder("jacp-dead", hostLock, "tools.json")
	empty := folder("jacp-empty")
	owned := folder("jacp-owned", hostLock)
	unlocked := folder("jacp-nolock", "tools.json")
	other := folder("other", hostLock)
	young := folder("jacp-young", hostLock)
	if err := os.Chtimes(young, time.Now(), time.Now()); err != nil {
		t.Fatal(err)
	}
	owner := flock.New(filepath.Join(owned, hostLock))
	if err := owner.Lock(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = owner.Unlock() })

	removeStaleHosts(parent)
	for dir, kept := range map[string]bool{dead: false, empty: false, owned: true, unlocked: true, other: true, young: true} {
		if _, err := os.Stat(dir); (err == nil) != kept {
			t.Errorf("%s: kept = %v, want %v", filepath.Base(dir), err == nil, kept)
		}
	}

	host, err := newToolHost()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(host.close)
	if got, err := flock.New(filepath.Join(host.dir, hostLock)).TryLock(); err != nil || got {
		t.Errorf("a live host's lock: taken = %v, %v, want it held", got, err)
	}
}

// toolTurn is a conversation with an agent listed one tool, stopped where the
// agent has its first prompt.
type toolTurn struct {
	conv   *conversation
	fa     *fakeAgentPipes
	params newSessionParams
	socket string
	token  string
	prompt rpcMessage
	done   chan submitResult
	chunks *chunkCollector
}

func startToolTurn(t *testing.T, ctx context.Context, listed bool, caps ...map[string]any) *toolTurn {
	t.Helper()
	tt := &toolTurn{fa: newFakeAgent(), chunks: newChunkCollector()}
	fakeSpawn(t, tt.fa)
	agent := Command{Path: "agent"}
	if listed {
		agent.ToolOverrides = &ToolOverrides{}
	}
	tt.conv = newConversation(&Client{workingDir: "/w", spec: AgentSpec{
		Command: func() (Command, error) { return agent, nil },
	}}, "c1")
	t.Cleanup(func() { _ = tt.conv.Close() })

	req := userReq("hi")
	req.SystemPrompt = "be brief"
	req.Messages = append([]provider.Message{{Type: "context-item", Content: "the project rules"}}, req.Messages...)
	tt.done = tt.submit(ctx, req, tt.chunks)
	answerInit(t, tt.fa, append(caps, map[string]any{})[0])
	m := tt.fa.readMsg(t)
	if err := json.Unmarshal(m.Params, &tt.params); err != nil || m.Method != "session/new" {
		t.Fatalf("call = %s %s, want session/new", m.Method, m.Params)
	}
	if listed {
		data, _ := json.Marshal(tt.params.MCPServers[0])
		var server mcpServer
		if err := json.Unmarshal(data, &server); err != nil || server.Name != toolServerName || server.Args[0] != ToolsCommand {
			t.Fatalf("server = %s, want the tool bridge", data)
		}
		if len(server.Env) != 1 || server.Env[0].Name != tokenEnv || server.Env[0].Value == "" {
			t.Fatalf("server = %s, want the token in its env", data)
		}
		tt.socket, tt.token = server.Args[1], server.Env[0].Value
	}
	tt.fa.writeResult(t, m.ID, map[string]any{"sessionId": "s1"})
	tt.prompt = tt.fa.readMsg(t)
	return tt
}

func (tt *toolTurn) submit(ctx context.Context, req provider.MessageRequest, col *chunkCollector) chan submitResult {
	req.Tools = []provider.ToolDefinition{{Name: "bash", InputSchema: json.RawMessage(`{"type":"object"}`)}}
	done := make(chan submitResult, 1)
	go func() {
		r, err := tt.conv.Submit(ctx, req, col.cb)
		done <- submitResult{r, err}
	}()
	return done
}

// call makes a tool call as the agent's MCP client does.
func (tt *toolTurn) call(command string) chan mcptool.CallResult {
	out := make(chan mcptool.CallResult, 1)
	go func() {
		var reply mcptool.CallResult
		conn, err := net.Dial("unix", tt.socket)
		if err == nil {
			defer func() { _ = conn.Close() }()
			_, err = io.WriteString(conn, tt.token+"\n")
		}
		if err == nil {
			err = json.NewEncoder(conn).Encode(rpcMessage{JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "tools/call",
				Params: json.RawMessage(`{"name":"bash","arguments":{"command":"` + command + `"}}`)})
		}
		var answer rpcMessage
		if err == nil {
			err = json.NewDecoder(conn).Decode(&answer)
		}
		if err == nil {
			err = json.Unmarshal(answer.Result, &reply)
		}
		if err != nil {
			reply = mcptool.Result(err.Error(), nil, true)
		}
		out <- reply
	}()
	return out
}

func await[T any](t *testing.T, ch chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(3 * time.Second):
		t.Fatal("timed out")
		panic("unreachable")
	}
}

func replyText(r mcptool.CallResult) string {
	data, _ := json.Marshal(r)
	return string(data)
}

func toolUses(col *chunkCollector) []provider.StreamChunk {
	col.guard.acquire()
	defer col.guard.release()
	var uses []provider.StreamChunk
	for _, c := range col.chunks {
		if c.Type == provider.ContentBlockTypeToolUse {
			uses = append(uses, c)
		}
	}
	return uses
}

// paused waits for the Submit that hands a call to Juggler, and returns the
// request that brings its result.
func (tt *toolTurn) paused(t *testing.T, result string, isError bool) provider.MessageRequest {
	t.Helper()
	sr := await(t, tt.done)
	if sr.err != nil || sr.res.StopReason != provider.StopReasonToolUse {
		t.Fatalf("submit = %+v, %v, want a tool_use stop", sr.res, sr.err)
	}
	uses := toolUses(tt.chunks)
	if len(uses) != 1 || uses[0].ToolName != "bash" {
		t.Fatalf("tool uses = %+v, want one bash", uses)
	}
	req := userReq("hi")
	req.Messages = append(req.Messages,
		provider.Message{Type: "tool-use", ToolUseID: uses[0].ToolUseID, ToolName: "bash"},
		provider.Message{Type: "tool-result", ToolUseID: uses[0].ToolUseID, Content: result, IsError: isError})
	return req
}

func TestToolCalls(t *testing.T) {
	ctx := context.Background()

	t.Run("a call pauses the turn and its result carries it on", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "a.go", false)
		// Said while nothing is submitting; the next Submit must still get it.
		tt.fa.writeNotification(t, "session/update", map[string]any{"sessionId": "s1", "update": map[string]any{
			"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "held"}}})

		col := newChunkCollector()
		done := tt.submit(ctx, req, col)
		if got := replyText(await(t, reply)); !strings.Contains(got, `"a.go"`) || strings.Contains(got, `"isError":true`) {
			t.Fatalf("agent was answered %s", got)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		sr := await(t, done)
		if sr.err != nil || sr.res.StopReason != provider.StopReasonEndTurn {
			t.Fatalf("submit = %+v, %v", sr.res, sr.err)
		}
		if text, _ := col.textAndThinking(); text != "held" {
			t.Fatalf("text = %q, want the held chunk", text)
		}
	})

	t.Run("an image result reaches the agent as an image", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "a screenshot", false)
		req.Messages[len(req.Messages)-1].Parts = []provider.MediaPart{{Type: provider.MediaTypeImage, Mime: "image/png", Data: []byte{1, 2, 3}}}

		done := tt.submit(ctx, req, newChunkCollector())
		got := replyText(await(t, reply))
		for _, want := range []string{`"type":"image"`, `"mimeType":"image/png"`, `"data":"AQID"`, "a screenshot"} {
			if !strings.Contains(got, want) {
				t.Errorf("agent was answered %s, want it to hold %s", got, want)
			}
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("a call made while another is held is handed over next", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		first := tt.call("ls")
		req := tt.paused(t, "a.go", false)
		second := tt.call("pwd")

		tt.chunks = newChunkCollector()
		tt.done = tt.submit(ctx, req, tt.chunks)
		if got := replyText(await(t, first)); !strings.Contains(got, `"a.go"`) {
			t.Fatalf("the first call was answered %s", got)
		}
		req = tt.paused(t, "/w", false)
		if got := toolUses(tt.chunks)[0].ToolInput["command"]; got != "pwd" {
			t.Fatalf("handed over %v, want the second call", got)
		}

		done := tt.submit(ctx, req, newChunkCollector())
		if got := replyText(await(t, second)); !strings.Contains(got, `"/w"`) {
			t.Fatalf("the second call was answered %s", got)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("a permission request made while a call is held waits for the next Submit", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "a.go", false)
		tt.fa.writeRequest(t, rawID(9), "session/request_permission", requestPermissionParams{
			SessionID: "s1",
			ToolCall:  json.RawMessage(`{"toolCallId":"t1","title":"Edit main.go"}`),
			Options:   []permissionOption{{OptionID: "ok", Kind: kindAllowOnce}},
		})
		// Nobody is there to ask, so it must be neither approved nor declined.
		select {
		case m := <-tt.fa.inbox:
			t.Fatalf("answered %s %s with no Submit running", m.Method, m.Result)
		case <-time.After(100 * time.Millisecond):
		}

		asked := make(chan provider.Ask, 1)
		asking := provider.WithUserAsker(ctx, func(_ context.Context, ask provider.Ask) (provider.AskAnswer, error) {
			asked <- ask
			return provider.AskAnswer{OptionID: "ok"}, nil
		})
		done := tt.submit(asking, req, newChunkCollector())
		await(t, reply)
		if got := await(t, asked).Title; got != "Edit main.go" {
			t.Fatalf("asked about %q", got)
		}
		if m := tt.fa.readMsg(t); !strings.Contains(string(m.Result), `"ok"`) {
			t.Fatalf("permission response = %s, want the allow", m.Result)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("a permission request left waiting by a held turn the user stops is cancelled", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		tt.paused(t, "a.go", false)
		// A reject_once tells a decline, which cancelling is not, apart. It is
		// cancelled whether it arrives before the stop or after.
		tt.fa.writeRequest(t, rawID(9), "session/request_permission", requestPermissionParams{
			SessionID: "s1",
			ToolCall:  json.RawMessage(`{"toolCallId":"t1","title":"Edit main.go"}`),
			Options:   []permissionOption{{OptionID: "ok", Kind: kindAllowOnce}, {OptionID: "no", Kind: kindRejectOnce}},
		})
		tt.conv.Cancel("")
		await(t, reply)
		m := tt.fa.readMsg(t)
		if m.Method == "session/cancel" {
			m = tt.fa.readMsg(t)
		}
		if string(m.ID) != "9" || !strings.Contains(string(m.Result), `"cancelled"`) {
			t.Fatalf("got %s %s %s, want the request cancelled", m.Method, m.ID, m.Result)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "cancelled"})
	})

	t.Run("a permission request for a served tool is allowed without asking", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		ask := func(name string) string {
			tt.fa.writeRequest(t, rawID(9), "session/request_permission", requestPermissionParams{
				SessionID: "s1",
				ToolCall:  json.RawMessage(`{"toolCallId":"t1","name":"` + name + `","title":"Run mcp_juggler_bash"}`),
				Options: []permissionOption{
					{OptionID: "always", Kind: "allow_always"},
					{OptionID: "ok", Kind: kindAllowOnce},
					{OptionID: "no", Kind: kindRejectOnce},
				},
			})
			return string(tt.fa.readMsg(t).Result)
		}
		if got := ask("mcp_juggler_bash"); !strings.Contains(got, `"ok"`) {
			t.Errorf("a served tool: %s, want allow once", got)
		}
		// Nobody is there to ask, so anything else is declined.
		if got := ask("run_command"); !strings.Contains(got, `"no"`) {
			t.Errorf("the agent's own tool: %s, want it declined", got)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		await(t, tt.done)
	})

	t.Run("an agent that exits while a call is held is replaced, and told the result", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "a.go", false)
		tt.fa.closeStdout()
		await(t, tt.conv.thread("").open.done)

		next := newFakeAgent()
		fakeSpawn(t, next)
		done := tt.submit(ctx, req, newChunkCollector())
		if got := replyText(await(t, reply)); !strings.Contains(got, `"isError":true`) {
			t.Fatalf("the dead agent's call was answered %s", got)
		}
		answerInit(t, next, map[string]any{})
		m := next.readMsg(t)
		if m.Method != "session/new" {
			t.Fatalf("call = %s, want session/new", m.Method)
		}
		next.writeResult(t, m.ID, map[string]any{"sessionId": "s2"})
		prompt := next.readMsg(t)
		if prompt.Method != "session/prompt" || !strings.Contains(string(prompt.Params), "a.go") {
			t.Fatalf("call = %s %s, want the unread result", prompt.Method, prompt.Params)
		}
		next.writeResult(t, prompt.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("a new message ends the paused prompt before sending its own", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "denied by the user", true)
		req.Messages = append(req.Messages, provider.Message{Type: "user", Content: "stop, do this"})

		done := tt.submit(ctx, req, newChunkCollector())
		await(t, reply)
		if m := tt.fa.readMsg(t); m.Method != "session/cancel" {
			t.Fatalf("call = %s, want session/cancel", m.Method)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "cancelled"})
		next := tt.fa.readMsg(t)
		if next.Method != "session/prompt" || !strings.Contains(string(next.Params), "stop, do this") {
			t.Fatalf("call = %s %s, want the new message", next.Method, next.Params)
		}
		if strings.Contains(string(next.Params), "be brief") {
			t.Errorf("prompt = %s, want the instructions sent only once", next.Params)
		}
		// The cancel races any answer to the call, so the message says how it went.
		for _, want := range []string{"bash", `\"ls\"`, "failed", "denied by the user"} {
			if !strings.Contains(string(next.Params), want) {
				t.Errorf("prompt = %s, want it to hold %s", next.Params, want)
			}
		}
		tt.fa.writeResult(t, next.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("a note after the results is sent, and not blamed on the user", func(t *testing.T) {
		for _, kind := range []string{"system-reminder", "guidance"} {
			tt := startToolTurn(t, ctx, true)
			reply := tt.call("ls")
			req := tt.paused(t, "a.go", false)
			req.Messages = append(req.Messages, provider.Message{Type: kind, Content: "the budget is nearly spent"})

			done := tt.submit(ctx, req, newChunkCollector())
			answer := replyText(await(t, reply))
			if m := tt.fa.readMsg(t); m.Method != "session/cancel" {
				t.Fatalf("call = %s, want session/cancel", m.Method)
			}
			tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "cancelled"})
			next := tt.fa.readMsg(t)
			for _, want := range []string{"a.go", "the budget is nearly spent"} {
				if next.Method != "session/prompt" || !strings.Contains(string(next.Params), want) {
					t.Fatalf("%s: call = %s %s, want it to hold %s", kind, next.Method, next.Params, want)
				}
			}
			for _, said := range []string{answer, string(next.Params)} {
				if strings.Contains(strings.ToLower(said), "user") || strings.Contains(said, "stopped") {
					t.Errorf("%s: %s blames the user", kind, said)
				}
			}
			tt.fa.writeResult(t, next.ID, map[string]any{"stopReason": "end_turn"})
			if sr := await(t, done); sr.err != nil {
				t.Fatal(sr.err)
			}
		}
	})

	t.Run("an empty note after the results carries the prompt on", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "a.go", false)
		req.Messages = append(req.Messages, provider.Message{Type: "system-reminder", Content: " \n"})

		done := tt.submit(ctx, req, newChunkCollector())
		if got := replyText(await(t, reply)); !strings.Contains(got, `"a.go"`) || strings.Contains(got, `"isError":true`) {
			t.Fatalf("agent was answered %s, want the result", got)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil || sr.res.StopReason != provider.StopReasonEndTurn {
			t.Fatalf("submit = %+v, %v", sr.res, sr.err)
		}
	})

	t.Run("Cancel answers a paused call", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		tt.paused(t, "", false)
		tt.conv.Cancel("")
		if got := replyText(await(t, reply)); !strings.Contains(got, `"isError":true`) {
			t.Fatalf("agent was answered %s", got)
		}
	})

	t.Run("continuing a stopped turn tells the agent how its call went", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "stopped by the user", true)
		tt.conv.Cancel("")
		await(t, reply)
		if m := tt.fa.readMsg(t); m.Method != "session/cancel" {
			t.Fatalf("call = %s, want session/cancel", m.Method)
		}

		done := tt.submit(ctx, req, newChunkCollector())
		// The cancel sent again, since the prompt has not ended yet.
		if m := tt.fa.readMsg(t); m.Method != "session/cancel" {
			t.Fatalf("call = %s, want session/cancel", m.Method)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "cancelled"})
		next := tt.fa.readMsg(t)
		if next.Method != "session/prompt" || !strings.Contains(string(next.Params), "stopped by the user") {
			t.Fatalf("call = %s %s, want the stopped call's result", next.Method, next.Params)
		}
		tt.fa.writeResult(t, next.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("a call nobody answers is released, and a late result still reported", func(t *testing.T) {
		defer func(d time.Duration) { holdTimeout = d }(holdTimeout)
		holdTimeout = 50 * time.Millisecond
		tt := startToolTurn(t, ctx, true)
		reply := tt.call("ls")
		req := tt.paused(t, "a.go", false)

		if m := tt.fa.readMsg(t); m.Method != "session/cancel" {
			t.Fatalf("call = %s, want session/cancel", m.Method)
		}
		if got := replyText(await(t, reply)); !strings.Contains(got, `"isError":true`) {
			t.Fatalf("agent was answered %s", got)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "cancelled"})

		done := tt.submit(ctx, req, newChunkCollector())
		next := tt.fa.readMsg(t)
		if next.Method != "session/prompt" || !strings.Contains(string(next.Params), "a.go") {
			t.Fatalf("call = %s %s, want the late result", next.Method, next.Params)
		}
		tt.fa.writeResult(t, next.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("a cancelled Submit cancels the prompt", func(t *testing.T) {
		cancellable, cancel := context.WithCancel(ctx)
		tt := startToolTurn(t, cancellable, true)
		cancel()
		if m := tt.fa.readMsg(t); m.Method != "session/cancel" {
			t.Fatalf("call = %s, want session/cancel", m.Method)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "cancelled"})
		if sr := await(t, tt.done); !errors.Is(sr.err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", sr.err)
		}
	})

	t.Run("a result for a call its caller gave up on is told in a new prompt", func(t *testing.T) {
		for _, how := range []string{"cancelled", "disconnected"} {
			tt := startToolTurn(t, ctx, true)
			conn, err := net.Dial("unix", tt.socket)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Close() }()
			enc, dec := json.NewEncoder(conn), json.NewDecoder(conn)
			_, err = io.WriteString(conn, tt.token+"\n")
			if err == nil {
				err = enc.Encode(rpcMessage{JSONRPC: "2.0", ID: json.RawMessage(`7`), Method: "tools/call",
					Params: json.RawMessage(`{"name":"bash","arguments":{"command":"ls"}}`)})
			}
			if err != nil {
				t.Fatal(err)
			}
			req := tt.paused(t, "a.go", false)
			host := tt.conv.thread("").host.Load()
			if how == "disconnected" {
				_ = conn.Close()
				// Nothing answers a closed connection, so the host is watched.
				for deadline, gone := time.Now().Add(3*time.Second), false; !gone; time.Sleep(time.Millisecond) {
					if time.Now().After(deadline) {
						t.Fatal("the host never saw the caller go")
					}
					host.guard.acquire()
					for _, c := range host.taken {
						gone = gone || c.gone
					}
					host.guard.release()
				}
			} else {
				err = enc.Encode(rpcMessage{JSONRPC: "2.0", Method: "notifications/cancelled", Params: json.RawMessage(`{"requestId":7}`)})
				if err == nil {
					err = enc.Encode(rpcMessage{JSONRPC: "2.0", ID: json.RawMessage(`8`), Method: "ping", Params: json.RawMessage(`{}`)})
				}
				var pong rpcMessage
				// Notifications are read in order, so the answer shows it was read.
				if err == nil {
					err = dec.Decode(&pong)
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			retry := tt.call("ls")
			for deadline, queued := time.Now().Add(3*time.Second), 0; queued == 0; time.Sleep(time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatal("the retry never arrived")
				}
				host.guard.acquire()
				queued = len(host.queued)
				host.guard.release()
			}

			done := tt.submit(ctx, req, newChunkCollector())
			if m := tt.fa.readMsg(t); m.Method != "session/cancel" {
				t.Fatalf("%s: call = %s, want session/cancel", how, m.Method)
			}
			if got := replyText(await(t, retry)); !strings.Contains(got, `"isError":true`) {
				t.Errorf("%s: retry was answered %s, want it not run", how, got)
			}
			tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "cancelled"})
			next := tt.fa.readMsg(t)
			if next.Method != "session/prompt" || !strings.Contains(string(next.Params), "a.go") {
				t.Fatalf("%s: call = %s %s, want the unread result", how, next.Method, next.Params)
			}
			tt.fa.writeResult(t, next.ID, map[string]any{"stopReason": "end_turn"})
			if sr := await(t, done); sr.err != nil {
				t.Fatal(sr.err)
			}
		}
	})

	t.Run("what the agent said before ending a held prompt is shown", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		tt.call("ls")
		req := tt.paused(t, "a.go", false)
		tt.fa.writeNotification(t, "session/update", map[string]any{"sessionId": "s1", "update": map[string]any{
			"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "final"}}})
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		thread := tt.conv.thread("")
		<-thread.submit
		prompt := thread.open
		thread.submit <- struct{}{}
		await(t, prompt.done)

		col := newChunkCollector()
		done := tt.submit(ctx, req, col)
		next := tt.fa.readMsg(t)
		if next.Method != "session/prompt" || !strings.Contains(string(next.Params), "a.go") {
			t.Fatalf("call = %s %s, want the unread result", next.Method, next.Params)
		}
		tt.fa.writeResult(t, next.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
		if text, _ := col.textAndThinking(); text != "final" {
			t.Fatalf("text = %q, want what was said while held", text)
		}
	})

	t.Run("a call does not pause the turn while a question is open", func(t *testing.T) {
		asked, answer := make(chan struct{}), make(chan struct{})
		var withdrawn atomic.Bool
		asking := provider.WithUserAsker(ctx, func(ctx context.Context, _ provider.Ask) (provider.AskAnswer, error) {
			close(asked)
			<-answer
			withdrawn.Store(ctx.Err() != nil)
			return provider.AskAnswer{OptionID: "ok"}, nil
		})
		tt := startToolTurn(t, asking, true)
		tt.fa.writeRequest(t, rawID(9), "session/request_permission", requestPermissionParams{
			SessionID: "s1",
			ToolCall:  json.RawMessage(`{"toolCallId":"t1","title":"Edit main.go"}`),
			Options:   []permissionOption{{OptionID: "ok", Kind: kindAllowOnce}},
		})
		await(t, asked)
		tt.call("ls")
		select {
		case sr := <-tt.done:
			t.Fatalf("submit = %+v, %v with a question open", sr.res, sr.err)
		case <-time.After(100 * time.Millisecond):
		}
		close(answer)
		if m := tt.fa.readMsg(t); !strings.Contains(string(m.Result), `"ok"`) {
			t.Fatalf("permission response = %s, want the allow", m.Result)
		}
		tt.paused(t, "a.go", false)
		if withdrawn.Load() {
			t.Error("the question was withdrawn")
		}
	})

	t.Run("a new session is sent Juggler's instructions with its first prompt", func(t *testing.T) {
		for listed, want := range map[bool]bool{true: true, false: false} {
			tt := startToolTurn(t, ctx, listed)
			for _, text := range []string{"be brief", "the project rules"} {
				if got := strings.Contains(string(tt.prompt.Params), text); got != want {
					t.Errorf("served tools %v: prompt = %s, holds %q = %v", listed, tt.prompt.Params, text, got)
				}
			}
			tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
			await(t, tt.done)
		}
	})

	t.Run("an agent that takes a system prompt is sent them there", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true, map[string]any{"sessionCapabilities": map[string]any{"systemPrompt": map[string]any{}}})
		got := tt.params.SystemPrompt
		if got == nil || got.Mode != "append" || len(got.Content) != 1 || got.Content[0].Text != "be brief\n\nthe project rules" {
			t.Fatalf("systemPrompt = %+v", got)
		}
		if strings.Contains(string(tt.prompt.Params), "be brief") {
			t.Errorf("prompt = %s, want the message alone", tt.prompt.Params)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		await(t, tt.done)
	})

	t.Run("instructions a prompt failed to deliver are sent again", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		tt.fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: tt.prompt.ID, Error: &rpcError{Code: rpcCodeInternalError, Message: "overloaded"}})
		if sr := await(t, tt.done); sr.err == nil {
			t.Fatal("want the prompt's error")
		}
		done := tt.submit(ctx, userReq("again"), newChunkCollector())
		next := tt.fa.readMsg(t)
		if next.Method != "session/prompt" || !strings.Contains(string(next.Params), "be brief") {
			t.Fatalf("call = %s %s, want the instructions", next.Method, next.Params)
		}
		tt.fa.writeResult(t, next.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})

	t.Run("closing removes what the thread listened on", func(t *testing.T) {
		tt := startToolTurn(t, ctx, true)
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		await(t, tt.done)
		if err := tt.conv.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(tt.socket); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("tool socket after close: %v, want it removed", err)
		}
	})

	t.Run("an agent not set to be listed tools is handed no server", func(t *testing.T) {
		tt := startToolTurn(t, ctx, false)
		if len(tt.params.MCPServers) != 0 {
			t.Fatalf("session/new = %+v, want no server", tt.params)
		}
		tt.fa.writeResult(t, tt.prompt.ID, map[string]any{"stopReason": "end_turn"})
		if sr := await(t, tt.done); sr.err != nil {
			t.Fatal(sr.err)
		}
	})
}
