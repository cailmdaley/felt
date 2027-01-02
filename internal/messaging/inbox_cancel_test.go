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

func TestRequeueDeliveredReturnsEntriesFromFailedFirstTurn(t *testing.T) {
	t.Parallel()
	enqueue := func(t *testing.T, addr string, tc *testCancelEnv, id, text string) string {
		t.Helper()
		if err := Enqueue(tc.env, InboxEntry{Address: addr, Request: Request{MessageID: id, Text: text}, Wishes: Wishes{Turn: "ask"}}); err != nil {
			t.Fatal(err)
		}
		return filepath.Join(tc.root, "pending", mailboxKey(id)+".json")
	}

	tc := newTestCancelEnv(t, "fiber-requeue")
	p1 := enqueue(t, "fiber-requeue", tc, "m1", "first msg")
	p2 := enqueue(t, "fiber-requeue", tc, "m2", "second msg")
	pOther := enqueue(t, "fiber-requeue", tc, "m-other", "other session msg")
	_ = enqueue(t, "fiber-requeue", tc, "m-cancelled", "cancelled msg")

	failedConv := "shuttle://host/pi/01a2cdb0-failed"
	otherConv := "shuttle://host/claude/01a2cdb0-ok"

	// Settle m1 as delivered to failedConv, m-other to otherConv, m-cancelled as cancelled,
	// and keep m2 pinned in an open batch for failedConv.
	b1 := newBatch(t, []string{p1}, failedConv)
	if err := closeBatch(tc.root, &b1, attemptDelivered); err != nil {
		t.Fatalf("closeBatch failedConv: %v", err)
	}
	bOther := newBatch(t, []string{pOther}, otherConv)
	if err := closeBatch(tc.root, &bOther, attemptDelivered); err != nil {
		t.Fatalf("closeBatch otherConv: %v", err)
	}
	if err := CancelPending(tc.env, "fiber-requeue", "m-cancelled"); err != nil {
		t.Fatalf("CancelPending: %v", err)
	}
	bOpen := newBatch(t, []string{p2}, failedConv)
	if err := writeBatch(tc.root, &bOpen); err != nil {
		t.Fatalf("writeBatch open: %v", err)
	}

	// Verify delivered_to was stamped on offered entries.
	off1, err := readFiberMailboxEntry(filepath.Join(tc.root, "offered", mailboxKey("m1")+".json"))
	if err != nil || off1.DeliveredTo != failedConv {
		t.Fatalf("offered m1 = %+v %v, want delivered_to=%q", off1, err, failedConv)
	}

	n, err := RequeueDelivered(tc.env, "fiber-requeue", failedConv)
	if err != nil {
		t.Fatalf("RequeueDelivered: %v", err)
	}
	if n != 2 {
		t.Fatalf("requeued = %d, want 2 (1 offered + 1 open batch)", n)
	}

	// m1 and m2 are pending again without delivered_to, and open batch is gone.
	pending, err := PendingEntries(tc.env, "fiber-requeue")
	if err != nil {
		t.Fatalf("PendingEntries: %v", err)
	}
	if len(pending) != 2 {
		t.Fatalf("pending count = %d, want 2: %+v", len(pending), pending)
	}
	if batches, err := readBatchManifests(tc.root); err != nil || len(batches) != 0 {
		t.Fatalf("open batches remained: %+v %v", batches, err)
	}
	if _, err := os.Stat(filepath.Join(tc.root, "offered", mailboxKey("m1")+".json")); !os.IsNotExist(err) {
		t.Fatalf("m1 still in offered/: %v", err)
	}
	// Entries for otherConv and cancelled entries stay untouched in offered/.
	if _, err := readFiberMailboxEntry(filepath.Join(tc.root, "offered", mailboxKey("m-other")+".json")); err != nil {
		t.Fatalf("m-other should stay in offered/: %v", err)
	}
	if c, err := readFiberMailboxEntry(filepath.Join(tc.root, "offered", mailboxKey("m-cancelled")+".json")); err != nil || c.Disposition != "cancelled" {
		t.Fatalf("m-cancelled should stay cancelled in offered/: %+v %v", c, err)
	}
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
