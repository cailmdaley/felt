package shuttlecli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oklog/ulid/v2"
	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
)

type boardParty struct {
	Fiber   string `json:"fiber,omitempty"`
	Session string `json:"session,omitempty"`
	Label   string `json:"label,omitempty"`
	// Person names someone of a shared store who reads their own fleet's board,
	// not this one: whom a post went to, or who wrote one received here. A
	// received post's writer also carries its fiber's id and name, for a board
	// whose store does not hold that fiber.
	Person string `json:"person,omitempty"`
	ID     string `json:"id,omitempty"`
	Name   string `json:"name,omitempty"`
}

type boardOption struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Default bool   `json:"default,omitempty"`
	Mode    string `json:"mode,omitempty"`
}

type boardDecision struct {
	ID        string `json:"id"`
	Choice    string `json:"choice"`
	Label     string `json:"label,omitempty"`
	Value     string `json:"value,omitempty"`
	Default   bool   `json:"default,omitempty"`
	Note      string `json:"note,omitempty"`
	Kind      string `json:"kind,omitempty"`
	Mode      string `json:"mode,omitempty"`
	Delivered bool   `json:"delivered,omitempty"`
}

type boardSkeptic struct {
	Verdict     string   `json:"verdict"`
	Holes       []string `json:"holes,omitempty"`
	Alternative string   `json:"alternative,omitempty"`
	Challenger  string   `json:"challenger,omitempty"`
	ContentHash string   `json:"content_hash,omitempty"`
}

type boardRecord struct {
	ID        string `json:"id,omitempty"`
	Type      string `json:"type,omitempty"`
	Timestamp int64  `json:"timestamp,omitempty"`
	// ReceivedAt is when another person's post reached this host; its Timestamp is when they wrote it.
	ReceivedAt int64       `json:"received_at,omitempty"`
	OriginName string      `json:"originName,omitempty"`
	Kind       string      `json:"kind"`
	By         *boardParty `json:"by,omitempty"`
	Fiber      string      `json:"fiber,omitempty"`
	To         *boardParty `json:"to,omitempty"`
	Text       string      `json:"text,omitempty"`
	Wake       bool        `json:"wake,omitempty"`
	// NoReply marks a post to the human that asks nothing back, so it never waits on them.
	NoReply bool   `json:"no_reply,omitempty"`
	Verdict string `json:"verdict,omitempty"`
	// Files are the absolute paths a post attaches, each also recorded as a sent file.
	Files []string `json:"files,omitempty"`
	// Keys are the channel keys an `ordered` record lists, in the human's order.
	Keys []string `json:"keys,omitempty"`
	// Options are structured choices offered alongside a post, question, or close.
	Options []boardOption `json:"options,omitempty"`
	// Corrects names a prior board record ID that this record corrects or supersedes.
	Corrects string `json:"corrects,omitempty"`
	// Decision carries one human decision/bend/hold/challenge on a fiber.
	Decision *boardDecision `json:"decision,omitempty"`
	// Skeptic carries an on-demand cross-family cold-read verdict for a fiber.
	Skeptic *boardSkeptic `json:"skeptic,omitempty"`
}

