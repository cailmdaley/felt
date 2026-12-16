package shuttlecli

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/harness"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/spf13/cobra"
)

// sessionsDiscoveryOptions are the live-discovery flags of shuttle sessions.
type sessionsDiscoveryOptions struct {
	local   bool
	host    string
	harness string
	since   string
}

// messageOptions are the flags of shuttle message.
type messageOptions struct {
	local       bool
	file        string
	wake        bool
	contextOnly bool
	from        string
	id          string
	requestJSON bool
	recorded    bool
	attachments []string
	notifyIdle  bool
	notifyWake  bool
	fresh       bool
}

const maxMessageReceiptBytes = 512 << 10

type messageRequestReceipt struct {
	messaging.Receipt
	FeltErrorCode       string `json:"_felt_error_code,omitempty"`
	FeltReceiptProduced bool   `json:"_felt_receipt_produced"`
}

func (a *app) runShuttleSessionDiscovery(ctx context.Context, o *sessionsDiscoveryOptions) error {
	var (
		directory messaging.Directory
		err       error
	)
	if o.local {
		host, hostErr := a.resolveOwnHost("")
		if hostErr != nil {
			return hostErr
		}
		directory = messaging.Discover(ctx, a.env, host)
	} else {
		directory, err = a.fetchPeerDirectory(o.host, o.harness)
	}
	if err != nil {
		return fmt.Errorf("discovering sessions: %w", err)
	}
	directory = filterPeerDirectory(directory, o.host, o.harness)
	if a.json {
		return a.outputJSON(directory)
	}
	a.printPeerDirectory(directory)
	return nil
}

// fetchPeerDirectory reads the daemon's fleet-wide peer directory, narrowed
// to one host or harness when either is given.
func (a *app) fetchPeerDirectory(host, kind string) (messaging.Directory, error) {
	endpoint, err := a.daemonEndpoint("/api/v1/peers")
	if err != nil {
		return messaging.Directory{}, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return messaging.Directory{}, err
	}
	q := u.Query()
	if host != "" {
		q.Set("host", host)
	}
	if kind != "" {
		q.Set("harness", harness.Normalize(strings.TrimSpace(kind)))
	}
	u.RawQuery = q.Encode()
	return getDaemonJSON[messaging.Directory](a, u.String(), "parsing peer directory")
}

func filterPeerDirectory(directory messaging.Directory, host, kind string) messaging.Directory {
	host = strings.TrimSpace(host)
	kind = harness.Normalize(strings.TrimSpace(kind))
	filtered := directory.Sessions[:0]
	for _, session := range directory.Sessions {
		if host != "" && session.Host != host {
			continue
		}
		if kind != "" && harness.Normalize(session.Harness) != kind {
			continue
		}
		filtered = append(filtered, session)
	}
	directory.Sessions = filtered
	if host != "" || kind != "" {
		gaps := directory.Gaps[:0]
		for _, gap := range directory.Gaps {
			if host != "" && gap.Host != host {
				continue
			}
			if kind != "" && gap.Harness != "" && gap.Harness != "*" && harness.Normalize(gap.Harness) != kind {
				continue
			}
			gaps = append(gaps, gap)
		}
		directory.Gaps = gaps
	}
	sort.Slice(directory.Sessions, func(i, j int) bool {
		return directory.Sessions[i].Address < directory.Sessions[j].Address
	})
	return directory
}

func (a *app) printPeerDirectory(directory messaging.Directory) {
	for _, session := range directory.Sessions {
		detail := session.Title
		if detail == "" {
			detail = session.Fiber
		}
		if detail == "" {
			detail = session.CWD
		}
		fmt.Fprintf(a.env.Stdout, "%s\t%s\t%s\n", session.Address, session.State, detail)
	}
	for _, gap := range directory.Gaps {
		fmt.Fprintln(a.env.Stderr, gapWarning(gap))
	}
}

// gapWarning says which sessions a directory could not list. A gap naming a
// harness came back from a host that answered, so it never reads as the host
// being down; a gap without one is the host itself not answering in time.
func gapWarning(gap messaging.Gap) string {
	if gap.Harness == "" {
		return fmt.Sprintf("warning: %s sessions not listed: %s", gap.Host, gap.Error)
	}
	return fmt.Sprintf("warning: %s/%s sessions not listed (the host answered): %s", gap.Host, gap.Harness, gap.Error)
}

