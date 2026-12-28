//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package acp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/provider"
)

// selectOption builds a select config option the way an agent sends one.
func selectOption(t *testing.T, id, category, current string, values ...string) configOption {
	t.Helper()
	opts := make([]optionValue, 0, len(values))
	for _, v := range values {
		opts = append(opts, optionValue{Value: v, Name: strings.ToUpper(v)})
	}
	rawOpts, err := json.Marshal(opts)
	if err != nil {
		t.Fatal(err)
	}
	rawCur, _ := json.Marshal(current)
	return configOption{ID: id, Name: id, Category: category, Type: "select", CurrentValue: rawCur, Options: rawOpts}
}

// specHarness is newConvHarness for a conversation whose client runs spec,
// with the given session state installed.
func specHarness(t *testing.T, spec AgentSpec, setup func(*session)) (*conversation, *fakeAgentPipes) {
	t.Helper()
	fa := newFakeAgent()
	conv := newConversation(&Client{spec: spec, workingDir: "/tmp"}, "c1")
	thread := conv.thread("")
	tr := newTransport(fa.clientStdin, fa.clientStdout, nil, nil)
	tr.start(thread)
	s := newSession(tr, "s1")
	if setup != nil {
		setup(s)
	}
	thread.sess.Store(s)
	t.Cleanup(func() {
		_ = conv.Close()
		fa.stop()
	})
	return conv, fa
}

func submitAsync(conv *conversation, req provider.MessageRequest, cb provider.StructuredStreamCallback) chan submitResult {
	out := make(chan submitResult, 1)
	go func() {
		r, err := conv.Submit(context.Background(), req, cb)
		out <- submitResult{r, err}
	}()
	return out
}

func waitResult(t *testing.T, ch chan submitResult) submitResult {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-time.After(3 * time.Second):
		t.Fatal("submit did not return")
		return submitResult{}
	}
}

// TestHandshakeSelectsModeThenModel: the session's mode is chosen explicitly,
// the first of the preferred modes the agent offers, and the model the
// conversation is on is selected through the agent's model option.
func TestHandshakeSelectsModeThenModel(t *testing.T) {
	tr, fa := startTransport(t, newRecordingHandler())
	spec := AgentSpec{Model: "pro", Modes: []string{"auto", "accept-edits"}}

	type result struct {
		s   *session
		err error
	}
	done := make(chan result, 1)
	go func() {
		s, _, err := handshake(context.Background(), tr, spec, "/w", "")
		done <- result{s, err}
	}()

	initMsg := fa.readMsg(t)
	fa.writeResult(t, initMsg.ID, map[string]any{
		"protocolVersion":   1,
		"agentCapabilities": map[string]any{"promptCapabilities": map[string]any{"image": true}},
	})
	newMsg := fa.readMsg(t)
	fa.writeResult(t, newMsg.ID, newSessionResult{SessionID: "s9", ConfigOptions: []configOption{
		selectOption(t, "mode", categoryMode, "default", "default", "accept-edits"),
		selectOption(t, "model", categoryModel, "flash", "flash", "pro"),
		selectOption(t, "thought_level", categoryThoughtLevel, "medium", "low", "medium"),
	}})

	// "auto" is not offered, so the next preference is selected.
	setMode := fa.readMsg(t)
	var sp setConfigOptionParams
	if err := json.Unmarshal(setMode.Params, &sp); err != nil || setMode.Method != "session/set_config_option" || sp.ConfigID != "mode" || sp.Value != "accept-edits" {
		t.Fatalf("first set = %s %s, want mode=accept-edits", setMode.Method, setMode.Params)
	}
	fa.writeResult(t, setMode.ID, configOptionsResult{ConfigOptions: []configOption{
		selectOption(t, "mode", categoryMode, "accept-edits", "default", "accept-edits"),
		selectOption(t, "model", categoryModel, "flash", "flash", "pro"),
	}})

	setModel := fa.readMsg(t)
	if err := json.Unmarshal(setModel.Params, &sp); err != nil || sp.ConfigID != "model" || sp.Value != "pro" {
		t.Fatalf("second set = %s, want model=pro", setModel.Params)
	}
	// Selecting a model brings that model's own reasoning levels.
	fa.writeResult(t, setModel.ID, configOptionsResult{ConfigOptions: []configOption{
		selectOption(t, "mode", categoryMode, "accept-edits", "default", "accept-edits"),
		selectOption(t, "model", categoryModel, "pro", "flash", "pro"),
		selectOption(t, "thought_level", categoryThoughtLevel, "high", "low", "high", "xhigh"),
	}})

	r := <-done
	if r.err != nil {
		t.Fatalf("handshake: %v", r.err)
	}
	info := r.s.info()
	if info.Model != "pro" || !info.Images || strings.Join(info.ThinkingLevels, ",") != "low,high,xhigh" || info.DefaultThinkingLevel != "high" {
		t.Fatalf("session info = %+v", info)
	}
	if len(info.Models) != 2 || info.Models[1] != (Choice{Value: "pro", Name: "PRO"}) {
		t.Fatalf("models = %+v", info.Models)
	}
	if r.s.thoughtDefault != "high" {
		t.Fatalf("thoughtDefault = %q, want the level the agent chose for the model", r.s.thoughtDefault)
	}
}

