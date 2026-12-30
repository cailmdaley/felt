package shuttlecli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// statusStarting is the receipt status of a waking message to a fiber with no
// live worker, for which the fiber's owner is starting a session. It never
// means delivered: the session takes the message through its hook.
const statusStarting = "starting"

// fiberReceipt is shuttle message's answer for a message the fiber's owner
// queued in the fiber's inbox: starting, or queued with what it waits for.
type fiberReceipt struct {
	MessageID string `json:"message_id"`
	Fiber     string `json:"fiber"`
	Origin    string `json:"origin,omitempty"`
	Status    string `json:"status"`
	Detail    string `json:"detail"`
	NotBefore string `json:"not_before,omitempty"`
}

// queueInFiber sends a message to fiber f's inbox through its owner, where
// consumption decides context, follow-up, wake or a gated launch. force
// records --wake; a notBefore instant (UTC RFC 3339) schedules it, and the
// command that retries it is printed before it is sent.
// Attachments are retained as owner-local references.
func (a *app) queueInFiber(f *felt.Felt, block *shuttle.Block, request messaging.Request, force bool, notBefore string) (*fiberReceipt, error) {
	if err := a.requireDeliveringDaemon(block.Host); err != nil {
		return nil, fmt.Errorf("message %s: %w", request.MessageID, err)
	}
	if notBefore != "" {
		fmt.Fprintf(a.env.Stderr, "scheduling %s for %s; to retry, send it again with --message-id %s --at %s\n", request.MessageID, notBefore, request.MessageID, notBefore)
	}
	fiberID := f.UID
	if fiberID == "" {
		fiberID = f.ID
	}
	turn := ""
	if request.Wake {
		turn = "ask"
		if force {
			turn = "force"
		}
	}
	if request.Text == "" && len(request.Attachments) > 0 {
		request.Text = "Attached files."
	}
	fields := map[string]any{
		"fiber_id":         fiberID,
		"origin":           block.Host,
		"address":          request.Address,
		"text":             request.Text,
		"attachments":      request.Attachments,
		"from":             request.From,
		"reply_to":         request.ReplyTo,
		"notify_address":   request.NotifyAddress,
		"notify_when_idle": request.NotifyWhenIdle,
		"notify_wake":      request.NotifyWake,
		"message_id":       request.MessageID,
		"wake":             request.Wake,
		"turn":             turn,
		"context_only":     true,
	}
	if notBefore != "" {
		fields["not_before"] = notBefore
	}
	payload, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	endpoint, err := a.daemonEndpoint("/api/v1/deliver")
	if err != nil {
		return nil, err
	}
	reply, err := a.daemon().Exchange(context.Background(), endpoint, payload, 52*time.Second, maxMessageReceiptBytes)
	if err != nil {
		return nil, fmt.Errorf("message %s: FAILED (NOT queued in %s's inbox; owner %s, reaching daemon at %s): %w", request.MessageID, f.ID, block.Host, endpoint, errors.Unwrap(err))
	}
	var answer struct {
		Queued bool   `json:"queued"`
		Status string `json:"status"`
		Origin string `json:"origin"`
		Detail string `json:"detail"`
		Error  string `json:"error"`
	}
	_ = json.Unmarshal(reply.Body, &answer)
	switch {
	case reply.Status < 300 && answer.Queued:
		receipt := &fiberReceipt{MessageID: request.MessageID, Fiber: f.ID, Origin: answer.Origin, Status: string(messaging.StatusQueued), Detail: answer.Detail}
		switch answer.Status {
		case statusStarting, "woken", "followed_up", "delivered", "held", "held_for_host", "scheduled":
			receipt.Status = answer.Status
		}
		receipt.NotBefore = notBefore
		if receipt.Detail == "" {
			if receipt.Status == "held_for_host" && receipt.Origin != "" {
				receipt.Detail = fmt.Sprintf("held for %s (unreachable); will deliver when %s returns", receipt.Origin, receipt.Origin)
			} else {
				receipt.Detail = fmt.Sprintf("not delivered; queued in %s's inbox", f.ID)
			}
		}
		return receipt, nil
	default:
		detail := answer.Error
		if detail == "" {
			detail = reply.Text()
		}
		return nil, fmt.Errorf("message %s: FAILED (NOT queued in %s's inbox; owner %s, daemon returned %d): %s", request.MessageID, f.ID, block.Host, reply.Status, detail)
	}
}

// subscriptionRefused is a notify-only subscription its owner definitely
// refused without a receipt: nothing was subscribed.
type subscriptionRefused struct{ msg string }

func (e subscriptionRefused) Error() string { return e.msg }

