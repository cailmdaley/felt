package shuttlecli

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/sysenv"
)

type synchronizedMessageBuffer struct {
	mu sync.Mutex
	bytes.Buffer
}

func (b *synchronizedMessageBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.Write(p)
}

func (b *synchronizedMessageBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.String()
}

func TestMessageReceiptErrorShowsOwnerHandoffHint(t *testing.T) {
	t.Parallel()
	receipt := messaging.Receipt{Status: messaging.StatusRejected, Detail: "session has ended; fiber work/fiber has current worker shuttle://owner/pi/B; use shuttle message work/fiber ..."}
	err := messageReceiptError("reply", receipt, nil)
	if err == nil || !strings.Contains(err.Error(), receipt.Detail) {
		t.Fatalf("owner hint hidden: %v", err)
	}
}

func TestReadMessageRequestFramePreservesReplyTarget(t *testing.T) {
	t.Parallel()
	request, err := readMessageRequestFrame(strings.NewReader(`{"address":"shuttle://host/claude/s","text":"reply","from":"shuttle://peer/pi/A","reply_to":"work/fiber","message_id":"reply-frame"}` + "\n"))
	if err != nil || request.ReplyTo != "work/fiber" || request.From != "shuttle://peer/pi/A" {
		t.Fatalf("request: %#v %v", request, err)
	}
}

func TestReadMessageRequestFrameReturnsAtNewline(t *testing.T) {
	t.Parallel()
	reader, writer := io.Pipe()
	done := make(chan struct{})
	var (
		got messaging.Request
		err error
	)
	go func() {
		got, err = readMessageRequestFrame(reader)
		close(done)
	}()
	frame := `{"address":"shuttle://host/codex/native%2Fid","text":"line 1\n$(touch /tmp/nope); ` + "`uname`" + `","from":"codex-thread:abc","wake":true,"message_id":"msg-1"}` + "\n"
	if _, err := io.WriteString(writer, frame); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		// The writer stays open until after this select, so a reader that
		// waits for EOF never returns: any bound catches it.
		t.Fatal("request reader waited for EOF after receiving a complete frame")
	}
	_ = writer.Close()
	if err != nil {
		t.Fatal(err)
	}
	if got.Text != "line 1\n$(touch /tmp/nope); `uname`" || got.MessageID != "msg-1" || !got.Wake {
		t.Fatalf("request changed in transit: %#v", got)
	}
}

func TestBuildAttachmentOnlyMessage(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "bytes.bin")
	want := []byte{0, 255, 10, 128}
	if err := os.WriteFile(path, want, 0600); err != nil {
		t.Fatal(err)
	}
	a := newApp(testEnv(t))
	var opts messageOptions
	cmd := a.messageCmd(&opts)
	if err := cmd.ParseFlags([]string{"--attach", path, "--message-id", "file-only", "--from", "sender"}); err != nil {
		t.Fatal(err)
	}
	args := []string{"shuttle://host/codex/id"}
	if err := cmd.Args(cmd, args); err != nil {
		t.Fatal(err)
	}
	request, err := a.buildMessageRequest(strings.NewReader(""), args, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if request.Text != "" || len(request.Attachments) != 1 || !reflect.DeepEqual(request.Attachments[0].Data, want) || request.Attachments[0].Name != "bytes.bin" {
		t.Fatalf("file-only message lost data: %+v", request)
	}
}