func (a *app) shuttleMessageCmd() *cobra.Command { return a.messageCmd(&messageOptions{}) }

// messageCmd is shuttle message with its flags bound into messageOpts.
func (a *app) messageCmd(messageOpts *messageOptions) *cobra.Command {
	var delay, at string
	shuttleMessageCmd := &cobra.Command{
		Use:   "message <address|session-id|fiber> [text|-]",
		Short: "Send a message and files to a session or fiber",
		Long: `Resolves a shuttle:// address, a unique native session ID, or a fiber,
then routes text (and --attach files) through the local daemon to the owning host.
The text is the second argument, '-' for stdin, or
--file; it is capped at 64 KiB. At least one of text, --file, or --attach is required.

By default a session receives the message on its native wake path. A busy Claude
session's native inbox queues it: the running turn takes it in at its next model
call, or it runs as the next turn. Claude's approval policy still applies, and a
refusal or a held message answers the sender.

Every turn re-reads the recipient's whole context, and once its prompt cache is
cold that read is uncached. An ordinary send to a Claude session whose cache is
cold and whose context is at least 250k tokens is therefore held as context,
read on the recipient's next turn, and the receipt says what a wake would cost.
Choose deliberately:
  --context-only (or --wake=false) never starts a turn: for anything the
    recipient need not act on now;
  --fresh starts a new session on the fiber with the text, replacing its live
    worker; the new session is told where the previous conversation is;
  --wake forces a native wake immediately, whatever it costs.

Schedule a fiber message with --in 8h (Go durations plus d for days) or --at
(RFC 3339, sender-local YYYY-MM-DD HH:MM, or next local HH:MM). With only text,
a delayed send addresses your own fiber. The receipt prints the resolved local
and UTC time; retry with --message-id <id> --at <printed UTC instant>.
Delays refuse session addresses and --fresh.
List with inbox ls <fiber> --scheduled; cancel with inbox cancel <fiber> <id>.

A fiber send always uses its durable inbox; attachments become retained file references. The receipt says
what became of this message: woken, followed_up in a turn, delivered (as context,
or before a retry), held as context for cost, starting, queued or scheduled.
A message held for cost and still unread after an hour is escalated: a fresh
session when the launch gate allows, else the existing worker is woken.
--notify-when-idle subscribes when the worker takes the entry, by hook or wake;
with no text, the fiber's owner subscribes its live worker at once, and a fiber
with no live worker refuses it.
--fresh is deduplicated under the same id and obeys the launch gate; its text
is the new session's launch prompt. A refusal fails with its reason, and the
same --message-id may be sent again once that changes.
With no live worker the owner starts a session that takes it through its hook
(JSON status starting) when the fiber is armed (status active), not at rest,
not a standing schedule whose run is due, the owner's boot quarantine is
released and it has a free worker slot; otherwise the receipt is queued and its detail says
what it waits for.
Neither starting nor queued is delivered.
Retrying with the same --message-id queues identical content once; conflicting
fiber-inbox content is rejected through /deliver with HTTP 422.
A fiber with no shuttle: block is refused.

Prints
"sending <message-id> to <resolved address>" to stderr before delivery, then prints the
receipt status and message id. If interrupted, retry with the printed id using
--message-id <id>. Exit 0 means accepted, submitted, queued, context_added, woken, followed_up,
delivered, held, starting or scheduled;
exit 1 means rejected, unknown, or another command error.`,
		Args: func(cmd *cobra.Command, args []string) error {
			if messageOpts.recorded && !messageOpts.local {
				return fmt.Errorf("--recorded requires --local")
			}
			if messageOpts.requestJSON {
				if !messageOpts.local {
					return fmt.Errorf("--request-json requires --local")
				}
				if len(args) != 0 || messageOpts.file != "" || cmd.Flags().Changed("wake") || cmd.Flags().Changed("context-only") || messageOpts.from != "" || messageOpts.id != "" || len(messageOpts.attachments) != 0 {
					return fmt.Errorf("--request-json cannot be combined with positional text, --file, --attach, --wake, --context-only, --from, or --message-id")
				}
				return nil
			}
			if len(args) < 1 || len(args) > 2 {
				return fmt.Errorf("expected an address and text, '-' for stdin, or --file <path>")
			}
			if messageOpts.notifyWake && !messageOpts.notifyIdle {
				return fmt.Errorf("--notify-wake requires --notify-when-idle")
			}
			if cmd.Flags().Changed("in") || cmd.Flags().Changed("at") {
				if delay == "" && at == "" {
					return fmt.Errorf("--in and --at need a time")
				}
				if delay != "" && at != "" {
					return fmt.Errorf("--in and --at are mutually exclusive")
				}
				if messageOpts.fresh {
					return fmt.Errorf("--fresh cannot be combined with a delay")
				}
				if messageOpts.local {
					return fmt.Errorf("a delayed message goes to a fiber through its owner")
				}
				// One argument with no other body is text for the sender's own fiber.
				if len(args) == 1 && messageOpts.file == "" && len(messageOpts.attachments) == 0 {
					if messageOpts.notifyIdle {
						return fmt.Errorf("a delayed message needs text, --file or --attach")
					}
					return nil
				}
			}
			if messageOpts.file == "" && len(args) != 2 && len(messageOpts.attachments) == 0 && !messageOpts.notifyIdle {
				return fmt.Errorf("expected text, '-' for stdin, --file <path>, or --attach <path>")
			}
			if messageOpts.file != "" && len(args) == 2 {
				return fmt.Errorf("text and --file are mutually exclusive")
			}
			if messageOpts.fresh && (messageOpts.contextOnly || cmd.Flags().Changed("wake") || messageOpts.notifyIdle || len(messageOpts.attachments) != 0 || messageOpts.local) {
				return fmt.Errorf("--fresh starts a new session with the text; it cannot be combined with --wake, --context-only, --notify-when-idle, --attach or --local")
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			delayed := delay != "" || at != ""
			if delayed && len(args) == 1 && messageOpts.file == "" && len(messageOpts.attachments) == 0 {
				f, err := a.currentWorkerFiber()
				if err != nil || f == nil {
					return fmt.Errorf("no fiber belongs to this session; give a fiber address explicitly")
				}
				args = []string{f.ID, args[0]}
			}
			request, err := a.buildMessageRequest(cmd.InOrStdin(), args, messageOpts)
			if err != nil {
				return err
			}
			// A fiber another person's fleet runs is reached through the two
			// daemons, which carry a message as it is and nothing else.
			if !messageOpts.requestJSON && !messageOpts.local {
				if f, block := a.messageFiber(request.Address); f != nil {
					person, store, err := a.otherPersonOf(f, block)
					if err != nil {
						return err
					}
					if person != "" {
						if delayed || messageOpts.fresh || request.NotifyWhenIdle {
							return fmt.Errorf("%s runs %s: a message to another person's fiber goes as it is, without --in, --at, --fresh or --notify-when-idle", person, f.ID)
						}
						return a.messageAcross(person, store, f, request, request.Wake && cmd.Flags().Changed("wake"))
					}
				}
			}
			if delayed {
				f, block, err := a.inboxFiber(request.Address)
				if err == nil && f == nil {
					err = fmt.Errorf("%s is not a fiber", request.Address)
				}
				if err != nil {
					return fmt.Errorf("a delayed message goes to a fiber: %w", err)
				}
				resolved, err := resolveMessageTime(delay, at, time.Now(), time.Local)
				if err != nil {
					return err
				}
				instant := resolved.Format(time.RFC3339Nano)
				receipt, err := a.queueInFiber(f, block, request, request.Wake && cmd.Flags().Changed("wake"), instant)
				if err != nil {
					return err
				}
				return a.printFiberReceipt(receipt, request.Wake)
			}
			if messageOpts.fresh {
				if err := a.messageFresh(request); err != nil {
					return err
				}
				a.recordBoardMessage(args[0], request)
				return nil
			}
			notifyOnly := request.NotifyWhenIdle && request.Text == "" && len(request.Attachments) == 0
			var fiber *felt.Felt
			var block *shuttle.Block
			if !messageOpts.requestJSON && !messageOpts.local {
				fiber, block = a.messageFiber(request.Address)
			}
			if fiber != nil && !notifyOnly {
				queued, err := a.queueInFiber(fiber, block, request, request.Wake && cmd.Flags().Changed("wake"), "")
				if err != nil {
					return err
				}
				if request.NotifyWhenIdle {
					fmt.Fprintf(a.env.Stderr, "idle subscription: recorded when the worker takes the entry\n")
				}
				a.recordBoardMessage(args[0], request)
				return a.printFiberReceipt(queued, request.Wake)
			}
			if !messageOpts.requestJSON && fiber == nil {
				request.Address, err = a.resolveMessageTarget(request.Address)
				if err != nil {
					return err
				}
				request.Address, err = a.canonicalMessageAddress(request.Address)
				if err != nil {
					return err
				}
				address, _ := messaging.ParseAddress(request.Address)
				request.ContextIfBusy = address.Harness == "claude" && request.Wake && !cmd.Flags().Changed("wake")
			}
			id := request.MessageID
			if !messageOpts.requestJSON {
				fmt.Fprintf(cmd.ErrOrStderr(), "sending %s to %s\n", id, request.Address)
			}
			var receipt messaging.Receipt
			var receiptProduced bool
			feltErrorCode := ""
			if fiber != nil {
				receipt, err = a.subscribeFiberIdle(fiber, block, request)
				if refused := (subscriptionRefused{}); errors.As(err, &refused) {
					return fmt.Errorf("message %s: %w", id, err)
				}
			} else if messageOpts.local {
				host, hostErr := a.resolveOwnHost("")
				if hostErr != nil {
					return hostErr
				}
				if messageOpts.recorded {
					receipt, err = messaging.SendRecorded(cmd.Context(), a.env, host, request)
				} else {
					receipt, err = messaging.Send(cmd.Context(), a.env, host, request)
				}
				originalDetail := receipt.Detail
				receipt = a.enrichUnavailableSession(request, receipt)
				if receipt.Detail != originalDetail && err != nil {
					err = fmt.Errorf("%s: %w", receipt.Detail, err)
				}
				if messageOpts.requestJSON && err != nil {
					feltErrorCode = messaging.ErrorCode(err)
				}
			} else {
				receipt, err = a.postMessage(request)
			}
			receiptProduced = receipt.MessageID != "" && receipt.Address == request.Address && receipt.Status != "" && receipt.Transport != ""
			if receipt.MessageID == "" {
				receipt.MessageID = id
			}
			if receipt.Address == "" {
				receipt.Address = request.Address
			}
			if receipt.Status == "" && err != nil {
				receipt.Status = messaging.StatusUnknown
				if receipt.Transport == "" {
					receipt.Transport = "daemon"
				}
				if receipt.Detail == "" {
					receipt.Detail = err.Error()
				}
			}
			if !messageOpts.local && !messageOpts.requestJSON && err == nil && (receipt.Status == messaging.StatusAccepted || receipt.Status == messaging.StatusSubmitted || receipt.Status == messaging.StatusQueued || receipt.Status == messaging.StatusContextAdded) {
				a.recordBoardMessage(args[0], request)
			}
			if messageOpts.requestJSON {
				response := messageRequestReceipt{Receipt: receipt, FeltErrorCode: feltErrorCode, FeltReceiptProduced: receiptProduced}
				if outputErr := json.NewEncoder(a.env.Stdout).Encode(response); outputErr != nil {
					return outputErr
				}
			} else if a.json {
				if outputErr := a.outputJSON(receipt); outputErr != nil {
					return outputErr
				}
			} else {
				fmt.Fprintf(a.env.Stdout, "%s %s (%s)\n", receipt.Status, receipt.Address, receipt.MessageID)
				if err == nil && strings.HasPrefix(receipt.Detail, "held as context") {
					fmt.Fprintln(a.env.Stderr, receipt.Detail)
				}
				if receipt.Idle != nil {
					fmt.Fprintf(a.env.Stderr, "idle subscription: %s", receipt.Idle.State)
					if receipt.Idle.Signal != "" {
						fmt.Fprintf(a.env.Stderr, " via %s", receipt.Idle.Signal)
					}
					fmt.Fprintf(a.env.Stderr, " — %s\n", receipt.Idle.Detail)
				}
			}
			if deliveryErr := messageReceiptError(id, receipt, err); deliveryErr != nil {
				return deliveryErr
			}
			if receipt.Idle != nil && receipt.Idle.State != messaging.IdleWatching && receipt.Status != messaging.StatusRejected {
				fmt.Fprintf(a.env.Stderr, "message delivered; idle subscription %s: %s\n", receipt.Idle.State, receipt.Idle.Detail)
			}
			return nil
		},
	}
	shuttleMessageCmd.Flags().StringVar(&delay, "in", "", "Deliver later: Go duration, plus d for days (8h, 2d)")
	shuttleMessageCmd.Flags().StringVar(&at, "at", "", "Deliver at RFC 3339, local YYYY-MM-DD HH:MM, or next HH:MM")
	shuttleMessageCmd.Flags().StringVar(&messageOpts.file, "file", "", "read message text from a file ('-' for stdin)")
	shuttleMessageCmd.Flags().StringArrayVar(&messageOpts.attachments, "attach", nil, "copy a file to the recipient's host (repeat for multiple files)")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.wake, "wake", true, "force native wake (use --wake=false for context only)")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.contextOnly, "context-only", false, "deliver context without starting or steering a model turn")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.fresh, "fresh", false, "start a new session on the fiber with the text, replacing its live worker")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.notifyIdle, "notify-when-idle", false, "get one notice (as context) when the receiver next goes idle or exits; text is optional")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.notifyWake, "notify-wake", false, "with --notify-when-idle, have the notice start a turn here")
	shuttleMessageCmd.Flags().StringVar(&messageOpts.from, "from", "", "name the sender (default: the calling session)")
	shuttleMessageCmd.Flags().StringVar(&messageOpts.id, "message-id", "", "supply an idempotency key for a safe retry")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.local, "local", false, "send through this host's native adapter without daemon routing")
	_ = shuttleMessageCmd.Flags().MarkHidden("local")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.recorded, "recorded", false, "transport an inbox-recorded publication without a message receipt")
	shuttleMessageCmd.Flags().BoolVar(&messageOpts.requestJSON, "request-json", false, "read one message request JSON frame from stdin")
	_ = shuttleMessageCmd.Flags().MarkHidden("request-json")
	return shuttleMessageCmd
}