// TestHandshakeRefusesModelNotOffered: a model the agent no longer offers (one
// the plan lost, say) fails the turn plainly rather than running another model.
func TestHandshakeRefusesModelNotOffered(t *testing.T) {
	tr, fa := startTransport(t, newRecordingHandler())
	done := make(chan error, 1)
	go func() {
		_, _, err := handshake(context.Background(), tr, AgentSpec{Model: "gone"}, "/w", "")
		done <- err
	}()
	initMsg := fa.readMsg(t)
	fa.writeResult(t, initMsg.ID, initializeResult{ProtocolVersion: 1})
	newMsg := fa.readMsg(t)
	fa.writeResult(t, newMsg.ID, newSessionResult{SessionID: "s", ConfigOptions: []configOption{
		selectOption(t, "model", categoryModel, "flash", "flash"),
	}})
	if err := <-done; err == nil || !strings.Contains(err.Error(), `"gone"`) {
		t.Fatalf("err = %v, want a refusal naming the model", err)
	}
}

// TestAuthRequiredIsASignInProblem: an agent that refuses a prompt because it
// is not signed in reaches the worker as a provider.AuthError carrying the
// provider's own remediation, and the provider hears the login lapsed.
func TestAuthRequiredIsASignInProblem(t *testing.T) {
	var lapsed atomic.Bool
	spec := AgentSpec{
		Provider:     "antigravity",
		AuthHint:     func() msg.Message { return msg.New("Run agy login in a terminal.") },
		AuthRequired: func() { lapsed.Store(true) },
	}
	conv, fa := specHarness(t, spec, func(s *session) {
		s.authMethods = []authMethod{{ID: "oauth-personal", Name: "Log in with Google"}}
	})
	res := submitAsync(conv, userReq("hi"), newChunkCollector().cb)
	prompt := fa.readMsg(t)
	fa.writeLine(t, rpcMessage{JSONRPC: "2.0", ID: prompt.ID, Error: &rpcError{Code: -32000, Message: "Authentication required"}})

	r := waitResult(t, res)
	var authErr *provider.AuthError
	if !errors.As(r.err, &authErr) {
		t.Fatalf("err = %v (%T), want *provider.AuthError", r.err, r.err)
	}
	if authErr.Provider != "antigravity" || authErr.Hint != "Run agy login in a terminal." {
		t.Fatalf("auth error = %+v", authErr)
	}
	if !strings.Contains(authErr.Message, "Authentication required") || !strings.Contains(authErr.Message, "Log in with Google") {
		t.Fatalf("message = %q, want the agent's words and its sign-in methods", authErr.Message)
	}
	if !lapsed.Load() {
		t.Fatal("AuthRequired was not called")
	}
}

// TestServedTurnProvesSignIn: a turn the agent served tells the provider it is
// signed in, which is what re-enables a provider a refusal disabled.
func TestServedTurnProvesSignIn(t *testing.T) {
	var signedIn atomic.Bool
	conv, fa := specHarness(t, AgentSpec{SignedIn: func() { signedIn.Store(true) }}, nil)
	res := submitAsync(conv, userReq("hi"), newChunkCollector().cb)
	prompt := fa.readMsg(t)
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	if r := waitResult(t, res); r.err != nil {
		t.Fatal(r.err)
	}
	if !signedIn.Load() {
		t.Fatal("SignedIn was not called")
	}
}

func imageReq(text string, data []byte) provider.MessageRequest {
	return provider.MessageRequest{Messages: []provider.Message{{
		Type: "user", Content: text,
		Parts: []provider.MediaPart{{Type: provider.MediaTypeImage, Mime: "image/png", Data: data}},
	}}}
}

