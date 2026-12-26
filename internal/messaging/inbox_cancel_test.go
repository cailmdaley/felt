package messaging

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// Regression test for stale in-flight deliveries blocking `shuttle inbox cancel`
// (e.g., an unconfirmed batch left on a closed fiber). Live attempts still refuse
// as in_flight with a clear diagnostic; stale attempts, ended receivers, and dead
// hook claims close ambiguous and let cancellation proceed; confirmed batches
// settle delivered instead of cancelled.
func TestCancelPendingStaleAndLiveInFlightAttempts(t *testing.T) {
	t.Parallel()

	enqueue := func(t *testing.T, envPath string, env *testCancelEnv, id, text string) string {
		t.Helper()
		if err := Enqueue(env.env, InboxEntry{Address: envPath, Request: Request{MessageID: id, Text: text}, Wishes: Wishes{Turn: "ask"}}); err != nil {
			t.Fatal(err)
		}
		return filepath.Join(env.root, "pending", mailboxKey(id)+".json")
	}

	t.Run("fresh unknown attempt refuses with diagnostic; stale attempt cancels and marks sibling possible_repeat", func(t *testing.T) {
		t.Parallel()
		tc := newTestCancelEnv(t, "fiber-stale-unknown")
		p1 := enqueue(t, "fiber-stale-unknown", tc, "m1", "first")
		p2 := enqueue(t, "fiber-stale-unknown", tc, "m2", "second")
		conv := "shuttle://host/claude/A"
		batch := newBatch(t, []string{p1, p2}, conv)
		batch.OpenedAt = time.Now().Add(-10 * time.Second).UnixNano()
		if err := writeBatch(tc.root, &batch); err != nil {
			t.Fatal(err)
		}

		// Live attempt (< 5m) refuses with in_flight and actionable diagnostic.
		err := CancelPending(tc.env, "fiber-stale-unknown", "m1")
		if ErrorCode(err) != "in_flight" || !strings.Contains(err.Error(), conv) || !strings.Contains(err.Error(), "cancellable in") {
			t.Fatalf("live cancel = %v, want in_flight naming conversation and remaining wait", err)
		}

		// Age past liveAttemptRetryAfter -> stale, cancel closes batch ambiguous.
		batch.OpenedAt = time.Now().Add(-liveAttemptRetryAfter - time.Second).UnixNano()
		if err := writeBatch(tc.root, &batch); err != nil {
			t.Fatal(err)
		}
		if err := CancelPending(tc.env, "fiber-stale-unknown", "m1"); err != nil {
			t.Fatalf("stale cancel failed: %v", err)
		}
		if batches, err := readBatchManifests(tc.root); err != nil || len(batches) != 0 {
			t.Fatalf("stale batch manifest left behind: %+v %v", batches, err)
		}
		offered, err := readFiberMailboxEntry(filepath.Join(tc.root, "offered", mailboxKey("m1")+".json"))
		if err != nil || offered.Disposition != "cancelled" || !offered.PossibleRepeat {
			t.Fatalf("cancelled entry = %+v %v", offered, err)
		}
		sibling, err := readFiberMailboxEntry(p2)
		if err != nil || !sibling.PossibleRepeat {
			t.Fatalf("sibling entry should stay pending and marked possible_repeat: %+v %v", sibling, err)
		}
	})

	t.Run("queued attempt waits queuedAttemptRetryAfter unless stale", func(t *testing.T) {
		t.Parallel()
		tc := newTestCancelEnv(t, "fiber-queued")
		p1 := enqueue(t, "fiber-queued", tc, "q1", "queued msg")
		batch := newBatch(t, []string{p1}, "shuttle://host/claude/Q")
		batch.Receipt = &Receipt{Status: StatusQueued, Transport: "claude-native"}
		batch.OpenedAt = time.Now().Add(-10 * time.Minute).UnixNano()
		if err := writeBatch(tc.root, &batch); err != nil {
			t.Fatal(err)
		}
		if err := CancelPending(tc.env, "fiber-queued", "q1"); ErrorCode(err) != "in_flight" || !strings.Contains(err.Error(), "status queued") {
			t.Fatalf("10m queued cancel = %v, want in_flight", err)
		}

		batch.OpenedAt = time.Now().Add(-queuedAttemptRetryAfter - time.Second).UnixNano()
		if err := writeBatch(tc.root, &batch); err != nil {
			t.Fatal(err)
		}
		if err := CancelPending(tc.env, "fiber-queued", "q1"); err != nil {
			t.Fatalf("stale queued cancel failed: %v", err)
		}
	})

	t.Run("ended receiver allows cancelling fresh attempt including wake_held", func(t *testing.T) {
		t.Parallel()
		tc := newTestCancelEnv(t, "fiber-ended")
		p1 := enqueue(t, "fiber-ended", tc, "e1", "held msg")
		conv := "shuttle://host/claude/dead-session"
		batch := newBatch(t, []string{p1}, conv)
		batch.ErrorCode = "wake_held"
		batch.Receipt = &Receipt{Status: StatusUnknown, Detail: "held for approval"}
		batch.OpenedAt = time.Now().Add(-5 * time.Second).UnixNano()
		if err := writeBatch(tc.root, &batch); err != nil {
			t.Fatal(err)
		}
		// Before the session ends, wake_held refuses.
		if err := CancelPending(tc.env, "fiber-ended", "e1"); ErrorCode(err) != "in_flight" || !strings.Contains(err.Error(), "held for approval") {
			t.Fatalf("live wake_held cancel = %v, want in_flight held for approval", err)
		}
		// Once the receiver has ended, cancel succeeds immediately.
		if err := RegisterMailbox(tc.env, "claude", "dead-session", "host", "/project", os.Getpid(), true); err != nil {
			t.Fatal(err)
		}
		if err := RegisterMailbox(tc.env, "claude", "dead-session", "host", "/project", os.Getpid(), false); err != nil {
			t.Fatal(err)
		}
		if err := CancelPending(tc.env, "fiber-ended", "e1"); err != nil {
			t.Fatalf("ended-receiver cancel failed: %v", err)
		}
		offered, err := readFiberMailboxEntry(filepath.Join(tc.root, "offered", mailboxKey("e1")+".json"))
		if err != nil || offered.Disposition != "cancelled" {
			t.Fatalf("offered = %+v %v", offered, err)
		}
	})

	t.Run("dead hook claim closes and allows cancel", func(t *testing.T) {
		t.Parallel()
		tc := newTestCancelEnv(t, "fiber-hook")
		p1 := enqueue(t, "fiber-hook", tc, "h1", "hooked")
		e, err := readFiberMailboxEntry(p1)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := claimBatch(tc.root, []mailboxPendingItem{{path: p1, entry: e}}, "shuttle://host/claude/H"); err != nil {
			t.Fatal(err)
		}
		if err := CancelPending(tc.env, "fiber-hook", "h1"); err != nil {
			t.Fatalf("dead hook cancel failed: %v", err)
		}
		if batches, err := readBatchManifests(tc.root); err != nil || len(batches) != 0 {
			t.Fatalf("hook manifest remained: %+v %v", batches, err)
		}
	})

	t.Run("already confirmed batch settles delivered instead of cancelled", func(t *testing.T) {
		t.Parallel()
		tc := newTestCancelEnv(t, "fiber-confirmed")
		p1 := enqueue(t, "fiber-confirmed", tc, "c1", "already arrived")
		batch := newBatch(t, []string{p1}, "shuttle://host/claude/C")
		batch.Receipt = &Receipt{Status: StatusAccepted, Transport: "claude-native"}
		batch.OpenedAt = time.Now().Add(-time.Hour).UnixNano()
		if err := writeBatch(tc.root, &batch); err != nil {
			t.Fatal(err)
		}
		err := CancelPending(tc.env, "fiber-confirmed", "c1")
		if ErrorCode(err) != "not_pending" || !strings.Contains(err.Error(), "already delivered") {
			t.Fatalf("confirmed cancel = %v, want not_pending already delivered", err)
		}
		offered, err := readFiberMailboxEntry(filepath.Join(tc.root, "offered", mailboxKey("c1")+".json"))
		if err != nil || offered.Disposition != "" {
			t.Fatalf("confirmed entry should be offered as delivered (empty disposition), got %+v %v", offered, err)
		}
		if _, err := os.Stat(p1); !os.IsNotExist(err) {
			t.Fatalf("confirmed entry still pending: %v", err)
		}
	})
}

type testCancelEnv struct {
	env  *sysenv.Env
	root string
}

func newTestCancelEnv(t *testing.T, addr string) *testCancelEnv {
	t.Helper()
	env := testEnv(t)
	return &testCancelEnv{env: env, root: mailboxDir(env, "fiber", addr)}
}