func messageReceiptError(id string, receipt messaging.Receipt, err error) error {
	switch receipt.Status {
	case messaging.StatusAccepted, messaging.StatusSubmitted, messaging.StatusQueued, messaging.StatusContextAdded, messaging.StatusSubscribed:
		return nil
	case messaging.StatusUnknown, messaging.StatusRejected:
		if err != nil {
			return fmt.Errorf("message %s: %w", id, err)
		}
		if receipt.Detail != "" {
			return fmt.Errorf("message %s: %s: %s", id, receipt.Status, receipt.Detail)
		}
		return fmt.Errorf("message %s: %s", id, receipt.Status)
	default:
		if err != nil {
			return fmt.Errorf("message %s: %w", id, err)
		}
		return fmt.Errorf("message %s: unsupported receipt status %q", id, receipt.Status)
	}
}

func (a *app) buildMessageRequest(stdin io.Reader, args []string, o *messageOptions) (messaging.Request, error) {
	if o.requestJSON {
		return readMessageRequestFrame(stdin)
	}
	text, err := readMessageText(a.env, stdin, args, o.file)
	if err != nil {
		return messaging.Request{}, err
	}
	attachments, err := messaging.ReadAttachments(a.env, o.attachments)
	if err != nil {
		return messaging.Request{}, err
	}
	id := strings.TrimSpace(o.id)
	if id == "" {
		id, err = newMessageID()
		if err != nil {
			return messaging.Request{}, err
		}
	}
	request := messaging.Request{Address: args[0], Text: text, Wake: o.wake && !o.contextOnly, MessageID: id, Attachments: attachments, NotifyWhenIdle: o.notifyIdle, NotifyWake: o.notifyWake}
	// --from names the sender; replies and idle callbacks reach the calling session.
	caller := a.messageCaller()
	request.From = strings.TrimSpace(o.from)
	if request.From == "" {
		request.From = caller
	}
	if request.From == "" {
		request.From = messaging.UnnamedSender
	}
	if err := messaging.ValidateSender(request.From); err != nil {
		return request, err
	}
	if request.NotifyWhenIdle {
		request.NotifyAddress = caller
	}
	request.ReplyTo = a.messageReplyTarget(caller)
	if o.notifyIdle && text == "" && len(attachments) == 0 {
		request.Wake = false
	}
	return request, nil
}

