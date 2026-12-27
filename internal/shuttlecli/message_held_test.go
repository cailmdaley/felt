package shuttlecli

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestMessageToSleepingHostReportsHeld(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	store := writeMessageTargetFiber(t, map[string]any{
		"kind": "oneshot", "host": "sleepy-mac", "agent": "claude-opus", "project_dir": t.TempDir(),
	})
	isolateMessageFiberStore(env, store)

	deliverBody := `{"delivery":"held","delivered":false,"queued":true,"held":true,"status":"held_for_host","reason":"host_unreachable","origin":"sleepy-mac","fiber_id":"work/worker","message_id":"msg-next-worker","detail":"held for sleepy-mac (unreachable); will deliver when sleepy-mac returns"}`
	deliver, _ := dormantDeliverStub(http.StatusAccepted, deliverBody)
	daemonStub(t, env, map[string]http.HandlerFunc{"/api/v1/deliver": deliver})

	app := newApp(env)
	stdout, _, err := runMessage(t, app, "work/worker", "archive those emails")
	if err != nil {
		t.Fatalf("message failed: %v", err)
	}
	want := "held for sleepy-mac (unreachable); will deliver when sleepy-mac returns (work/worker; msg-next-worker)\n"
	if stdout != want {
		t.Fatalf("stdout = %q, want %q", stdout, want)
	}

	// --json emits the receipt with status held_for_host and origin.
	app.json = true
	stdout, _, err = runMessage(t, app, "work/worker", "archive those emails")
	if err != nil {
		t.Fatalf("message --json failed: %v", err)
	}
	var receipt fiberReceipt
	if err := json.Unmarshal([]byte(stdout), &receipt); err != nil {
		t.Fatalf("decode receipt: %v (%s)", err, stdout)
	}
	if receipt.Status != "held_for_host" || receipt.Origin != "sleepy-mac" || receipt.MessageID != "msg-next-worker" {
		t.Fatalf("receipt = %+v", receipt)
	}
}

func TestInboxHeldListAndCancel(t *testing.T) {
	t.Parallel()
	env := testEnv(t)

	var lastAction, lastCancelled string
	daemonStub(t, env, map[string]http.HandlerFunc{
		"/api/v1/inbox": func(w http.ResponseWriter, r *http.Request) {
			var req map[string]string
			_ = json.NewDecoder(r.Body).Decode(&req)
			lastAction = req["action"]
			switch req["action"] {
			case "held":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"entries":[{"message_id":"m-1","origin":"sleepy-mac","fiber_id":"life/vizier/morning-post","from":"human","text":"archive emails","held_at":"2026-12-27T16:00:00Z","attempts":2,"last_attempt_at":"2026-12-27T16:05:00Z","last_error":":econnrefused"},{"message_id":"m-2","origin":"other-host","fiber_id":"work/task","from":"duet","text":"ping","held_at":"2026-12-27T16:01:00Z","attempts":1,"last_attempt_at":"2026-12-27T16:01:00Z","last_error":":econnrefused"}]}`))
			case "cancel_held":
				lastCancelled = req["message_id"]
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":"` + req["message_id"] + `"}`))
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		},
	})

	// List all held messages
	var out bytes.Buffer
	env.Stdout = &out
	app := newApp(env)
	cmd := app.shuttleInboxCmd()
	cmd.SetArgs([]string{"ls", "--held"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("inbox ls --held: %v", err)
	}
	if lastAction != "held" {
		t.Fatalf("action = %q, want held", lastAction)
	}
	if !strings.Contains(out.String(), "m-1") || !strings.Contains(out.String(), "sleepy-mac") || !strings.Contains(out.String(), "m-2") {
		t.Fatalf("unexpected ls --held output:\n%s", out.String())
	}

	// Filter by host
	out.Reset()
	cmd = app.shuttleInboxCmd()
	cmd.SetArgs([]string{"ls", "--held", "sleepy-mac"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("inbox ls --held sleepy-mac: %v", err)
	}
	if !strings.Contains(out.String(), "m-1") || strings.Contains(out.String(), "m-2") {
		t.Fatalf("filtered ls --held output:\n%s", out.String())
	}

	// Cancel held message
	out.Reset()
	cmd = app.shuttleInboxCmd()
	cmd.SetArgs([]string{"cancel", "--held", "m-1"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("inbox cancel --held m-1: %v", err)
	}
	if lastAction != "cancel_held" || lastCancelled != "m-1" {
		t.Fatalf("cancel got action=%q id=%q", lastAction, lastCancelled)
	}
}
