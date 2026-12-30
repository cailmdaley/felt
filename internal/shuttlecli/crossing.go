package shuttlecli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/oklog/ulid/v2"
	"github.com/spf13/cobra"
)

// A crossing is a post or a message handed from one person's daemon to
// another's on a machine they share (Shuttle.Crossing in the daemon). It is
// the post.json a post through Git carries, with beside it what the ref name
// and the files/ tree hold there: its id, its addressee and its files. The
// daemon that receives one names its sender from the account that called, and
// asks `shuttle board receive` what to do with it.
type crossing struct {
	ID    string                 `json:"id"`
	Post  personPost             `json:"post"`
	Files []messaging.Attachment `json:"files,omitempty"`
	// To makes it a message: the uid of the recipient's fiber whose worker it
	// is for, where a post is for the person's board. Turn is what it asks of
	// that worker ("ask" or "force", else context alone) and MessageID the
	// sender's id for it, which a retry repeats.
	To        string `json:"to,omitempty"`
	Turn      string `json:"turn,omitempty"`
	MessageID string `json:"message_id,omitempty"`
}

// crossingMaxBytes bounds a crossing on the wire: a post's files, base64, and its text.
const crossingMaxBytes = 32 << 20

var crossingMessageID = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// crossingRefused is a crossing no daemon took: Code is the daemon's error
// ("no_doorway" when no host of this fleet reaches the person), empty when
// this host's daemon could not be asked.
type crossingRefused struct {
	Code, Message string
}

func (e *crossingRefused) Error() string { return e.Message }

// cross hands c to person's daemon through this host's, and returns that
// daemon's answer. Any error is a *crossingRefused: nothing was taken, or,
// for "crossing_unconfirmed", nobody said whether it was.
func (a *app) cross(person string, c crossing) (map[string]any, error) {
	payload, err := json.Marshal(map[string]any{"person": person, "envelope": c})
	if err != nil {
		return nil, &crossingRefused{Message: err.Error()}
	}
	endpoint, err := a.daemonEndpoint("/api/v1/crossing")
	if err != nil {
		return nil, &crossingRefused{Message: err.Error()}
	}
	reply, err := a.daemon().Exchange(context.Background(), endpoint, payload, 60*time.Second, maxMessageReceiptBytes)
	if err != nil {
		code := ""
		if errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, os.ErrNotExist) {
			code = "no_daemon"
		}
		return nil, &crossingRefused{Code: code, Message: err.Error()}
	}
	var answer map[string]any
	_ = json.Unmarshal(reply.Body, &answer)
	if reply.Status >= 300 || answer["crossed"] != true {
		code, _ := answer["error"].(string)
		message, _ := answer["message"].(string)
		if reason, _ := answer["reason"].(string); message == "" && reason != "" {
			message = code + ": " + reason
		}
		if message == "" {
			message = code
		}
		if message == "" {
			message = fmt.Sprintf("daemon returned %d: %s", reply.Status, reply.Text())
		}
		return nil, &crossingRefused{Code: code, Message: message}
	}
	return answer, nil
}

// otherPersonOf names the person whose fleet runs f, when that is not this
// one: f is in a shared store, its host is none of this fleet's, and its role
// names someone else who works in that store. It answers "" for a fiber of
// this fleet, and an error for one that another fleet runs under a role that
// names nobody, since no daemon can then be asked to take a message for it.
func (a *app) otherPersonOf(f *felt.Felt, block *shuttle.Block) (string, *sharedStore, error) {
	store := a.storeOf(f)
	if store == nil || store.Person == "" {
		return "", nil, nil
	}
	if own, err := a.resolveOwnHost(""); err != nil || own == block.Host {
		return "", nil, nil
	}
	remotes, err := a.resolvedRemotes()
	if err != nil {
		return "", nil, nil
	}
	for _, remote := range remotes {
		if remote.Name == block.Host {
			return "", nil, nil
		}
	}
	person := f.Role[strings.LastIndex(f.Role, "/")+1:]
	switch {
	case person == store.Person:
		return "", nil, nil
	case !store.hasPerson(person):
		return "", nil, fmt.Errorf("%s runs on %s, which is no host of this fleet, and its role %q names no person of the store whose daemon could take a message for it", f.ID, block.Host, f.Role)
	}
	return person, store, nil
}

// storeOf is the repository whose store holds f, however f was reached, or nil.
func (a *app) storeOf(f *felt.Felt) *sharedStore {
	file, err := filepath.EvalSymlinks(f.Path)
	if err != nil {
		return nil
	}
	root := workerStoreRoot(file)
	if root == "" {
		return nil
	}
	return a.storeAt(filepath.Join(root, ".felt"))
}