func TestBuildMessageRequestContextOnlyOptOut(t *testing.T) {
	t.Parallel()
	opts := messageOptions{wake: true, contextOnly: true}
	request, err := newApp(testEnv(t)).buildMessageRequest(strings.NewReader("please read"), []string{"shuttle://host/codex/id"}, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if request.Wake {
		t.Fatal("--context-only should disable the active turn")
	}
}

func TestBuildMessageRequestDefaultsToWake(t *testing.T) {
	t.Parallel()
	opts := messageOptions{wake: true}
	request, err := newApp(testEnv(t)).buildMessageRequest(strings.NewReader("please act"), []string{"shuttle://host/codex/id"}, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if !request.Wake {
		t.Fatal("ordinary messages should request an active turn")
	}
}

func TestAcceptedMessageRemainsSuccessfulWhenIdleSubscriptionFails(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request messaging.Request
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode message: %v", err)
			return
		}
		_ = json.NewEncoder(w).Encode(messaging.Receipt{
			MessageID: request.MessageID,
			Address:   request.Address,
			Status:    messaging.StatusAccepted,
			Transport: "claude-native",
			Idle:      &messaging.IdleSubscription{State: messaging.IdleUnsupported, Detail: "watcher unavailable"},
		})
	}))

	var stdout, stderr bytes.Buffer
	env.Stdout, env.Stderr = &stdout, &stderr
	app := newApp(env)
	opts := messageOptions{wake: true, notifyIdle: true}
	cmd := app.messageCmd(&opts)
	if err := cmd.RunE(cmd, []string{"shuttle://node/claude/session-1", "do this"}); err != nil {
		t.Fatalf("accepted delivery became a CLI failure: %v", err)
	}
	if !strings.Contains(stdout.String(), "accepted shuttle://node/claude/session-1") {
		t.Fatalf("accepted receipt missing: %q", stdout.String())
	}
	if !strings.Contains(stderr.String(), "message delivered; idle subscription unsupported: watcher unavailable") {
		t.Fatalf("subscription warning missing: %q", stderr.String())
	}
}

func TestMessageCobraWakeFlags(t *testing.T) {
	t.Parallel()
	a := newApp(testEnv(t))
	var opts messageOptions
	cmd := a.messageCmd(&opts)

	wake, err := cmd.Flags().GetBool("wake")
	if err != nil {
		t.Fatal(err)
	}
	contextOnly, err := cmd.Flags().GetBool("context-only")
	if err != nil {
		t.Fatal(err)
	}
	if !wake || contextOnly {
		t.Fatalf("unexpected message flag defaults: wake=%t context-only=%t", wake, contextOnly)
	}

	if err := cmd.Flags().Set("context-only", "true"); err != nil {
		t.Fatal(err)
	}
	request, err := a.buildMessageRequest(strings.NewReader("context"), []string{"shuttle://host/codex/id"}, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if request.Wake {
		t.Fatal("--context-only should produce a context-only request")
	}

	if err := cmd.Flags().Set("context-only", "false"); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Flags().Set("wake", "false"); err != nil {
		t.Fatal(err)
	}
	request, err = a.buildMessageRequest(strings.NewReader("context"), []string{"shuttle://host/codex/id"}, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if request.Wake {
		t.Fatal("--wake=false should produce a context-only request")
	}
}

func TestPostMessageNarrowsWakeReceiptStages(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name, status, transport string
		wake, accepted          bool
	}{
		{"native queued", messaging.StatusQueued, "claude-native", true, true},
		{"Pi queued", messaging.StatusQueued, "pi-native", true, true},
		{"native submitted", messaging.StatusSubmitted, "claude-native", true, true},
		{"Codex terminal submitted", messaging.StatusSubmitted, "codex-terminal", true, true},
		{"Codex terminal queued", messaging.StatusQueued, "codex-terminal", true, false},
		{"kept out of the terminal", messaging.StatusQueued, "codex-hook", true, true},
		{"other queued", messaging.StatusQueued, "codex", true, false},
		{"other submitted", messaging.StatusSubmitted, "peer", true, false},
		{"context added for wake", messaging.StatusContextAdded, "codex", true, false},
		{"context added only", messaging.StatusContextAdded, "codex", false, true},
		{"accepted", messaging.StatusAccepted, "peer", true, true},
		{"unknown", messaging.StatusUnknown, "peer", true, true},
		{"rejected", messaging.StatusRejected, "peer", true, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			request := messaging.Request{Address: "shuttle://host/codex/thread", MessageID: "wake-check", Wake: tc.wake}
			var calls atomic.Int32
			env := testEnv(t)
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				_ = json.NewEncoder(w).Encode(messaging.Receipt{MessageID: request.MessageID, Address: request.Address, Status: tc.status, Transport: tc.transport})
			}))
			receipt, err := newApp(env).postMessage(request)
			if n := calls.Load(); n != 1 {
				t.Fatalf("message retried automatically: %d", n)
			}
			if tc.accepted {
				if err != nil || receipt.Status != tc.status {
					t.Fatalf("valid %s receipt rejected: %+v %v", tc.status, receipt, err)
				}
			} else if err == nil || !reflect.DeepEqual(receipt, messaging.Receipt{}) {
				t.Fatalf("invalid wake receipt retained: %+v %v", receipt, err)
			}
		})
	}
}