func parseBoardOptions(raw []string, defaultID, mode string) ([]boardOption, error) {
	mode = strings.TrimSpace(mode)
	if mode != "" && mode != "default-go" && mode != "hold" {
		return nil, fmt.Errorf("--mode must be \"default-go\" or \"hold\", got %q", mode)
	}
	if len(raw) == 0 {
		if strings.TrimSpace(defaultID) != "" {
			return nil, fmt.Errorf("--default requires at least one --option")
		}
		if mode != "" {
			return nil, fmt.Errorf("--mode requires at least one --option")
		}
		return nil, nil
	}
	seen := make(map[string]bool, len(raw))
	options := make([]boardOption, 0, len(raw))
	for _, spec := range raw {
		spec = strings.TrimSpace(spec)
		if spec == "" {
			return nil, fmt.Errorf("--option cannot be empty")
		}
		var id, label string
		if left, right, ok := strings.Cut(spec, ":"); ok {
			id = strings.TrimSpace(left)
			label = strings.TrimSpace(right)
		} else {
			label = spec
			id = optionSlug(label)
		}
		if id == "" || label == "" {
			return nil, fmt.Errorf("--option %q needs a non-empty id and label (id:Label)", spec)
		}
		if seen[id] {
			return nil, fmt.Errorf("duplicate --option id %q", id)
		}
		seen[id] = true
		options = append(options, boardOption{ID: id, Label: label, Mode: mode})
	}
	if def := strings.TrimSpace(defaultID); def != "" {
		matched := false
		for i := range options {
			if options[i].ID == def {
				options[i].Default = true
				matched = true
				break
			}
		}
		if !matched {
			return nil, fmt.Errorf("--default %q does not match any --option id", def)
		}
	}
	return options, nil
}

func optionSlug(label string) string {
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(label) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			prevDash = false
		case !prevDash && b.Len() > 0:
			b.WriteByte('-')
			prevDash = true
		}
	}
	return strings.Trim(b.String(), "-")
}

// label is the person a party names, "you" for none.
func (p *boardParty) label() string {
	if p == nil || p.Label == "" {
		return "you"
	}
	return p.Label
}

func boardText(text string) string {
	text = strings.ToValidUTF8(strings.TrimSpace(text), "�")
	if len(text) <= 2000 {
		return text
	}
	text = text[:1997]
	for !utf8.ValidString(text) {
		text = text[:len(text)-1]
	}
	return text + "…"
}

// appendBoard appends a board record to the event ledger, under its own ID
// when it has one.
func (a *app) appendBoard(record boardRecord) error {
	now := a.eventNow()
	id, err := ulid.New(ulid.Timestamp(now), a.boardEntropy)
	if err != nil {
		return fmt.Errorf("generate board id: %w", err)
	}
	if record.ID == "" {
		record.ID = "brd-" + id.String()
	}
	record.Timestamp = now.UnixMilli()
	return a.writeBoard(record)
}

// writeBoard appends a record that already has its id and time.
func (a *app) writeBoard(record boardRecord) error {
	origin, err := a.resolveOwnHost("")
	if err != nil {
		return err
	}
	record.Type, record.OriginName = "board", origin
	record.Text = boardText(record.Text)
	line, err := encodeJSONLine(record)
	if err != nil {
		return err
	}
	if len(line) > eventMaxLineBytes {
		return fmt.Errorf("board record exceeds %d bytes", eventMaxLineBytes)
	}
	sink, enabled := a.eventsSink()
	if !enabled {
		return fmt.Errorf("event recording is disabled or its state directory is missing")
	}
	return a.appendEventLine(sink, line)
}

func (a *app) boardWorkerParty() *boardParty {
	f, err := a.currentWorkerFiber()
	if err != nil || f.UID == "" {
		return nil
	}
	return &boardParty{Fiber: f.UID}
}

func isSessionActor(value string) bool {
	if _, err := messaging.ParseAddress(value); err == nil {
		return true
	}
	if sessionUUIDPattern.MatchString(value) {
		return true
	}
	if prefix, rest, ok := strings.Cut(value, ":"); ok && rest != "" {
		switch strings.ToLower(prefix) {
		case "claude", "codex", "pi", "agy":
			return true
		}
	}
	return false
}

// boardLifecycleActorParty attributes a lifecycle board record to its worker,
// caller-supplied actor (session or source label), daemon, or CLI so records
// never land unattributed.
func (a *app) boardLifecycleActorParty(actorFlag string) *boardParty {
	by := a.boardWorkerParty()
	if actor := a.actorSession(actorFlag); actor != "" {
		if by == nil {
			by = &boardParty{}
		}
		if actorFlag == "" || isSessionActor(actor) {
			by.Session = actor
		} else {
			by.Label = actor
		}
	}
	if by == nil {
		label := "cli"
		if a.env.Getenv("SHUTTLE_DAEMON_CALL") != "" {
			label = "daemon"
		}
		by = &boardParty{Label: label}
	}
	return by
}