// messageAcross sends request to f, a fiber person's fleet runs, through the
// two daemons, and prints what became of it there. The sender's fiber goes
// along as the reply address when it is one that person can read: a fiber of
// the same store.
func (a *app) messageAcross(person string, store *sharedStore, f *felt.Felt, request messaging.Request, force bool) error {
	post := personPost{From: store.Person, Text: request.Text}
	if post.Text == "" && len(request.Attachments) > 0 {
		post.Text = "Attached files."
	}
	turn := ""
	if request.Wake {
		turn = "ask"
		if force {
			turn = "force"
		}
	}
	if own, err := a.currentWorkerFiber(); err == nil && own.UID != "" {
		if home := a.storeOf(own); home != nil && home.Repo == store.Repo {
			post.Fiber, post.ID, post.Title = own.UID, home.storeFiberID(own.Path), own.Name
		}
	}
	id, err := ulid.New(ulid.Timestamp(a.eventNow()), a.boardEntropy)
	if err != nil {
		return fmt.Errorf("generate message id: %w", err)
	}
	answer, err := a.cross(person, crossing{ID: id.String(), Post: post, Files: request.Attachments, To: f.UID, Turn: turn, MessageID: request.MessageID})
	if err != nil {
		return fmt.Errorf("message %s: %s runs %s, and their daemon did not take it from yours: %w. To leave %s a line on their board instead: shuttle post \"…\" --to %s", request.MessageID, person, f.ID, err, person, person)
	}
	a.recordBoardMessageAs("brd-"+id.String(), f.UID, request)
	receipt := &fiberReceipt{MessageID: request.MessageID, Fiber: f.ID, Status: string(messaging.StatusQueued)}
	switch status, _ := answer["status"].(string); status {
	case statusStarting, "woken", "followed_up", "delivered", "held", "queued_for_peer":
		receipt.Status = status
	}
	if receipt.Status != "queued_for_peer" && answer["queued_for_peer"] == true {
		receipt.Status = "queued_for_peer"
	}
	if receipt.Detail, _ = answer["detail"].(string); receipt.Detail == "" {
		if receipt.Status == "queued_for_peer" {
			receipt.Detail = fmt.Sprintf("queued for %s (their doorway is offline; will deliver when it comes online)", person)
		} else {
			receipt.Detail = fmt.Sprintf("not delivered; queued in %s's inbox", f.ID)
		}
	}
	return a.printFiberReceipt(receipt, request.Wake)
}

// crossedSender is how a worker's message header names another person's
// sender, so it is never read as the worker's own human.
func crossedSender(person string) string {
	return personLabel(person) + "’s agent (another person’s, not your human’s)"
}

// boardReceiveCmd takes a crossing a trusted person's daemon handed this
// one. A post is recorded on this host's board, with its files. A message is
// checked and answered as a plan: where its fiber's inbox is and the board
// record to write once the owner has it.
func (a *app) boardReceiveCmd() *cobra.Command {
	var from string
	cmd := &cobra.Command{
		Use: "receive --from <person> < crossing", Hidden: true, Args: cobra.NoArgs,
		Short: "Take a post or message another person's daemon handed over (daemon-facing)",
		RunE: func(cmd *cobra.Command, args []string) error {
			raw, err := io.ReadAll(io.LimitReader(a.env.Stdin, crossingMaxBytes+1))
			if err != nil {
				return err
			}
			if len(raw) > crossingMaxBytes {
				return fmt.Errorf("it is larger than %d MB", crossingMaxBytes>>20)
			}
			var c crossing
			if err := json.Unmarshal(raw, &c); err != nil {
				return err
			}
			id, err := ulid.ParseStrict(c.ID)
			if err != nil || id.String() != c.ID || a.postExpired(id) {
				return fmt.Errorf("its id %q is no post's of the last %d days", c.ID, int(personPostRetention.Hours()/24))
			}
			// The sender is the account that called, and what an agent's inbox
			// takes is an agent's.
			c.Post.From = from
			if c.To != "" {
				c.Post.Human = false
			}
			if err := c.Post.check("", c.To != ""); err != nil {
				return err
			}
			stores, err := a.sharedStores()
			if err != nil {
				return err
			}
			if c.To == "" {
				return a.receiveCrossedPost(stores, id, &c.Post, c.Files)
			}
			return a.planCrossedMessage(stores, id, &c)
		},
	}
	cmd.Flags().StringVar(&from, "from", "", "The person whose daemon handed it over")
	_ = cmd.MarkFlagRequired("from")
	return cmd
}

// receiveCrossedPost records a post on this host's board, as one through Git
// is, in the store it was posted from: the one shared with its sender that
// holds the fiber it names, else the first shared with them.
func (a *app) receiveCrossedPost(stores []sharedStore, id ulid.ULID, post *personPost, attached []messaging.Attachment) error {
	var store *sharedStore
	for i := range stores {
		if stores[i].Person == post.From || !stores[i].hasPerson(post.From) {
			continue
		}
		if store == nil {
			store = &stores[i]
		}
		if post.ID != "" {
			if _, err := felt.NewStorage(filepath.Dir(stores[i].Felt)).FindMetadataInScope("", post.ID); err == nil {
				store = &stores[i]
				break
			}
		}
	}
	if store == nil {
		return fmt.Errorf("no store on this host is shared with %s", post.From)
	}
	files := make([]postFile, len(attached))
	for i, file := range attached {
		files[i] = postFile{Name: file.Name, Size: int64(len(file.Data)), Read: func() ([]byte, error) { return file.Data, nil }}
	}
	recorded, err := a.recordReceivedPost(store, id, post, files)
	if err != nil {
		return err
	}
	return json.NewEncoder(a.env.Stdout).Encode(map[string]any{"id": "brd-" + id.String(), "recorded": recorded})
}