// TestPromptCarriesImagesTheAgentTakes: an image attached to the user's message
// goes to an agent that advertised image prompts as an image block.
func TestPromptCarriesImagesTheAgentTakes(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{}, func(s *session) { s.images = true })
	res := submitAsync(conv, imageReq("what is this", []byte{1, 2, 3}), newChunkCollector().cb)
	prompt := fa.readMsg(t)
	var pp promptParams
	if err := json.Unmarshal(prompt.Params, &pp); err != nil {
		t.Fatal(err)
	}
	if len(pp.Prompt) != 2 || pp.Prompt[0].Text != "what is this" {
		t.Fatalf("prompt = %+v, want the text then the image", pp.Prompt)
	}
	img := pp.Prompt[1]
	if img.Type != "image" || img.MimeType != "image/png" || img.Data != base64.StdEncoding.EncodeToString([]byte{1, 2, 3}) {
		t.Fatalf("image block = %+v", img)
	}
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)
}

// TestPromptWithholdsImagesFromATextOnlyAgent: an agent that did not advertise
// image prompts is sent none (it would reject the prompt), and is told one was
// left out, so its answer does not pretend to have seen it.
func TestPromptWithholdsImagesFromATextOnlyAgent(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{}, nil)
	res := submitAsync(conv, imageReq("what is this", []byte{1}), newChunkCollector().cb)
	prompt := fa.readMsg(t)
	var pp promptParams
	if err := json.Unmarshal(prompt.Params, &pp); err != nil {
		t.Fatal(err)
	}
	for _, b := range pp.Prompt {
		if b.Type != "text" {
			t.Fatalf("prompt carries a %s block to a text-only agent", b.Type)
		}
	}
	if len(pp.Prompt) != 2 || !strings.Contains(pp.Prompt[1].Text, "image") {
		t.Fatalf("prompt = %+v, want the text and a note that an image was left out", pp.Prompt)
	}
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)
}

// TestThinkingLevelFollowsEachTurn: the level a turn asks for is selected in
// the agent's thought-level option before the prompt, and a turn that asks for
// none returns the agent to the level it chose itself.
func TestThinkingLevelFollowsEachTurn(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{}, func(s *session) {
		s.opts = []configOption{selectOption(t, "thought_level", categoryThoughtLevel, "high", "low", "high")}
		s.thoughtDefault = "high"
	})

	req := userReq("think less")
	req.ThinkingLevel = "low"
	res := submitAsync(conv, req, newChunkCollector().cb)
	set := fa.readMsg(t)
	var sp setConfigOptionParams
	if err := json.Unmarshal(set.Params, &sp); err != nil || set.Method != "session/set_config_option" || sp.ConfigID != "thought_level" || sp.Value != "low" {
		t.Fatalf("first call = %s %s, want thought_level=low", set.Method, set.Params)
	}
	fa.writeResult(t, set.ID, configOptionsResult{ConfigOptions: []configOption{
		selectOption(t, "thought_level", categoryThoughtLevel, "low", "low", "high"),
	}})
	prompt := fa.readMsg(t)
	if prompt.Method != "session/prompt" {
		t.Fatalf("second call = %s, want the prompt", prompt.Method)
	}
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)

	res = submitAsync(conv, userReq("default again"), newChunkCollector().cb)
	set = fa.readMsg(t)
	if err := json.Unmarshal(set.Params, &sp); err != nil || sp.ConfigID != "thought_level" || sp.Value != "high" {
		t.Fatalf("call = %s %s, want thought_level back to high", set.Method, set.Params)
	}
	fa.writeResult(t, set.ID, configOptionsResult{ConfigOptions: []configOption{
		selectOption(t, "thought_level", categoryThoughtLevel, "high", "low", "high"),
	}})
	prompt = fa.readMsg(t)
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)
}

// TestConfigOptionUpdateIsTracked: an option the agent changes itself is what
// the next turn compares against, so a level it already holds is not set again.
func TestConfigOptionUpdateIsTracked(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{}, func(s *session) {
		s.opts = []configOption{selectOption(t, "thought_level", categoryThoughtLevel, "high", "low", "high")}
	})
	fa.writeNotification(t, "session/update", sessionUpdateParams{SessionID: "s1", Update: sessionUpdate{
		SessionUpdate: updConfigOption,
		ConfigOptions: []configOption{selectOption(t, "thought_level", categoryThoughtLevel, "low", "low", "high")},
	}})
	deadline := time.Now().Add(2 * time.Second)
	for {
		if o, _ := findOption(conv.thread("").sess.Load().options(), categoryThoughtLevel); o.current() == "low" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("config_option_update was not applied")
		}
		time.Sleep(5 * time.Millisecond)
	}
	req := userReq("hi")
	req.ThinkingLevel = "low"
	res := submitAsync(conv, req, newChunkCollector().cb)
	if m := fa.readMsg(t); m.Method != "session/prompt" {
		t.Fatalf("first call = %s, want the prompt with no set", m.Method)
	} else {
		fa.writeResult(t, m.ID, promptResult{StopReason: "end_turn"})
	}
	waitResult(t, res)
}