// subscribeFiberIdle asks fiber f's owner to subscribe the request's sender to
// one idle notice from the fiber's live worker. The answer is the
// subscription's receipt, addressed to that worker, or an unknown receipt
// when the owner did not answer the local daemon in time. A 4xx with no
// receipt, such as a fiber with no live worker, is a subscriptionRefused
// error and no receipt.
func (a *app) subscribeFiberIdle(f *felt.Felt, block *shuttle.Block, request messaging.Request) (messaging.Receipt, error) {
	fiberID := f.UID
	if fiberID == "" {
		fiberID = f.ID
	}
	payload, err := json.Marshal(map[string]any{
		"fiber_id":         fiberID,
		"origin":           block.Host,
		"from":             request.From,
		"message_id":       request.MessageID,
		"notify_address":   request.NotifyAddress,
		"notify_when_idle": true,
		"notify_wake":      request.NotifyWake,
	})
	if err != nil {
		return messaging.Receipt{}, err
	}
	endpoint, err := a.daemonEndpoint("/api/v1/deliver")
	if err != nil {
		return messaging.Receipt{}, err
	}
	reply, err := a.daemon().Exchange(context.Background(), endpoint, payload, 52*time.Second, maxMessageReceiptBytes)
	if err != nil {
		return messaging.Receipt{}, err
	}
	var receipt messaging.Receipt
	_ = json.Unmarshal(reply.Body, &receipt)
	if reply.Status >= 400 && reply.Status < 500 && receipt.Status == "" {
		var refusal struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(reply.Body, &refusal)
		detail := refusal.Error
		if detail == "" {
			detail = reply.Text()
		}
		return messaging.Receipt{}, subscriptionRefused{fmt.Sprintf("subscribing to %s's idleness: daemon returned %d: %s", f.ID, reply.Status, detail)}
	}
	if reply.Status >= 300 {
		return receipt, reply.StatusError()
	}
	if receipt.Status == "" {
		// The local daemon took the request but the owner did not answer in time.
		return messaging.Receipt{
			MessageID: request.MessageID,
			Address:   request.Address,
			Status:    messaging.StatusUnknown,
			Transport: "daemon",
			Detail:    strings.TrimSuffix(receipt.Detail, ".") + ". Retry this exact request with the same message_id",
		}, nil
	}
	return receipt, nil
}

// printFiberReceipt reports a message queued in a fiber's inbox: JSON with
// --json, else one line naming the fiber, what happens next and the message
// id a retry reuses.
func (a *app) printFiberReceipt(receipt *fiberReceipt, wake bool) error {
	if a.json {
		return a.outputJSON(receipt)
	}
	var err error
	switch {
	case receipt.Status == "scheduled":
		t, _ := time.Parse(time.RFC3339, receipt.NotBefore)
		_, err = fmt.Fprintf(a.env.Stdout, "scheduled for %s: %s (%s UTC; %s)\n", receipt.Fiber, t.Local().Format(time.RFC3339), t.UTC().Format("2006-01-02 15:04:05"), receipt.MessageID)
	case receipt.Status == "woken":
		_, err = fmt.Fprintf(a.env.Stdout, "woken %s (%s)\n", receipt.Fiber, receipt.MessageID)
	case receipt.Status == "delivered":
		_, err = fmt.Fprintf(a.env.Stdout, "delivered to %s (%s)\n", receipt.Fiber, receipt.MessageID)
	case receipt.Status == "followed_up":
		_, err = fmt.Fprintf(a.env.Stdout, "followed up in a turn on %s (%s)\n", receipt.Fiber, receipt.MessageID)
	case receipt.Status == "held_for_host":
		_, err = fmt.Fprintf(a.env.Stdout, "%s (%s; %s)\n", receipt.Detail, receipt.Fiber, receipt.MessageID)
	case receipt.Status == "queued_for_peer":
		_, err = fmt.Fprintf(a.env.Stdout, "%s (%s; %s)\n", receipt.Detail, receipt.Fiber, receipt.MessageID)
	case receipt.Status == "held":
		_, err = fmt.Fprintf(a.env.Stdout, "held as context for cost on %s; if still unread after an hour, Shuttle escalates it (fresh session, or wakes the worker) (%s)\n", receipt.Fiber, receipt.MessageID)
	case receipt.Status == statusStarting:
		_, err = fmt.Fprintf(a.env.Stdout, "starting a session on %s for it (%s)\n", receipt.Fiber, receipt.MessageID)
	case wake:
		_, err = fmt.Fprintf(a.env.Stdout, "queued for %s: %s (%s)\n", receipt.Fiber, receipt.Detail, receipt.MessageID)
	default:
		_, err = fmt.Fprintf(a.env.Stdout, "queued as context for %s (%s)\n", receipt.Fiber, receipt.MessageID)
	}
	return err
}

// messageFiber is the one Shuttle-owned fiber a message target names (its
// path, slug or uid), with its block, or nil when the target is a session
// address or id, or names no such fiber.
func (a *app) messageFiber(target string) (*felt.Felt, *shuttle.Block) {
	if sessionAddress(target) {
		return nil, nil
	}
	f, block, err := a.lookupFiber(target)
	if err != nil {
		return nil, nil
	}
	return f, block
}