func TestMessageExitFollowsReceiptEvidence(t *testing.T) {
	t.Parallel()
	for _, status := range []string{messaging.StatusAccepted, messaging.StatusSubmitted, messaging.StatusQueued, messaging.StatusContextAdded} {
		if err := messageReceiptError("message-id", messaging.Receipt{Status: status}, errors.New("stale transport error")); err != nil {
			t.Errorf("%s should exit successfully after a valid receipt: %v", status, err)
		}
	}
	for _, status := range []string{messaging.StatusRejected, messaging.StatusUnknown} {
		if err := messageReceiptError("message-id", messaging.Receipt{Status: status}, nil); err == nil {
			t.Errorf("%s should exit non-zero", status)
		}
	}
}

func TestMessageHelpDocumentsReceiptExitStatuses(t *testing.T) {
	t.Parallel()
	long := newApp(testEnv(t)).shuttleMessageCmd().Long
	for _, detail := range []string{"sending <message-id> to <resolved address>", "If interrupted, retry with", "Exit 0 means accepted, submitted, queued, context_added, woken, followed_up,\ndelivered, held, starting or scheduled", "exit 1 means rejected, unknown"} {
		if !strings.Contains(long, detail) {
			t.Errorf("message help omits %q", detail)
		}
	}
}

func TestMessagePrintsRetryIDBeforePosting(t *testing.T) {
	t.Parallel()
	var stderr synchronizedMessageBuffer

	// The alias resolves before the announcement, so the printed and posted
	// address is the canonical one the retry and its dedup hash will use.
	input := "shuttle://host/claude-code/session"
	address := "shuttle://host/claude/session"
	env := testEnv(t)
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(stderr.String(), "sending msg-interrupted to "+address) {
			t.Errorf("request reached daemon before retry ID was printed: %q", stderr.String())
		}
		var request messaging.Request
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			return
		}
		if request.Address != address {
			t.Errorf("posted address = %q, want %q", request.Address, address)
		}
		_ = json.NewEncoder(w).Encode(messaging.Receipt{MessageID: request.MessageID, Address: request.Address, Status: messaging.StatusAccepted, Transport: "peer"})
	}))
	var opts messageOptions
	cmd := newApp(env).messageCmd(&opts)
	opts.id, opts.from = "msg-interrupted", "test sender"
	cmd.SetIn(strings.NewReader(""))
	cmd.SetOut(io.Discard)
	cmd.SetErr(&stderr)

	if err := cmd.RunE(cmd, []string{input, "hello"}); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(stderr.String(), "sending msg-interrupted to "+address+"\n") {
		t.Fatalf("announcement = %q", stderr.String())
	}
}

func TestPostMessageFilesUsesVersionSafeRoute(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "image.bin")
	if err := os.WriteFile(path, []byte{0, 255, 13, 10}, 0600); err != nil {
		t.Fatal(err)
	}
	attachments, err := messaging.ReadAttachments(sysenv.New(t.TempDir(), nil), []string{path})
	if err != nil {
		t.Fatal(err)
	}
	request := messaging.Request{Address: "shuttle://host/codex/id", MessageID: "files", Attachments: attachments}
	for _, mode := range []string{"success", "old-daemon", "missing-files", "wrong-digest"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			env := testEnv(t)
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Path != "/api/v1/messages/files" {
					t.Errorf("unsafe route: %s", r.URL.Path)
				}
				var got messaging.Request
				if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
					t.Error(err)
					return
				}
				if !reflect.DeepEqual(got, request) {
					t.Errorf("binary payload changed: %+v", got)
				}
				if mode == "old-daemon" {
					w.WriteHeader(404)
					_, _ = io.WriteString(w, `{"error":"unsupported"}`)
					return
				}
				files := []messaging.ReceivedFile{{Name: attachments[0].Name, SHA256: attachments[0].SHA256, Size: int64(len(attachments[0].Data)), Path: "/receiver/files/image.bin"}}
				if mode == "missing-files" {
					files = nil
				}
				if mode == "wrong-digest" {
					files[0].SHA256 = strings.Repeat("0", 64)
				}
				_ = json.NewEncoder(w).Encode(messaging.Receipt{MessageID: request.MessageID, Address: request.Address, Status: messaging.StatusAccepted, Transport: "codex", Files: files})
			}))
			receipt, err := newApp(env).postMessage(request)
			if n := calls.Load(); n != 1 {
				t.Fatalf("unexpected fallback or retry: %d calls", n)
			}
			if mode == "success" {
				if err != nil || len(receipt.Files) != 1 {
					t.Fatalf("attachment receipt: %+v %v", receipt, err)
				}
			} else if err == nil || !reflect.DeepEqual(receipt, messaging.Receipt{}) {
				t.Fatalf("unconfirmed file delivery reported: %+v %v", receipt, err)
			}
		})
	}
}