func (a *app) boardMessageActor(from string) *boardParty {
	if strings.EqualFold(strings.TrimSpace(from), "human") {
		return a.humanParty()
	}
	by := &boardParty{}
	if _, err := messaging.ParseAddress(from); err != nil {
		by.Label = from
	} else {
		by.Session = from
		if target := a.messageReplyTarget(from); target != "" {
			if isSessionULID(target) {
				by.Fiber = target
			} else if lookup, err := a.lookupShuttleAddressFibers(target); err == nil && !lookup.refused() && len(lookup.Fibers) == 1 {
				by.Fiber = lookup.Fibers[0].UID
			}
		}
	}
	return by
}

func (a *app) recordBoardMessage(target string, request messaging.Request) {
	a.recordBoardMessageAs("", target, request)
}

// recordBoardMessageAs records a message under id, the one it has on another
// person's board too, or under a new one when id is empty.
func (a *app) recordBoardMessageAs(id, target string, request messaging.Request) {
	by := a.boardMessageActor(request.From)
	to := &boardParty{}
	if _, err := messaging.ParseAddress(request.Address); err == nil {
		to.Session = request.Address
	}
	if !strings.HasPrefix(target, "shuttle://") && !sessionUUIDPattern.MatchString(target) {
		if lookup, err := a.lookupShuttleAddressFibers(target); err == nil && !lookup.refused() && len(lookup.Fibers) == 1 {
			to.Fiber = lookup.Fibers[0].UID
		}
	}
	member := to.Fiber
	if member == "" {
		member = by.Fiber
	}
	if to.Fiber == "" && to.Session == "" {
		to = nil
	}
	a.recordBoard(boardRecord{ID: id, Kind: "message", By: by, Fiber: member, To: to, Text: request.Text, Wake: request.Wake})
}

func (a *app) recordBoard(record boardRecord) {
	if err := a.appendBoard(record); err != nil {
		fmt.Fprintf(a.env.Stderr, "warning: could not record family board: %v\n", err)
	}
}

type boardRow struct {
	boardRecord
	Member    string `json:"member"`
	ToMember  string `json:"to_member"`
	Actor     string `json:"actor"`
	Delivered bool   `json:"delivered"`
	Summary   string `json:"-"`
}

// foldHumanTurns replaces each unbroken stretch of the human's turns with one
// row that counts them per worker, typed or spoken alike, so the board says who
// they talked to and not what. The words stay with that worker.
func foldHumanTurns(rows []boardRow) []boardRow {
	var out []boardRow
	for i := 0; i < len(rows); {
		if rows[i].Kind != "human" {
			out = append(out, rows[i])
			i++
			continue
		}
		end := i
		for end < len(rows) && rows[end].Kind == "human" {
			end++
		}
		out = append(out, turnSummary(rows[i:end]))
		i = end
	}
	return out
}

func turnSummary(run []boardRow) boardRow {
	counts, order := map[string]int{}, []string{}
	for _, row := range run {
		if counts[row.Member] == 0 {
			order = append(order, row.Member)
		}
		counts[row.Member]++
	}
	parts := make([]string, 0, len(order))
	for _, member := range order {
		n, noun := counts[member], "messages"
		if n == 1 {
			noun = "message"
		}
		if member == "" {
			member = "someone"
		}
		parts = append(parts, fmt.Sprintf("%d %s to %s", n, noun, member))
	}
	last := run[len(run)-1]
	actor := last.Actor
	if actor == "" {
		actor = "someone"
	}
	return boardRow{boardRecord: boardRecord{ID: last.ID, Timestamp: last.Timestamp, Kind: "human"},
		Summary: actor + " sent " + strings.Join(parts, ", ")}
}