func readMessageRequestFrame(reader io.Reader) (messaging.Request, error) {
	var request messaging.Request
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 4096), messaging.MaxRequestFrame)
	if !scanner.Scan() {
		if err := scanner.Err(); err != nil {
			return request, fmt.Errorf("reading message request frame (maximum %d bytes): %w", messaging.MaxRequestFrame, err)
		}
		return request, fmt.Errorf("reading message request frame: empty stdin")
	}
	decoder := json.NewDecoder(bytes.NewReader(scanner.Bytes()))
	if err := decoder.Decode(&request); err != nil {
		return request, fmt.Errorf("decoding message request frame: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return request, fmt.Errorf("decoding message request frame: trailing JSON value")
		}
		return request, fmt.Errorf("decoding message request frame: %w", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(scanner.Bytes(), &fields); err != nil {
		return request, fmt.Errorf("decoding message request frame: %w", err)
	}
	if rawWake, present := fields["wake"]; present && bytes.Equal(bytes.TrimSpace(rawWake), []byte("null")) {
		return request, fmt.Errorf("decoding message request frame: wake must be a boolean")
	} else if !present {
		request.Wake = true
	}
	if strings.TrimSpace(request.MessageID) == "" {
		return request, fmt.Errorf("decoding message request frame: message_id is required")
	}
	return request, nil
}

func readMessageText(env *sysenv.Env, stdin io.Reader, args []string, messageFile string) (string, error) {
	if messageFile != "" {
		if messageFile == "-" {
			return readMessageInput(stdin)
		}
		file, err := os.Open(env.Resolve(messageFile))
		if err != nil {
			return "", fmt.Errorf("reading message file: %w", err)
		}
		defer file.Close()
		return readMessageInput(file)
	}
	if len(args) < 2 {
		return "", nil
	}
	if args[1] == "-" {
		return readMessageInput(stdin)
	}
	return args[1], nil
}

func readMessageInput(reader io.Reader) (string, error) {
	data, err := io.ReadAll(io.LimitReader(reader, (64<<10)+1))
	if err != nil {
		return "", fmt.Errorf("reading message stdin: %w", err)
	}
	if len(data) > 64<<10 {
		return "", fmt.Errorf("message exceeds 65536 bytes")
	}
	return string(data), nil
}

func newMessageID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generating message id: %w", err)
	}
	return "msg-" + hex.EncodeToString(raw[:]), nil
}