func TestReadMessageRequestFrameRejectsTrailingJSON(t *testing.T) {
	t.Parallel()
	_, err := readMessageRequestFrame(strings.NewReader(`{"address":"shuttle://host/codex/id","text":"hi","message_id":"one"} {"message_id":"two"}` + "\n"))
	if err == nil || !strings.Contains(err.Error(), "trailing JSON value") {
		t.Fatalf("expected trailing JSON error, got %v", err)
	}
}

func TestReadMessageRequestFrameDefaultsWakeToTrue(t *testing.T) {
	t.Parallel()
	request, err := readMessageRequestFrame(strings.NewReader(`{"address":"shuttle://host/codex/id","text":"work","message_id":"one"}` + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	if !request.Wake {
		t.Fatal("omitted wake should request an active turn")
	}

	request, err = readMessageRequestFrame(strings.NewReader(`{"address":"shuttle://host/codex/id","text":"context","wake":false,"message_id":"two"}` + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	if request.Wake {
		t.Fatal("explicit wake=false should preserve context-only delivery")
	}

	if _, err := readMessageRequestFrame(strings.NewReader(`{"address":"shuttle://host/codex/id","text":"invalid","wake":null}` + "\n")); err == nil {
		t.Fatal("wake=null should be rejected rather than treated as context-only")
	}
}

func TestPostMessagePreservesRequestAndReceipt(t *testing.T) {
	t.Parallel()
	want := messaging.Request{Address: "shuttle://host/codex/native%2Fid", Text: "a\n'b; $(noop)", From: "shuttle://sender/pi/session-A", ReplyTo: "work/fiber", Wake: true, MessageID: "msg-fixed"}
	env := testEnv(t)
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/messages" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		var got messaging.Request
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Error(err)
			return
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("request mismatch:\n got %#v\nwant %#v", got, want)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(messaging.Receipt{MessageID: got.MessageID, Address: got.Address, Status: messaging.StatusAccepted, Transport: "codex"})
	}))

	got, err := newApp(env).postMessage(want)
	if err != nil {
		t.Fatal(err)
	}
	if got.MessageID != want.MessageID || got.Status != messaging.StatusAccepted || got.Address != want.Address {
		t.Fatalf("receipt mismatch: %#v", got)
	}
}

func TestPostMessageReturnsNon2xxReceipt(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(messaging.Receipt{MessageID: "msg-1", Address: "shuttle://host/codex/id", Status: messaging.StatusRejected, Transport: "dedup", Detail: "message_id conflict"})
	}))

	receipt, err := newApp(env).postMessage(messaging.Request{MessageID: "msg-1", Address: "shuttle://host/codex/id"})
	if err == nil {
		t.Fatal("expected non-2xx error")
	}
	if receipt.Status != messaging.StatusRejected || receipt.MessageID != "msg-1" {
		t.Fatalf("non-2xx receipt was lost: %#v", receipt)
	}
}

func TestPostMessageDiscardsUncorrelatedReceipts(t *testing.T) {
	t.Parallel()
	for _, status := range []int{200, 400, 502} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(status)
				_ = json.NewEncoder(w).Encode(messaging.Receipt{MessageID: "other", Address: "shuttle://host/codex/other", Status: messaging.StatusAccepted, Transport: "codex"})
			}))
			receipt, err := newApp(env).postMessage(messaging.Request{MessageID: "requested", Address: "shuttle://host/codex/requested"})
			if err == nil || !reflect.DeepEqual(receipt, messaging.Receipt{}) {
				t.Fatalf("unrelated receipt retained: %#v, %v", receipt, err)
			}
		})
	}
}