type boardFamily struct {
	RootUID string `json:"root_uid"`
	RootID  string `json:"root_id"`
	Name    string `json:"name"`
	Label   string `json:"label"`
}
type boardResponse struct {
	Family  *boardFamily `json:"family"`
	Viewer  *string      `json:"viewer"`
	Records []boardRow   `json:"records"`
	// ReachMs is how far back the board reaches (its retention).
	ReachMs int64 `json:"reach_ms"`
}

func boardSingleLine(text string) string {
	return strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(text)
}

func boardPhrase(r boardRow) string {
	actor, member := r.Actor, r.Member
	if actor == "" {
		actor = "someone"
	}
	if member == "" && r.By != nil && r.By.ID != "" {
		member = path.Base(r.By.ID) // another person's fiber this store does not hold
	}
	if member == "" {
		member = "someone"
	}
	switch r.Kind {
	case "message":
		to := r.ToMember
		if to == "" {
			to = member
		}
		return actor + " → " + to
	case "post":
		if r.By != nil && r.By.Person != "" {
			return actor + " → " + r.To.label() + " about " + member
		}
		if r.To != nil && r.To.Person != "" {
			return member + " → " + r.To.Person
		}
		return member + " posted"
	case "human":
		if r.Summary != "" {
			return r.Summary
		}
		return actor + " wrote to " + member + " at the thread"
	case "answered":
		return actor + " answered " + member + "'s question at the thread"
	case "asked":
		return member + " asked"
	case "cleared":
		return actor + " cleared " + member + "'s question"
	case "closed":
		if r.Verdict != "" {
			return member + " closed (" + r.Verdict + ")"
		}
		return member + " closed"
	case "handed_off":
		return member + " handed off"
	case "rested":
		return member + " rested"
	case "run_tempered":
		return actor + " tempered " + member + "'s run"
	case "unblocked":
		return member + " unblocked"
	case "decision":
		return actor + " decided on " + member
	case "skeptic":
		if r.Skeptic != nil && r.Skeptic.Verdict != "" {
			return member + " skeptic (" + r.Skeptic.Verdict + ")"
		}
		return member + " skeptic"
	default:
		return actor + " " + r.Kind + " " + member
	}
}