func TestDeclineAll(t *testing.T) {
	tests := []struct {
		name         string
		options      []permissionOption
		wantSelected bool
		wantOptionID string
	}{
		{
			name: "selects reject_once",
			options: []permissionOption{
				{OptionID: "yes", Kind: kindAllowOnce},
				{OptionID: "never", Kind: "reject_always"},
				{OptionID: "no", Kind: "reject_once"},
			},
			wantSelected: true, wantOptionID: "no",
		},
		{
			// reject_always would leave a standing rule in the agent's own
			// settings, which declining one request must not do.
			name:         "never a standing rule",
			options:      []permissionOption{{OptionID: "yes", Kind: kindAllowOnce}, {OptionID: "never", Kind: "reject_always"}},
			wantSelected: false,
		},
		{name: "no options", wantSelected: false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			out := DeclineAll.Approve(PermissionRequest{Options: tc.options})
			if out.Selected != tc.wantSelected || (tc.wantSelected && out.OptionID != tc.wantOptionID) {
				t.Fatalf("outcome = %+v, want selected=%v %q", out, tc.wantSelected, tc.wantOptionID)
			}
		})
	}
}

// TestDeclinedPermissionIsShown: a request the approver declines is answered
// with the agent's reject option, and the transcript says what was declined
// and why, so the user is not left guessing why the agent stopped short.
func TestDeclinedPermissionIsShown(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{Approver: DeclineAll}, nil)
	col := newChunkCollector()
	res := submitAsync(conv, userReq("clean up"), col.cb)
	prompt := fa.readMsg(t)

	fa.writeRequest(t, rawID(5), "session/request_permission", requestPermissionParams{
		SessionID: "s1",
		ToolCall:  json.RawMessage(`{"toolCallId":"t1","title":"rm -rf build","kind":"execute"}`),
		Options:   []permissionOption{{OptionID: "ok", Kind: kindAllowOnce}, {OptionID: "no", Kind: "reject_once"}},
	})
	resp := fa.readMsg(t)
	var pr permissionResponse
	if err := json.Unmarshal(resp.Result, &pr); err != nil || pr.Outcome.OptionID != "no" {
		t.Fatalf("permission response = %s, want the reject option", resp.Result)
	}
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)

	text, _ := col.textAndThinking()
	if !strings.Contains(text, "rm -rf build") || !strings.Contains(strings.ToLower(text), "declined") {
		t.Fatalf("transcript text = %q, want a note naming the declined action", text)
	}
}

// askingReq is a turn whose context lets the provider put a question to the
// user, answered by answer; the questions asked are sent to asked.
func askingSubmit(conv *conversation, asked chan provider.Ask, answer string) chan submitResult {
	asker := func(_ context.Context, ask provider.Ask) (provider.AskAnswer, error) {
		asked <- ask
		return provider.AskAnswer{OptionID: answer}, nil
	}
	ctx := provider.WithUserAsker(context.Background(), asker)
	out := make(chan submitResult, 1)
	go func() {
		r, err := conv.Submit(ctx, userReq("clean up"), newChunkCollector().cb)
		out <- submitResult{r, err}
	}()
	return out
}

func requestCleanup(t *testing.T, fa *fakeAgentPipes) permissionResponse {
	t.Helper()
	fa.writeRequest(t, rawID(9), "session/request_permission", requestPermissionParams{
		SessionID: "s1",
		ToolCall:  json.RawMessage(`{"toolCallId":"t1","title":"rm -rf build","kind":"execute"}`),
		Options: []permissionOption{
			{OptionID: "ok", Name: "Allow once", Kind: kindAllowOnce},
			{OptionID: "no", Name: "Reject", Kind: "reject_once"},
		},
	})
	resp := fa.readMsg(t)
	var pr permissionResponse
	if err := json.Unmarshal(resp.Result, &pr); err != nil {
		t.Fatalf("permission response %s: %v", resp.Result, err)
	}
	return pr
}