func TestResolveMessageSenderIsReplyAddress(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_HOST", "sender")
	env.Set("CODEX_THREAD_ID", "")
	env.Set("CLAUDE_CODE_SESSION_ID", "reply-session")
	registerSenderProcess(t, env, "claude", "reply-session", "sender", os.Getpid())
	a := newApp(env)
	if got := a.messageCaller(); got != "shuttle://sender/claude/reply-session" {
		t.Fatalf("sender = %q", got)
	}
}

func TestBuildMessageRequestTakesFromAsTheSender(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_HOST", "sender")
	env.Set("CODEX_THREAD_ID", "")
	env.Set("CLAUDE_CODE_SESSION_ID", "named-session")
	registerSenderProcess(t, env, "claude", "named-session", "sender", os.Getpid())
	opts := messageOptions{wake: true, from: "bob"}
	request, err := newApp(env).buildMessageRequest(strings.NewReader("hello"), []string{"shuttle://host/codex/target", "hello"}, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if request.From != "bob" {
		t.Fatalf("sender = %q", request.From)
	}
}

func TestRequestJSONKeepsTheFrameSender(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_HOST", "sender")
	env.Set("CODEX_THREAD_ID", "real-thread")
	a := newApp(env)
	frame := `{"address":"shuttle://host/codex/target","text":"hello","from":"shuttle://host/claude/bob","sender_proof":"old","message_id":"json-frame","wake":true}`
	request, err := a.buildMessageRequest(strings.NewReader(frame+"\n"), nil, &messageOptions{requestJSON: true})
	if err != nil {
		t.Fatal(err)
	}
	if request.From != "shuttle://host/claude/bob" {
		t.Fatalf("sender = %q", request.From)
	}
}

func TestResolveMessageSenderFromClaudeProcessRegistration(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_HOST", "sender")
	env.Set("CODEX_THREAD_ID", "")
	env.Set("CLAUDE_SESSION_ID", "")
	env.Set("CLAUDE_CODE_SESSION_ID", "f95c9363-1fc8-4d7c-bdb2-7910930a47e7")
	registerSenderProcess(t, env, "claude", "f95c9363-1fc8-4d7c-bdb2-7910930a47e7", "sender", os.Getpid())
	if got := newApp(env).messageCaller(); got != "shuttle://sender/claude/f95c9363-1fc8-4d7c-bdb2-7910930a47e7" {
		t.Fatalf("sender = %q", got)
	}
	env.Set("CLAUDE_CODE_SESSION_ID", "")
	if err := messaging.RegisterMailbox(env, "claude", "f95c9363-1fc8-4d7c-bdb2-7910930a47e7", "sender", "/project", os.Getpid(), false); err != nil {
		t.Fatal(err)
	}
	if got := newApp(env).messageCaller(); got != "" {
		t.Fatalf("sender outside a harness = %q", got)
	}
}

// Environment precedence selects the session of a process with no registration.
func TestMessageCallerFromNestedHarnessEnvironment(t *testing.T) {
	t.Parallel()
	const pi = "019a8f2e-7c1d-7b3e-9f40-5d6c7b8a9e01"
	for _, tc := range []struct{ name, aiAgent, codex, claude, piID, want string }{
		{"pi alone", "pi", "", "", pi, "shuttle://sender/pi/" + pi},
		{"pi without marker", "", "", "", pi, "shuttle://sender/pi/" + pi},
		{"pi nested in claude", "pi", "", "claude-parent", pi, "shuttle://sender/pi/" + pi},
		{"pi nested in codex", "pi", "codex-parent", "", pi, "shuttle://sender/pi/" + pi},
		{"codex nested in pi (pinned trade-off: indistinguishable from pi nested in codex)", "pi", "codex-child", "", pi, "shuttle://sender/pi/" + pi},
		{"claude nested in pi", "claude-code_2-1-285_agent", "", "claude-child", pi, "shuttle://sender/claude/claude-child"},
		{"pi marker without id", "pi", "", "claude-parent", "", "shuttle://sender/claude/claude-parent"},
		{"outside a harness", "pi", "", "", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			env.Set("SHUTTLE_HOST", "sender")
			env.Set("AI_AGENT", tc.aiAgent)
			env.Set("CODEX_THREAD_ID", tc.codex)
			env.Set("CLAUDE_SESSION_ID", "")
			env.Set("CLAUDE_CODE_SESSION_ID", tc.claude)
			env.Set("PI_SESSION_ID", tc.piID)
			if got := newApp(env).messageCaller(); got != tc.want {
				t.Fatalf("sender = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestFilterPeerDirectoryAppliesHostAndHarness(t *testing.T) {
	t.Parallel()
	directory := messaging.Directory{
		Host: "hub",
		Sessions: []messaging.Session{
			{Address: "shuttle://b/codex/2", Host: "b", Harness: "codex"},
			{Address: "shuttle://a/codex/1", Host: "a", Harness: "codex"},
			{Address: "shuttle://a/claude/3", Host: "a", Harness: "claude", Fiber: "work/worker"},
		},
		Gaps: []messaging.Gap{
			{Host: "a", Harness: "codex", Error: "down"},
			{Host: "b", Harness: "codex", Error: "down"},
			{Host: "a", Harness: "claude-code", Error: "down"},
		},
	}
	got := filterPeerDirectory(directory, "a", "codex")
	if len(got.Sessions) != 1 || got.Sessions[0].Address != "shuttle://a/codex/1" {
		t.Fatalf("unexpected sessions: %#v", got.Sessions)
	}
	if len(got.Gaps) != 1 || got.Gaps[0].Host != "a" {
		t.Fatalf("unexpected gaps: %#v", got.Gaps)
	}
	got = filterPeerDirectory(directory, "a", "claude-code")
	if len(got.Sessions) != 1 || got.Sessions[0].Address != "shuttle://a/claude/3" || got.Sessions[0].Fiber != "work/worker" {
		t.Fatalf("alias filter lost the fiber discovery row: %#v", got.Sessions)
	}
	if len(got.Gaps) != 1 || got.Gaps[0].Harness != "claude-code" {
		t.Fatalf("alias filter lost its discovery gap: %#v", got.Gaps)
	}
}

func TestPiQueuedMessageReceiptIsNotAnError(t *testing.T) {
	receipt := messaging.Receipt{MessageID: "held", Address: "shuttle://host/pi/session", Status: messaging.StatusQueued, Transport: "pi-native"}
	if err := messageReceiptError("message", receipt, nil); err != nil {
		t.Fatalf("queue admission was treated as a failed send: %v", err)
	}
}

// A relayed peer that answered but whose harness listing was slow read as
// "discovery failed", and a hub took the host for down.
func TestSessionsSaysARelayedPeerAnsweredWhenItsListingIsSlow(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	daemonStub(t, env, map[string]http.HandlerFunc{
		"/api/v1/peers": jsonBody(`{"host":"fir","sessions":[{"address":"shuttle://nibi/claude/1","host":"nibi","harness":"claude","state":"hook"}],"gaps":[` +
			`{"host":"nibi","harness":"pi","error":"listing took longer than 5s"},` +
			`{"host":"nibi","harness":"*","error":"listing took longer than 10s"},` +
			`{"host":"dapmcw68","error":"remote host timed out during session discovery; it may be offline or unreachable"}]}`),
	})
	out, stderr, err := executeIn(t, env, t.TempDir(), "sessions")
	if err != nil {
		t.Fatalf("sessions: %v\n%s", err, stderr)
	}
	if !strings.Contains(out, "shuttle://nibi/claude/1") {
		t.Fatalf("sessions lost the peer's listed session:\n%s", out)
	}
	for _, want := range []string{
		"warning: nibi/pi sessions not listed (the host answered): listing took longer than 5s",
		"warning: nibi/* sessions not listed (the host answered): listing took longer than 10s",
		"warning: dapmcw68 sessions not listed: remote host timed out",
	} {
		if !strings.Contains(stderr, want) {
			t.Fatalf("stderr missing %q:\n%s", want, stderr)
		}
	}
	if strings.Contains(stderr, "discovery failed") {
		t.Fatalf("a slow listing still reads as failed discovery:\n%s", stderr)
	}
}