func (a *app) boardCmd() *cobra.Command {
	var since string
	var all, turns, files bool
	cmd := &cobra.Command{Use: "board [fiber]", Short: "Read the family board", Args: cobra.MaximumNArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		if files {
			if err := refuseFlags(cmd, "filters board records, and --files lists every file sent", "since", "all", "turns"); err != nil {
				return err
			}
			if len(args) == 0 {
				f, err := a.currentWorkerFiber()
				if err != nil {
					return fmt.Errorf("--files lists one fiber's sent files; name it: %w", err)
				}
				args = []string{f.ID}
			}
			return delegate(cmd, a.sentFilesListCmd(), args)
		}
		q := url.Values{"since_by": {"timestamp"}}
		if all {
			q.Set("all", "true")
		}
		if len(args) > 0 {
			q.Set("fiber", args[0])
		} else if !all {
			f, err := a.currentWorkerFiber()
			if err != nil {
				return fmt.Errorf("name a fiber to read its family board")
			}
			q.Set("fiber", f.UID)
		}
		if since != "" {
			parsed, err := parseTranscriptSince(since, a.eventNow())
			if err != nil {
				return err
			}
			at, err := time.Parse(time.RFC3339, parsed)
			if err != nil {
				return err
			}
			if now := a.eventNow(); at.After(now) {
				return fmt.Errorf("--since %s is in the future: it is now %s", since, now.Local().Format(time.RFC3339))
			}
			q.Set("since_ms", strconv.FormatInt(at.UnixMilli(), 10))
		}
		endpoint, err := a.daemonEndpoint("/api/v1/board/family")
		if err != nil {
			return err
		}
		body, err := a.getDaemon(endpoint+"?"+q.Encode(), daemonReadTimeout)
		if err != nil {
			return err
		}
		if a.json {
			_, err = a.env.Stdout.Write(body)
			return err
		}
		var response boardResponse
		if err := json.Unmarshal(body, &response); err != nil {
			return fmt.Errorf("parsing family board: %w", err)
		}
		visible := response.Records[:0]
		for _, row := range response.Records {
			if row.Kind != "dismissed" && row.Kind != "pinned" {
				visible = append(visible, row)
			}
		}
		response.Records = visible
		rows := foldHumanTurns(response.Records)
		if turns {
			rows = rows[:0]
			for _, row := range response.Records {
				if row.Kind == "human" {
					rows = append(rows, row)
				}
			}
		}
		for _, row := range rows {
			line := time.UnixMilli(row.Timestamp).Local().Format("15:04") + "  " + boardPhrase(row)
			if row.Text != "" {
				line += ": " + boardSingleLine(row.Text)
			}
			fmt.Fprintln(a.env.Stdout, line)
		}
		return nil
	}}
	cmd.Flags().StringVar(&since, "since", "", "Show records since a duration or RFC3339 timestamp")
	cmd.Flags().BoolVar(&all, "all", false, "Show records across all families")
	cmd.Flags().BoolVar(&files, "files", false, "List the files the fiber's workers sent, newest first, with their URLs")
	cmd.Flags().BoolVar(&turns, "turns", false, "Show the human's turns in full instead of counted")
	cmd.AddCommand(a.boardPullCmd(), a.boardReplyCmd(), a.boardReceiveCmd(), a.boardAdmitsCmd(), &cobra.Command{
		Use: "append", Hidden: true, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			var record boardRecord
			dec := json.NewDecoder(io.LimitReader(a.env.Stdin, 1<<20))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&record); err != nil {
				return err
			}
			var extra any
			if err := dec.Decode(&extra); err != io.EOF {
				return fmt.Errorf("expected one board record")
			}
			if record.Kind == "" {
				return fmt.Errorf("board kind is required")
			}
			return a.appendBoard(record)
		},
	})
	return cmd
}

// humanParty is the human as a board address: a label with no fiber or
// session names a person.
func (a *app) humanParty() *boardParty {
	return &boardParty{Label: a.humanLabel()}
}

// upParty addresses what f says up: to its orchestrator, or nil when nothing
// stands above it.
func (a *app) upParty(st *felt.Storage, f *felt.Felt) *boardParty {
	if parent := a.orchestratorOf(st, f); parent != nil && parent.UID != "" {
		return &boardParty{Fiber: parent.UID}
	}
	return nil
}

// upOrHuman addresses a question or a close for review: to f's orchestrator,
// who reviews it, else to the human.
func (a *app) upOrHuman(st *felt.Storage, f *felt.Felt) *boardParty {
	if up := a.upParty(st, f); up != nil {
		return up
	}
	return a.humanParty()
}

// boardAddress resolves what f's post says in --to: "human" or the human's
// name, another person of the shared store that holds f (returned with that
// store), else a fiber.
func (a *app) boardAddress(to string, st *felt.Storage, f *felt.Felt) (*boardParty, *sharedStore, error) {
	if to = strings.TrimSpace(to); to == "" {
		return nil, nil, fmt.Errorf("--to names nobody: give the human, another person of this fiber's store, or a fiber")
	}
	if strings.EqualFold(to, "human") || strings.EqualFold(to, a.humanLabel()) {
		return a.humanParty(), nil, nil
	}
	bare := !strings.Contains(to, "/")
	if bare {
		if party, store, err := a.addressPerson(to, st, f); err != nil || party != nil {
			return party, store, err
		}
	}
	target, _, _, err := a.shuttleResolveFiberRef(to, false)
	if err != nil {
		return nil, nil, fmt.Errorf("--to %q names neither the human (%s), another person of this fiber's store, nor a fiber: %w", to, a.humanLabel(), err)
	}
	// In a shared store, a person nobody's work names yet has only a desk, which reads like an office's charter and reads no post.
	if bare && st != nil && felt.PersonAt(st.Path(f.ID)) != "" && path.Base(path.Dir(target.ID)) == felt.RolesNamespace {
		return nil, nil, fmt.Errorf("--to %q names only the charter %s: no fiber here has a role <office>/%s, so nobody by that name is known; if they work in this store, 'felt sync' may bring their work in", to, target.ID, strings.ToLower(to))
	}
	if target.UID == "" {
		return nil, nil, fmt.Errorf("--to %q: fiber has no uid", to)
	}
	return &boardParty{Fiber: target.UID}, nil, nil
}