// messageCaller is the calling session's address, or "" outside a harness. A
// sender is the nearest registered receiver even where its harness exports
// another id, since a registration is what a reply reaches.
func (a *app) messageCaller() string {
	harness, id := a.processSession()
	if id == "" {
		return ""
	}
	host, err := a.resolveOwnHost("")
	if err != nil {
		return ""
	}
	address, err := messaging.FormatAddress(host, harness, id)
	if err != nil {
		return ""
	}
	return address
}

// currentSession names the harness session this process runs in, the identity
// every lifecycle verb acts for: processSession, unless the harness it names
// exports a different id of its own. Each harness sets its own variable for its
// children, so a different id there is a nearer session of the same harness
// that registered no receiver (hooks off or untrusted), and it is the caller.
func (a *app) currentSession() (harness, id string) {
	harness, id = a.processSession()
	if exported := a.exportedSession(harness); exported != "" && exported != id {
		return harness, exported
	}
	return harness, id
}

// exportedSession is the session id the named harness exported, or "".
func (a *app) exportedSession(harness string) string {
	for _, candidate := range harnessSessionEnv {
		if candidate.harness == harness {
			if value := strings.TrimSpace(a.env.Getenv(candidate.key)); value != "" {
				return value
			}
		}
	}
	return ""
}

