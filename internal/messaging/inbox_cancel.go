package messaging

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// CancelPending settles a pending entry without emitting it. A batch whose
// delivery is still live cannot be retracted and refuses as in_flight; once an
// attempt is stale (past its retry window, its conversation has ended, or a
// dead hook's claim), cancellation closes the batch ambiguous—marking any
// sibling members as possible repeats—and cancels the entry. A batch already
// confirmed by its receipt or transcript settles delivered and refuses as
// not_pending.
func CancelPending(env *sysenv.Env, address, id string) error {
	root, err := inboxRoot(env, address)
	if err != nil {
		return err
	}
	unlock, err := lockInbox(root)
	if err != nil {
		return err
	}
	defer unlock()
	path := filepath.Join(root, "pending", mailboxKey(id)+".json")
	e, err := readFiberMailboxEntry(path)
	if os.IsNotExist(err) {
		return errCode("not_pending", "message %s is not pending", id)
	}
	if err != nil {
		return err
	}
	pinned, err := pinnedBy(root)
	if err != nil {
		return err
	}
	if b := pinned[id]; b != nil {
		if err := settlePinnedForCancel(env, root, id, b, time.Now()); err != nil {
			return err
		}
		// Re-read after closing a batch so possible_repeat is preserved on the
		// offered record, and confirm the entry is still pending.
		e, err = readFiberMailboxEntry(path)
		if os.IsNotExist(err) {
			return errCode("not_pending", "message %s is not pending", id)
		}
		if err != nil {
			return err
		}
	}
	// Marked before the move, so offered/ never reads as its delivery.
	e.Disposition = "cancelled"
	if err := writeMailboxEntry(path, e); err != nil {
		return err
	}
	return moveToOffered(root, path)
}

func settlePinnedForCancel(env *sysenv.Env, root, id string, b *Attempt, now time.Time) error {
	if b.Outcome != "" {
		if err := closeBatch(root, b, b.Outcome); err != nil {
			return err
		}
		if b.Outcome == attemptDelivered {
			return errCode("not_pending", "message %s was already delivered", id)
		}
		return nil
	}
	// Under the inbox lock, any open .hook manifest belongs to a hook that died
	// between output and close.
	if b.Hook {
		return closeBatch(root, b, attemptAmbiguous)
	}
	if observeBatch(env, b) {
		if err := writeBatch(root, b); err != nil {
			return err
		}
	}
	if b.confirmed() {
		if err := closeDeliveredBatch(env, root, b); err != nil {
			return err
		}
		return errCode("not_pending", "message %s was already delivered", id)
	}
	if stale, detail := attemptStaleForCancel(env, b, now); !stale {
		return errCode("in_flight", "message %s has a delivery in flight (%s); it cannot be cancelled yet", id, detail)
	}
	return closeBatch(root, b, attemptAmbiguous)
}

// attemptStaleForCancel reports whether an unconfirmed consumer batch is stale
// enough to abandon during cancellation, matching the retry windows and session
// liveness rules of advanceBatch. When false, detail explains what holds it.
func attemptStaleForCancel(env *sysenv.Env, a *Attempt, now time.Time) (bool, string) {
	addr, addrErr := ParseAddress(a.Conversation)
	if addrErr == nil && mailboxReceiverEnded(env, addr.Harness, addr.ID, addr.Host) {
		return true, ""
	}
	if a.OpenedAt <= 0 {
		return true, ""
	}
	age := now.Sub(time.Unix(0, a.OpenedAt))
	if age < 0 {
		age = 0
	}
	status := a.status()
	if a.ErrorCode == "wake_held" {
		if age >= queuedAttemptRetryAfter && (addrErr != nil || mailboxUnavailable(env, addr.Harness, addr.ID, addr.Host) != "") {
			return true, ""
		}
		return false, fmt.Sprintf("held for approval by %s, started %s ago", a.Conversation, age.Round(time.Second))
	}
	wait := liveAttemptRetryAfter
	if status == StatusQueued || status == StatusSubmitted {
		wait = queuedAttemptRetryAfter
	}
	if age >= wait {
		return true, ""
	}
	return false, fmt.Sprintf("to %s, status %s, started %s ago; cancellable in %s", a.Conversation, status, age.Round(time.Second), (wait - age).Round(time.Second))
}

// RequeueDelivered moves entries previously delivered to conversation back
// from offered/ to pending/ and releases any open batches pinned to
// conversation. Called when a worker's first turn fails with zero tokens so
// messages handed to that dead session reach the replacement worker instead.
func RequeueDelivered(env *sysenv.Env, address, conversation string) (int, error) {
	if conversation == "" {
		return 0, errCode("invalid_request", "a conversation address is required")
	}
	root, err := inboxRoot(env, address)
	if err != nil {
		return 0, err
	}
	if _, err := os.Stat(root); os.IsNotExist(err) {
		return 0, nil
	}
	unlock, err := lockInbox(root)
	if err != nil {
		return 0, err
	}
	defer unlock()
	requeued := 0
	batches, err := readBatchManifests(root)
	if err != nil {
		return 0, err
	}
	for i := range batches {
		b := &batches[i]
		if b.Conversation == conversation {
			if err := closeBatch(root, b, attemptReleased); err != nil {
				return requeued, err
			}
			requeued += len(b.Members)
		}
	}
	offeredDir := filepath.Join(root, "offered")
	files, err := os.ReadDir(offeredDir)
	if os.IsNotExist(err) {
		return requeued, nil
	}
	if err != nil {
		return requeued, err
	}
	pendingDir := filepath.Join(root, "pending")
	moved := 0
	for _, f := range files {
		name := f.Name()
		if f.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		offeredPath := filepath.Join(offeredDir, name)
		e, err := readFiberMailboxEntry(offeredPath)
		if os.IsNotExist(err) || err != nil {
			continue
		}
		if e.Disposition != "" || e.DeliveredTo != conversation {
			continue
		}
		e.DeliveredTo = ""
		if err := ensureDir(pendingDir, 0700); err != nil {
			return requeued, err
		}
		pendingPath := filepath.Join(pendingDir, name)
		_, statErr := os.Stat(pendingPath)
		if statErr != nil && !os.IsNotExist(statErr) {
			return requeued, statErr
		}
		if os.IsNotExist(statErr) {
			if err := writeMailboxEntry(pendingPath, e); err != nil {
				return requeued, err
			}
			moved++
			requeued++
		}
		if err := os.Remove(offeredPath); err != nil && !os.IsNotExist(err) {
			return requeued, err
		}
	}
	if moved > 0 {
		if err := errors.Join(syncDir(pendingDir), syncDir(offeredDir)); err != nil {
			return requeued, err
		}
	}
	return requeued, nil
}