// planCrossedMessage checks a message to one of this fleet's fibers and says
// how to deliver it. Another person's agent may address only a fiber of a
// store they share with this checkout's person.
func (a *app) planCrossedMessage(stores []sharedStore, id ulid.ULID, c *crossing) error {
	post := &c.Post
	switch {
	case !isSessionULID(c.To):
		return fmt.Errorf("it is for %q, which is no fiber's uid", c.To)
	case c.Turn != "" && c.Turn != "ask" && c.Turn != "force":
		return fmt.Errorf("it asks for the turn %q", c.Turn)
	case c.MessageID != "" && !crossingMessageID.MatchString(c.MessageID):
		return fmt.Errorf("its message id is %q", c.MessageID)
	case len(post.Text) > 64<<10:
		return fmt.Errorf("its text exceeds 65536 bytes")
	}
	f, store, err := a.crossableFiber(stores, c.To, post.From)
	if err != nil {
		return err
	}
	// A reply address is the sender's own fiber in the same store, or none.
	if reply, home, err := a.crossableFiber(stores, post.Fiber, post.From); err != nil || home.Repo != store.Repo || reply.Role[strings.LastIndex(reply.Role, "/")+1:] != post.From {
		post.Fiber, post.ID, post.Title = "", "", ""
	}
	block, ok, err := shuttle.BlockOf(f)
	if err != nil || !ok || block.Host == "" {
		return fmt.Errorf("fiber %s has no shuttle.host, so no machine holds its inbox", f.ID)
	}
	fiberID := post.ID
	if fiberID != "" {
		fiberID = path.Join(store.Mount, fiberID)
	}
	messageID := c.MessageID
	if messageID == "" {
		messageID = id.String()
	}
	return json.NewEncoder(a.env.Stdout).Encode(map[string]any{
		"deliver": map[string]any{
			"fiber":      f.UID,
			"host":       block.Host,
			"from":       crossedSender(post.From),
			"reply_to":   nullable(post.Fiber),
			"message_id": "cross-" + post.From + "-" + messageID,
			"turn":       nullable(c.Turn),
			"text":       post.Text,
		},
		"record": boardRecord{
			ID: "brd-" + id.String(), Kind: "message", Fiber: f.UID, Text: post.Text, Wake: c.Turn != "",
			By: &boardParty{Person: post.From, Label: personLabel(post.From) + "’s agent", Fiber: post.Fiber, ID: fiberID, Name: post.Title},
			To: &boardParty{Fiber: f.UID},
		},
	})
}

// crossableFiber is the fiber person's agents may address by uid on this
// host: the only one with that uid in this host's stores, in a store shared
// with them. The doorway asks before it routes a message and the host that
// owns the fiber asks again before its inbox takes it, since the two may hold
// different stores.
func (a *app) crossableFiber(stores []sharedStore, uid, person string) (*felt.Felt, *sharedStore, error) {
	refusal := fmt.Errorf("fiber %s is in no store on this host that is shared with %s", uid, person)
	if !isSessionULID(uid) {
		return nil, nil, refusal
	}
	lookup, err := a.lookupShuttleAddressFibers(uid)
	if err != nil {
		return nil, nil, err
	}
	if lookup.refused() || len(lookup.Fibers) != 1 || lookup.Fibers[0].UID != uid {
		return nil, nil, refusal
	}
	f := lookup.Fibers[0]
	if home := a.storeOf(f); home != nil {
		for i := range stores {
			if stores[i].Repo == home.Repo && stores[i].Person != person && stores[i].hasPerson(person) {
				return f, &stores[i], nil
			}
		}
	}
	return nil, nil, refusal
}

// boardAdmitsCmd answers whether a person's agents may address a fiber of
// this host, for the daemon that owns the fiber.
func (a *app) boardAdmitsCmd() *cobra.Command {
	var from string
	cmd := &cobra.Command{
		Use: "admits --from <person> <fiber-uid>", Hidden: true, Args: cobra.ExactArgs(1),
		Short: "Say whether another person's agents may message a fiber here (daemon-facing)",
		RunE: func(cmd *cobra.Command, args []string) error {
			stores, err := a.sharedStores()
			if err != nil {
				return err
			}
			_, _, err = a.crossableFiber(stores, args[0], from)
			return err
		},
	}
	cmd.Flags().StringVar(&from, "from", "", "The person whose daemon handed the message over")
	_ = cmd.MarkFlagRequired("from")
	return cmd
}

// nullable is s, or JSON null for the empty string.
func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}