// processSession names the harness session this process runs in: the nearest
// live hook registration in its process ancestry, else the session id its
// harness exported.
//
// Harnesses nest, and a child inherits every parent's exported id, so the
// environment alone cannot say which harness is nearest: agy's
// ANTIGRAVITY_CONVERSATION_ID reaches a Claude or Codex process started inside
// agy. Ancestry can, wherever the nearest harness registered a receiver.
// Pi's marker (AI_AGENT=pi with PI_SESSION_ID) outranks an ancestry answer
// from another harness, since a Pi that registered no receiver, such as an
// SDK-embedded one, is invisible to ancestry; the cost is that a Codex or agy
// session started inside Pi reads as its Pi parent. Several receivers on the
// nearest process (one Codex app server for many threads), or only receivers
// beyond a nearer Codex or agy process of another harness, name no one, and
// the environment decides.
func (a *app) processSession() (harness, id string) {
	if host, err := a.resolveOwnHost(""); err == nil {
		address, err := messaging.ParseAddress(messaging.DetectProcessSender(a.env, host))
		if err == nil && (address.Harness == "pi" || !a.piMarked()) {
			return address.Harness, address.ID
		}
	}
	return a.harnessSessionFromEnv()
}

// piMarked reports Pi's own marker: Pi sets AI_AGENT=pi on its process, and
// Claude Code overwrites AI_AGENT for its children.
func (a *app) piMarked() bool {
	return strings.TrimSpace(a.env.Getenv("AI_AGENT")) == "pi" && strings.TrimSpace(a.env.Getenv("PI_SESSION_ID")) != ""
}