func (a *app) postCmd() *cobra.Command {
	var fiber, to, defaultOpt, mode, corrects string
	var attach, rawOptions []string
	var wake, noReply bool
	cmd := &cobra.Command{
		Use:   "post <text|->",
		Short: "Post to a family board, addressed to someone, without waking anyone",
		Long: `Records a post on the family board, readable by everyone. Its address says
whose attention it asks for: --to the human (by name, or "human"), another
person of the shared store that holds the poster's fiber (by name), or a fiber;
without --to, the poster's orchestrator (unaddressed at the top level). A
post addressed to the human waits on them until they reply or clear it, or the
poster says something newer. A post wakes no session.

A post to another person, such as "--to sam", goes to their board, where it
waits on them and not on your human. They read and answer it in their own
time. It carries the text, the poster's fiber and each --file (20 MB in all).
Their daemon takes it from yours within a second when the two share a machine
and each lists the other as trusted; otherwise it travels through the shared
store's Git remote, which must be reachable, and arrives within minutes. To
reach one of their agents, 'shuttle message' its fiber.

--wake marks a post to the human as one that should reach them soon, on their
phone, rather than in the morning's digest: a result that changes what they do
today, or a puzzle. Asks already reach them. It needs --to the human: to wake
a fiber, message it. The phone side is whatever reads the board for them, such
as a scheduled check in Claude Duet, so it arrives at that reader's next check.

--no-reply marks a post to the human that asks nothing back, such as a puzzle
from the work. It never waits on them and leaves what the fiber already has
waiting in place.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var f *felt.Felt
			var st *felt.Storage
			if fiber != "" {
				var err error
				if f, st, _, err = a.shuttleResolveFiberRef(fiber, false); err != nil {
					return err
				}
			} else {
				var err error
				if f, err = a.currentWorkerFiber(); err != nil {
					return fmt.Errorf("name a fiber with --fiber")
				}
				st = felt.NewStorage(workerStoreRoot(f.Path))
			}
			if f.UID == "" {
				return fmt.Errorf("fiber has no uid")
			}
			address := a.upParty(st, f)
			var shared *sharedStore
			if cmd.Flags().Changed("to") {
				var err error
				if address, shared, err = a.boardAddress(to, st, f); err != nil {
					return err
				}
			}
			if wake {
				if err := humanWakeError(address); err != nil {
					return err
				}
			}
			if noReply && (address == nil || address.Label == "" || address.Person != "") {
				return fmt.Errorf("--no-reply is for a post to your human: address it with --to human")
			}
			text := args[0]
			if text == "-" {
				b, err := io.ReadAll(io.LimitReader(a.env.Stdin, 1<<20))
				if err != nil {
					return err
				}
				text = string(b)
			}
			if strings.TrimSpace(text) == "" {
				return fmt.Errorf("post text is empty")
			}
			options, err := parseBoardOptions(rawOptions, defaultOpt, mode)
			if err != nil {
				return err
			}
			record := boardRecord{
				Kind:     "post",
				Fiber:    f.UID,
				By:       &boardParty{Fiber: f.UID},
				To:       address,
				Text:     text,
				Wake:     wake,
				NoReply:  noReply,
				Options:  options,
				Corrects: strings.TrimSpace(corrects),
			}
			if shared != nil {
				return a.postToPerson(shared, st, f, record, attach)
			}
			var files []string
			if len(attach) > 0 {
				var err error
				if files, err = a.sendFiles(attach, "", ""); err != nil {
					return err
				}
			}
			record.Files = files
			if err := a.appendBoard(record); err != nil {
				return err
			}
			receipt := "posted as " + f.ID
			if address != nil && address.Label != "" {
				receipt += " to " + address.Label
			} else if to != "" {
				receipt += " to " + to
			}
			if len(files) > 0 {
				receipt += fmt.Sprintf(" with %d file(s)", len(files))
			}
			fmt.Fprintln(a.env.Stdout, receipt)
			return nil
		},
	}
	cmd.Flags().StringVar(&fiber, "fiber", "", "Post as the named family member")
	cmd.Flags().StringVar(&to, "to", "", "Whose attention it asks for: the human (by name, or \"human\"), another person of the fiber's shared store (by name), or a fiber (default: the poster's orchestrator)")
	cmd.Flags().StringArrayVar(&attach, "file", nil, "Attach a file to the post (repeatable); it is also recorded as a sent file")
	cmd.Flags().BoolVar(&wake, "wake", false, "Ask for the post to reach the human now rather than in their digest (needs --to the human)")
	cmd.Flags().BoolVar(&noReply, "no-reply", false, "The post asks nothing back, so it never waits on the human (needs --to the human)")
	cmd.Flags().StringArrayVar(&rawOptions, "option", nil, "Structured choice offered with the post (id:Label, repeatable)")
	cmd.Flags().StringVar(&defaultOpt, "default", "", "Option id already running as the default choice (needs --option)")
	cmd.Flags().StringVar(&mode, "mode", "", "Decision mode for options: default-go or hold (needs --option)")
	cmd.Flags().StringVar(&corrects, "corrects", "", "Prior board record id that this post corrects or supersedes")
	return cmd
}

// postToPerson sends record to another person's board, then keeps it on this
// one. Once it is sent the post stands, so what fails here afterwards warns.
func (a *app) postToPerson(store *sharedStore, st *felt.Storage, f *felt.Felt, record boardRecord, attach []string) error {
	post := personPost{Fiber: f.UID, ID: store.storeFiberID(st.Path(f.ID)), Title: f.Name, Text: record.Text}
	id, crossed, err := a.sendPersonPost(store, record.To.Person, post, attach)
	if err != nil {
		return err
	}
	if len(attach) > 0 {
		if record.Files, err = a.sendFiles(attach, "", ""); err != nil {
			fmt.Fprintf(a.env.Stderr, "warning: the files went with the post, but are not among this fiber's sent files: %v\n", err)
		}
	}
	record.ID = id
	a.recordBoard(record)
	receipt := fmt.Sprintf("posted as %s to %s, whose board takes it up at its next pull (every few minutes)", f.ID, record.To.Person)
	if crossed {
		receipt = fmt.Sprintf("posted as %s to %s, on their board now", f.ID, record.To.Person)
	}
	if len(attach) > 0 {
		receipt += fmt.Sprintf(", with %d file(s)", len(attach))
	}
	fmt.Fprintln(a.env.Stdout, receipt)
	return nil
}

// humanWakeError says why a post addressed to address cannot ask to wake the
// human: only a post to the human can.
func humanWakeError(address *boardParty) error {
	switch {
	case address == nil:
		return fmt.Errorf("--wake asks to reach the human now: address the post to them with --to human")
	case address.Person != "":
		return fmt.Errorf("--wake reaches only your own human: %s reads posts in their own time, and anything urgent goes to them person to person", address.Person)
	case address.Fiber != "" || address.Session != "":
		return fmt.Errorf("--wake asks to reach the human now, not a fiber: to wake a fiber, use 'shuttle message'")
	}
	return nil
}