// TestPermissionIsAskedOfTheUser: with a user to ask, the agent's permission
// request is put to them — what it wants to do, and its own options — and the
// option they choose is the agent's answer, whatever the fallback approver
// would have said.
func TestPermissionIsAskedOfTheUser(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{Title: "Antigravity", Approver: DeclineAll}, nil)
	asked := make(chan provider.Ask, 1)
	res := askingSubmit(conv, asked, "ok")
	prompt := fa.readMsg(t)
	pr := requestCleanup(t, fa)
	if pr.Outcome.Outcome != "selected" || pr.Outcome.OptionID != "ok" {
		t.Fatalf("outcome = %+v, want the user's choice", pr.Outcome)
	}
	ask := <-asked
	if ask.Title != "rm -rf build" || ask.Kind != "execute" || ask.Agent != "Antigravity" || len(ask.Options) != 2 ||
		ask.Options[0] != (provider.AskOption{ID: "ok", Label: "Allow once", Kind: kindAllowOnce}) {
		t.Fatalf("ask = %+v", ask)
	}
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)
}

// TestDismissedPermissionIsDeclined: a question the user dismissed without
// choosing is a decline, never an approval.
func TestDismissedPermissionIsDeclined(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{Approver: approveOnce{}}, nil)
	res := askingSubmit(conv, make(chan provider.Ask, 1), "")
	prompt := fa.readMsg(t)
	if pr := requestCleanup(t, fa); pr.Outcome.OptionID != "no" {
		t.Fatalf("outcome = %+v, want the reject option", pr.Outcome)
	}
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)
}

// approveOnce is an Approver that selects the first allow_once option, for a
// spec whose agent may act unasked.
type approveOnce struct{}

func (approveOnce) Approve(req PermissionRequest) PermissionOutcome {
	for _, o := range req.Options {
		if o.Kind == kindAllowOnce {
			return PermissionOutcome{Selected: true, OptionID: o.OptionID}
		}
	}
	return PermissionOutcome{}
}

// TestApprovedPermissionIsShown: an approval the user never saw is at least
// reported as it happens.
func TestApprovedPermissionIsShown(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{Approver: approveOnce{}}, nil)
	col := newChunkCollector()
	res := submitAsync(conv, userReq("edit"), col.cb)
	prompt := fa.readMsg(t)
	fa.writeRequest(t, rawID(6), "session/request_permission", requestPermissionParams{
		SessionID: "s1",
		ToolCall:  json.RawMessage(`{"toolCallId":"t2","title":"Edit main.go"}`),
		Options:   []permissionOption{{OptionID: "ok", Kind: kindAllowOnce}},
	})
	fa.readMsg(t) // the approval
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)

	col.guard.acquire()
	defer col.guard.release()
	for _, ch := range col.chunks {
		if ch.Type == provider.ContentBlockTypeActivity && strings.Contains(ch.Content, "Edit main.go") && strings.Contains(strings.ToLower(ch.Content), "approved") {
			return
		}
	}
	t.Fatalf("chunks = %+v, want an activity line reporting the approval", col.chunks)
}

// rulingSubmit is a turn whose asker answers as Juggler's rules would, with
// answer; the questions asked are sent to asked.
func rulingSubmit(conv *conversation, asked chan provider.Ask, answer provider.AskAnswer, col *chunkCollector) chan submitResult {
	asker := func(_ context.Context, ask provider.Ask) (provider.AskAnswer, error) {
		asked <- ask
		return answer, nil
	}
	ctx := provider.WithUserAsker(context.Background(), asker)
	out := make(chan submitResult, 1)
	go func() {
		r, err := conv.Submit(ctx, userReq("clean up"), col.cb)
		out <- submitResult{r, err}
	}()
	return out
}

func requestCommand(t *testing.T, fa *fakeAgentPipes, command string) permissionResponse {
	t.Helper()
	fa.writeRequest(t, rawID(9), "session/request_permission", requestPermissionParams{
		SessionID: "s1",
		ToolCall:  json.RawMessage(`{"toolCallId":"t1","title":"` + command + `","kind":"execute","rawInput":{"command":"` + command + `"}}`),
		Options: []permissionOption{
			{OptionID: "ok", Name: "Allow once", Kind: kindAllowOnce},
			{OptionID: "no", Name: "Reject", Kind: "reject_once"},
		},
	})
	resp := fa.readMsg(t)
	var pr permissionResponse
	if err := json.Unmarshal(resp.Result, &pr); err != nil {
		t.Fatalf("permission response %s: %v", resp.Result, err)
	}
	return pr
}