func (a *app) canonicalMessageAddress(raw string) (string, error) {
	address, err := messaging.ParseAddress(raw)
	if err != nil {
		return "", err
	}
	if address.Host == "local" {
		address.Host, err = a.resolveOwnHost("")
		if err != nil {
			return "", err
		}
	}
	return messaging.FormatAddress(address.Host, address.Harness, address.ID)
}

// harnessSessionEnv lists, in precedence order, the environment variables a
// harness exports with its native session id. Claude Code exports
// CLAUDE_CODE_SESSION_ID; CLAUDE_SESSION_ID is accepted for wrappers that set it.
// Pi (0.82+) exports PI_SESSION_ID to every command its bash tool runs, the
// same id its felt extension registers, so a Pi sender's reply address matches
// what `shuttle sessions` lists. The Antigravity CLI exports
// ANTIGRAVITY_CONVERSATION_ID to its commands and hooks, and every descendant
// inherits it; it is listed first because no other harness sets it, so a
// Claude or Codex process nested under agy reads as the agy session when
// ancestry names no one.
var harnessSessionEnv = []struct{ key, harness string }{
	{"ANTIGRAVITY_CONVERSATION_ID", "antigravity"},
	{"CODEX_THREAD_ID", "codex"},
	{"CLAUDE_CODE_SESSION_ID", "claude"},
	{"CLAUDE_SESSION_ID", "claude"},
	{"PI_SESSION_ID", "pi"},
}

// harnessSessionFromEnv is currentSession's fallback: the session id a harness
// exported. Pi's marker selects Pi's id over a parent's inherited one. Codex
// (checked at 0.159.1) and agy set no AI_AGENT, so a Codex session started from
// Pi's bash tool carries the same environment as Pi started from Codex, and
// selects its Pi parent's id. Pi under a Codex session (a confer worker) is the
// common nesting, so Pi wins.
func (a *app) harnessSessionFromEnv() (harness, id string) {
	if a.piMarked() {
		return "pi", strings.TrimSpace(a.env.Getenv("PI_SESSION_ID"))
	}
	for _, candidate := range harnessSessionEnv {
		if value := strings.TrimSpace(a.env.Getenv(candidate.key)); value != "" {
			return candidate.harness, value
		}
	}
	return "", ""
}

func (a *app) postMessage(request messaging.Request) (messaging.Receipt, error) {
	return a.postMessageContext(context.Background(), request)
}