func sessionAddress(target string) bool {
	return strings.HasPrefix(target, "shuttle://") || sessionUUIDPattern.MatchString(target)
}

// lookupFiber is the one Shuttle-owned fiber an id, slug or uid names, looked
// up in this host's stores and then the owners' feed, with its block. Its error
// says which of these failed: a store or feed that could not be read is not a
// fiber that does not exist.
func (a *app) lookupFiber(target string) (*felt.Felt, *shuttle.Block, error) {
	lookup, err := a.lookupShuttleAddressFibers(target)
	if err != nil {
		return nil, nil, err
	}
	if len(lookup.Fibers) == 0 && len(lookup.Ambiguous) == 0 {
		owned, err := a.ownerFeedFibers(target)
		if err != nil {
			return nil, nil, fmt.Errorf("no fiber %q in this host's stores, and its daemon's list of the fleet's fibers could not be read: %w", target, err)
		}
		if len(owned) > 0 {
			lookup = addressFiberLookup{Fibers: owned}
		}
	}
	if len(lookup.Fibers) == 1 && !lookup.refused() {
		f := lookup.Fibers[0]
		block, ok, err := shuttle.BlockOf(f)
		switch {
		case err != nil:
			return nil, nil, fmt.Errorf("reading the shuttle: block of %s: %w", f.ID, err)
		case !ok:
			return nil, nil, fmt.Errorf("fiber %s has no shuttle: block", f.ID)
		case block.Host == "":
			return nil, nil, fmt.Errorf("the shuttle: block of %s names no host", f.ID)
		}
		return f, block, nil
	}
	var names []string
	for _, f := range lookup.Fibers {
		names = append(names, f.ID)
	}
	for _, ambiguous := range lookup.Ambiguous {
		names = append(names, ambiguous.Candidates...)
	}
	if len(names) > 0 {
		return nil, nil, fmt.Errorf("%q names several fibers (%s); use a uid", target, strings.Join(names, ", "))
	}
	return nil, nil, fmt.Errorf("no fiber %q with a shuttle: block; use a fiber id, slug, uid or raw inbox key", target)
}

// messageFresh asks the target fiber's owner for a fresh session with the
// text in its launch prompt, replacing a live worker. The owner records the
// request under its id, so a repeat never starts a second session, and a
// launch it refuses (a closed or resting fiber, the boot quarantine) answers
// with its reason; the same id may be sent again once that changes.
func (a *app) messageFresh(request messaging.Request) error {
	if sessionAddress(request.Address) {
		return fmt.Errorf("--fresh needs a fiber with a shuttle: block; %q is a session", request.Address)
	}
	f, block, err := a.lookupFiber(request.Address)
	if err != nil {
		return fmt.Errorf("--fresh needs a fiber with a shuttle: block: %w", err)
	}
	fiberID := f.UID
	if fiberID == "" {
		fiberID = f.ID
	}
	payload, err := json.Marshal(map[string]any{
		"fiber_id":    fiberID,
		"origin":      block.Host,
		"text":        request.Text,
		"from":        request.From,
		"message_id":  request.MessageID,
		"resume_mode": "fresh",
	})
	if err != nil {
		return err
	}
	endpoint, err := a.daemonEndpoint("/api/v1/deliver")
	if err != nil {
		return err
	}
	reply, err := a.daemon().Exchange(context.Background(), endpoint, payload, 52*time.Second, maxMessageReceiptBytes)
	if err != nil {
		return fmt.Errorf("message %s: FAILED (fresh session NOT started on %s; owner %s, reaching daemon at %s): %w", request.MessageID, f.ID, block.Host, endpoint, errors.Unwrap(err))
	}
	var answer struct {
		Delivered *bool  `json:"delivered"`
		Error     string `json:"error"`
		Detail    string `json:"detail"`
	}
	_ = json.Unmarshal(reply.Body, &answer)
	if reply.Status == http.StatusAccepted && answer.Delivered == nil {
		// The owner took the request without confirming the launch. The same
		// id sent again never starts a second session.
		_, err = fmt.Fprintf(a.env.Stdout, "fresh session requested on %s, launch unconfirmed: %s (%s)\n", f.ID, answer.Detail, request.MessageID)
		return err
	}
	if reply.Status >= 300 || answer.Delivered == nil || !*answer.Delivered {
		detail := answer.Error
		if detail == "" {
			detail = answer.Detail
		}
		if detail == "" {
			detail = reply.Text()
		}
		return fmt.Errorf("message %s: FAILED (fresh session NOT started on %s; owner %s, daemon returned %d): %s", request.MessageID, f.ID, block.Host, reply.Status, detail)
	}
	if a.json {
		return a.outputJSON(map[string]string{"message_id": request.MessageID, "fiber": f.ID, "status": "started_fresh"})
	}
	_, err = fmt.Fprintf(a.env.Stdout, "started a fresh session on %s (%s)\n", f.ID, request.MessageID)
	return err
}