// TestPermissionCarriesItsJugglerCall: a request the agent makes is put to the
// asker as the Juggler tool call it amounts to, so Juggler's rules rule on it.
func TestPermissionCarriesItsJugglerCall(t *testing.T) {
	conv, fa := specHarness(t, AgentSpec{Title: "Antigravity", Approver: DeclineAll}, nil)
	asked := make(chan provider.Ask, 1)
	res := rulingSubmit(conv, asked, provider.AskAnswer{OptionID: "ok"}, newChunkCollector())
	prompt := fa.readMsg(t)
	requestCommand(t, fa, "git status")
	ask := <-asked
	if ask.Call == nil || ask.Call.Tool != "bash" || ask.Call.Input["command"] != "git status" {
		t.Fatalf("ask.Call = %+v, want bash git status", ask.Call)
	}
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)
}

// TestRulesAnswersAreShown: what Juggler's rules allowed is reported as it
// happens, and what they refused is said in the reply, with their reason,
// since the agent's answer may stop short because of it.
func TestRulesAnswersAreShown(t *testing.T) {
	t.Run("allowed", func(t *testing.T) {
		conv, fa := specHarness(t, AgentSpec{Approver: DeclineAll}, nil)
		col := newChunkCollector()
		res := rulingSubmit(conv, make(chan provider.Ask, 1), provider.AskAnswer{OptionID: "ok", ByRules: true}, col)
		prompt := fa.readMsg(t)
		if pr := requestCommand(t, fa, "ls"); pr.Outcome.OptionID != "ok" {
			t.Fatalf("outcome = %+v, want the allow", pr.Outcome)
		}
		fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
		waitResult(t, res)
		if !hasActivity(col, "Allowed by your rules: ls") {
			t.Fatalf("chunks = %+v, want an activity line saying the rules allowed it", col.chunks)
		}
	})
	t.Run("refused", func(t *testing.T) {
		conv, fa := specHarness(t, AgentSpec{Approver: DeclineAll}, nil)
		col := newChunkCollector()
		res := rulingSubmit(conv, make(chan provider.Ask, 1), provider.AskAnswer{OptionID: "no", ByRules: true, Reason: `Blocked by hook "no-network".`}, col)
		prompt := fa.readMsg(t)
		if pr := requestCommand(t, fa, "curl x"); pr.Outcome.OptionID != "no" {
			t.Fatalf("outcome = %+v, want the reject", pr.Outcome)
		}
		fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
		waitResult(t, res)
		text, _ := col.textAndThinking()
		if !strings.Contains(text, "curl x") || !strings.Contains(text, `Blocked by hook "no-network".`) {
			t.Fatalf("reply = %q, want it to say the rules refused curl x, and why", text)
		}
	})
}

func hasActivity(col *chunkCollector, want string) bool {
	col.guard.acquire()
	defer col.guard.release()
	for _, ch := range col.chunks {
		if ch.Type == provider.ContentBlockTypeActivity && strings.Contains(ch.Content, want) {
			return true
		}
	}
	return false
}

// TestWindowIsHeardWithItsModel: the window an agent reports beside its
// context fill (usage_update's size) is handed to the spec with the model the
// session runs on, so a provider can list it.
func TestWindowIsHeardWithItsModel(t *testing.T) {
	type heard struct {
		model string
		size  int
	}
	got := make(chan heard, 4)
	spec := AgentSpec{ContextWindow: func(model string, size int) { got <- heard{model, size} }}
	conv, fa := specHarness(t, spec, func(s *session) {
		s.setOptions([]configOption{selectOption(t, "model", categoryModel, "gemini-helium", "gemini-helium", "gemini-4-hydrogen")})
	})
	res := submitAsync(conv, userReq("hi"), newChunkCollector().cb)
	prompt := fa.readMsg(t)
	fa.writeRawLine(t, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"usage_update","used":11551,"size":1048576}}}`)
	fa.writeResult(t, prompt.ID, promptResult{StopReason: "end_turn"})
	waitResult(t, res)
	select {
	case h := <-got:
		if h.model != "gemini-helium" || h.size != 1048576 {
			t.Fatalf("heard %+v, want gemini-helium's 1048576", h)
		}
	default:
		t.Fatal("the reported window was never handed to the spec")
	}
}