func (a *app) postMessageContext(ctx context.Context, request messaging.Request) (messaging.Receipt, error) {
	var receipt messaging.Receipt
	payload, err := json.Marshal(request)
	if err != nil {
		return receipt, fmt.Errorf("encoding message: %w", err)
	}
	endpoint, err := a.daemonEndpoint("/api/v1/messages")
	if err != nil {
		return receipt, err
	}
	timeout := 52 * time.Second
	if len(request.Attachments) > 0 {
		// Attachments travel on their own route, which the daemon parses with a
		// larger body limit; each route refuses the other's payload shape, so
		// text is never accepted while its files are dropped.
		endpoint += "/files"
		timeout = 120 * time.Second
	}
	client := a.daemonHTTPClient(timeout)
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return receipt, err
	}
	httpRequest.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(httpRequest)
	if err != nil {
		return receipt, fmt.Errorf("reaching daemon at %s: %w", endpoint, err)
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxMessageReceiptBytes+1))
	if readErr != nil {
		return receipt, fmt.Errorf("reading message receipt: %w", readErr)
	}
	if len(body) > maxMessageReceiptBytes {
		return receipt, fmt.Errorf("reading message receipt: body exceeds %d bytes", maxMessageReceiptBytes)
	}
	if len(body) != 0 {
		if decodeErr := json.Unmarshal(body, &receipt); decodeErr != nil {
			return messaging.Receipt{}, fmt.Errorf("parsing message receipt: %w", decodeErr)
		}
	}
	if receipt.MessageID == "" && resp.StatusCode >= 400 {
		return messaging.Receipt{}, daemonStatusError{url: endpoint, status: resp.StatusCode, body: strings.TrimSpace(string(body))}
	}
	if receipt.MessageID != request.MessageID || receipt.Address != request.Address || receipt.Transport == "" {
		return messaging.Receipt{}, fmt.Errorf("daemon returned a mismatched or incomplete message receipt; delivery is unknown")
	}
	switch receipt.Status {
	case messaging.StatusQueued, messaging.StatusAccepted, messaging.StatusContextAdded, messaging.StatusSubmitted, messaging.StatusSubscribed, messaging.StatusUnknown, messaging.StatusRejected:
	default:
		return messaging.Receipt{}, fmt.Errorf("daemon returned an unsupported receipt status %q; delivery is unknown", receipt.Status)
	}
	if request.Wake {
		switch receipt.Status {
		case messaging.StatusContextAdded:
			return messaging.Receipt{}, fmt.Errorf("daemon returned context-only status %q for a wake request", receipt.Status)
		case messaging.StatusQueued, messaging.StatusSubmitted:
			supported := receipt.Transport == "claude-native" ||
				(request.ContextIfBusy && receipt.Status == messaging.StatusQueued && receipt.Transport == "claude-hook") ||
				(receipt.Status == messaging.StatusSubmitted && messaging.PastedTransport(receipt.Transport)) ||
				(receipt.Status == messaging.StatusQueued && receipt.Transport == "pi-native")
			if !supported {
				return messaging.Receipt{}, fmt.Errorf("daemon returned %q for a wake request from unsupported transport %q", receipt.Status, receipt.Transport)
			}
		}
	}
	if !validMessageFilesReceipt(request, receipt) {
		return messaging.Receipt{}, fmt.Errorf("daemon returned mismatched or incomplete file receipts; delivery is unknown")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return receipt, daemonStatusError{url: endpoint, status: resp.StatusCode, body: strings.TrimSpace(string(body))}
	}
	return receipt, nil
}

func validMessageFilesReceipt(request messaging.Request, receipt messaging.Receipt) bool {
	if len(receipt.Files) == 0 && (receipt.Status == messaging.StatusRejected || receipt.Status == messaging.StatusUnknown) {
		return true
	}
	if len(receipt.Files) != len(request.Attachments) {
		return false
	}
	for i, file := range receipt.Files {
		want := request.Attachments[i]
		if file.Name != want.Name || file.SHA256 != want.SHA256 || file.Size != int64(len(want.Data)) || !filepath.IsAbs(file.Path) || strings.ContainsAny(file.Path, "\x00\r\n") {
			return false
		}
	}
	return true
}
