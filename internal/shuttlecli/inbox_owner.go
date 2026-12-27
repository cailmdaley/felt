package shuttlecli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// rawInboxKey reports whether ref is a host-local inbox key (a fiber's
// fiber:<uid> key or, for a fiber without a uid, its store path and id, a
// session address, or the routing inbox) rather than a fiber reference.
func rawInboxKey(ref string) bool {
	return strings.HasPrefix(ref, messaging.FiberKeyPrefix) || strings.HasPrefix(ref, "/") || strings.HasPrefix(ref, "shuttle://") || ref == "threads"
}

// inboxFiber resolves the reference an inbox verb or a delayed send names:
// nil for a raw inbox key, which this host reads itself, else the one fiber
// it names, or an error saying it names none.
func (a *app) inboxFiber(ref string) (*felt.Felt, *shuttle.Block, error) {
	if rawInboxKey(ref) {
		return nil, nil, nil
	}
	return a.lookupFiber(ref)
}

// listInbox lists a fiber's pending entries from its owner, or a raw key's
// from this host; scheduled keeps only those with a delivery time.
func (a *app) listInbox(ref string, scheduled bool) ([]messaging.PendingEntry, error) {
	f, block, err := a.inboxFiber(ref)
	if err != nil {
		return nil, err
	}
	var entries []messaging.PendingEntry
	if f == nil {
		entries, err = messaging.PendingEntries(a.env, ref)
	} else {
		entries, err = a.ownerInbox(f, block, "list", "")
	}
	if !scheduled {
		return entries, err
	}
	out := []messaging.PendingEntry{}
	for _, e := range entries {
		if e.NotBefore != "" {
			out = append(out, e)
		}
	}
	return out, err
}

// cancelInbox cancels a pending entry on a fiber's owner, or under a raw key
// on this host.
func (a *app) cancelInbox(ref, id string) error {
	f, block, err := a.inboxFiber(ref)
	if err != nil {
		return err
	}
	if f == nil {
		return messaging.CancelPending(a.env, ref, id)
	}
	_, err = a.ownerInbox(f, block, "cancel", id)
	return err
}

// ownerInbox asks fiber f's owner, through the local daemon, to list or
// cancel in its inbox.
func (a *app) ownerInbox(f *felt.Felt, block *shuttle.Block, action, id string) ([]messaging.PendingEntry, error) {
	uid := f.UID
	if uid == "" {
		uid = f.ID
	}
	payload, _ := json.Marshal(map[string]string{"fiber_id": uid, "origin": block.Host, "action": action, "message_id": id})
	endpoint, err := a.daemonEndpoint("/api/v1/inbox")
	if err != nil {
		return nil, err
	}
	reply, err := a.daemon().Exchange(context.Background(), endpoint, payload, 15*time.Second, 1<<20)
	if err != nil {
		return nil, fmt.Errorf("owner %s unreachable: %w", block.Host, errors.Unwrap(err))
	}
	if reply.ReadErr != nil {
		return nil, reply.ReadErr
	}
	if reply.Status >= 300 {
		return nil, fmt.Errorf("owner %s inbox: %s", block.Host, reply.Text())
	}
	var answer struct {
		Entries []messaging.PendingEntry `json:"entries"`
	}
	err = json.Unmarshal(reply.Body, &answer)
	return answer.Entries, err
}

// heldForwardEntry is one message held on the local daemon for an unreachable
// owning host, returned by `POST /api/v1/inbox` with `action: "held"`.
type heldForwardEntry struct {
	MessageID     string `json:"message_id"`
	Origin        string `json:"origin"`
	FiberID       string `json:"fiber_id"`
	From          string `json:"from"`
	Text          string `json:"text"`
	HeldAt        string `json:"held_at"`
	Attempts      int    `json:"attempts"`
	LastAttemptAt string `json:"last_attempt_at"`
	LastError     string `json:"last_error"`
}

// listHeldInbox asks the local daemon for messages held for sleeping/unreachable
// hosts, optionally filtered by host name or fiber reference.
func (a *app) listHeldInbox(filter string) ([]heldForwardEntry, error) {
	payload, _ := json.Marshal(map[string]string{"action": "held"})
	endpoint, err := a.daemonEndpoint("/api/v1/inbox")
	if err != nil {
		return nil, err
	}
	reply, err := a.daemon().Exchange(context.Background(), endpoint, payload, 15*time.Second, 1<<20)
	if err != nil {
		return nil, fmt.Errorf("daemon unreachable: %w", errors.Unwrap(err))
	}
	if reply.ReadErr != nil {
		return nil, reply.ReadErr
	}
	if reply.Status >= 300 {
		return nil, fmt.Errorf("held inbox: %s", reply.Text())
	}
	var answer struct {
		Entries []heldForwardEntry `json:"entries"`
	}
	if err := json.Unmarshal(reply.Body, &answer); err != nil {
		return nil, err
	}
	if filter == "" {
		return answer.Entries, nil
	}
	var matchID, matchUID string
	if f, _, err := a.lookupFiber(filter); err == nil && f != nil {
		matchID, matchUID = f.ID, f.UID
	}
	out := []heldForwardEntry{}
	for _, e := range answer.Entries {
		if e.Origin == filter || e.FiberID == filter ||
			(matchID != "" && e.FiberID == matchID) ||
			(matchUID != "" && e.FiberID == matchUID) {
			out = append(out, e)
		}
	}
	return out, nil
}

// cancelHeldInbox cancels a message held on the local daemon for a sleeping host.
func (a *app) cancelHeldInbox(id string) error {
	payload, _ := json.Marshal(map[string]string{"action": "cancel_held", "message_id": id})
	endpoint, err := a.daemonEndpoint("/api/v1/inbox")
	if err != nil {
		return err
	}
	reply, err := a.daemon().Exchange(context.Background(), endpoint, payload, 15*time.Second, 1<<20)
	if err != nil {
		return fmt.Errorf("daemon unreachable: %w", errors.Unwrap(err))
	}
	if reply.ReadErr != nil {
		return reply.ReadErr
	}
	if reply.Status >= 300 {
		return fmt.Errorf("cancel held %s: %s", id, reply.Text())
	}
	return nil
}
