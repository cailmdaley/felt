package shuttlecli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
)

// threadStates is the roster's group order; Archived is drawn only under --all.
var threadStates = []string{"Blocked", "Waiting", "Unknown", "To review", "For the human", "Working", "Held", "Armed", "Draft", "Resting", "Archived"}

// ThreadNode is one thread as the daemon's GET /api/v1/threads/*id serves it
// (Shuttle.Threads.tree/4): its board column, its roster state and its own
// threads to every depth. HostUnreachable marks an Armed thread whose host the
// daemon's fleet view cannot currently see. BlockedOn is what a resting thread
// waits for (a fiber uid or text) and Until the name it reads as.
type ThreadNode struct {
	ID              string       `json:"id"`
	UID             string       `json:"uid,omitempty"`
	Name            string       `json:"name,omitempty"`
	Person          string       `json:"person,omitempty"` // who it answers to, when not who the orchestrator does
	Host            string       `json:"host,omitempty"`
	Column          string       `json:"column"`
	State           string       `json:"state"`
	OwnerCacheState string       `json:"owner_cache_state,omitempty"`
	Stale           bool         `json:"stale,omitempty"`
	HostUnreachable bool         `json:"host_unreachable,omitempty"`
	Outcome         string       `json:"outcome,omitempty"`
	DispatchError   string       `json:"dispatch_error,omitempty"`
	Hold            string       `json:"hold,omitempty"`
	BlockedOn       string       `json:"blocked_on,omitempty"`
	Until           string       `json:"until,omitempty"`
	PendingResults  int          `json:"pending_results,omitempty"`
	Threads         []ThreadNode `json:"threads"`
}

// threadTree is the endpoint's response: the orchestrator and its threads.
// PendingResults counts what waits in the orchestrator's own mailbox while it
// has no live worker.
type threadTree struct {
	FiberID         string       `json:"fiber_id"`
	UID             string       `json:"uid,omitempty"`
	Name            string       `json:"name,omitempty"`
	FeltStore       string       `json:"felt_store,omitempty"`
	PendingResults  int          `json:"pending_results,omitempty"`
	OwnerCacheState string       `json:"owner_cache_state,omitempty"`
	Stale           bool         `json:"stale,omitempty"`
	HostUnreachable bool         `json:"host_unreachable,omitempty"`
	Threads         []ThreadNode `json:"threads"`
}

// threadRow is one thread in `shuttle threads --json`: the node with the count
// of unfinished threads below it and the count of thread results and messages
// waiting for its next worker (zero while one is live).
type threadRow struct {
	ID              string `json:"id"`
	UID             string `json:"uid,omitempty"`
	Name            string `json:"name,omitempty"`
	Person          string `json:"person,omitempty"`
	Host            string `json:"host,omitempty"`
	Column          string `json:"column"`
	State           string `json:"state"`
	OwnerCacheState string `json:"owner_cache_state,omitempty"`
	Stale           bool   `json:"stale,omitempty"`
	HostUnreachable bool   `json:"host_unreachable,omitempty"`
	Outcome         string `json:"outcome,omitempty"`
	DispatchError   string `json:"dispatch_error,omitempty"`
	Hold            string `json:"hold,omitempty"`
	BlockedOn       string `json:"blocked_on,omitempty"`
	Until           string `json:"until,omitempty"`
	Unfinished      int    `json:"unfinished"`
	PendingResults  int    `json:"pending_results"`
}

func (a *app) threadsCmd() *cobra.Command {
	var all bool
	cmd := &cobra.Command{
		Use:   "threads <fiber>",
		Short: "A constitution's threads, grouped by state",
		Long: `Lists the threads of a constitution: every constitution nested under it to full
depth, as the orchestrator's launch prompt and the board's thread view see them.
Non-archived descendants are grouped Blocked, Waiting, To review, For the human,
Working, Armed, Draft, Resting; each row gives the thread's id, state, name and
the first sentence of its outcome, and the number of unfinished threads below it.
A thread resting until something (shuttle rest --until) reads "⏸ until <name>".
Archived threads (a tempered or discarded verdict) are a count.

To review is the orchestrator's own backlog: closed threads without a verdict.
Read each against its Desired State, then temper it (shuttle close <thread>
--temper), discard it (--discard) or mark it for the human
(shuttle close <thread> --review "<why>"). For the human are the threads
so marked, waiting on the human's verdict.

Threads that answer to another person than the orchestrator does, by their
roles, stand in a group of that person's, whatever their state.

--all adds the archived threads as their own group.

The roster comes from this host's daemon (GET /api/v1/threads/<id>), which
classifies threads by the board's rules using each owner's feed. While
an owner is unreachable its threads read "last known; owner unreachable", in
the newer of the state it last served and the local Git copy's; --json carries stale and host_unreachable.
A reachable owner's incomplete cache reads Unknown with its cache state,
without claiming that the host is unreachable.
A thread is Working when its worker runs on this host or on a remote the daemon
polls fresh, and Armed when it is active with no worker running. "N waiting for its next worker" counts the
thread results and messages queued for a constitution with no live worker,
on the orchestrator's header line and on each thread this host owns; arming
it releases them. --json prints the orchestrator and its rows, each with its
board column and pending_results.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			tree, err := a.fetchThreads(a.threadsQuery(args[0]))
			if err != nil {
				return err
			}
			if root, err := felt.ProjectRoot(a.env, a.dir); err == nil {
				nameBlockers(felt.NewStorage(root), tree.Threads)
			}
			if composite, err := a.fetchComposite(); err == nil {
				a.markHeldThreads(tree.Threads, composite)
			}
			rows, archived := threadRows(tree.Threads, all)
			if a.json {
				return a.outputJSON(map[string]any{
					"owner_cache_state": tree.OwnerCacheState,
					"stale":             tree.Stale,
					"host_unreachable":  tree.HostUnreachable,
					"fiber_id":          tree.FiberID,
					"uid":               tree.UID,
					"name":              tree.Name,
					"pending_results":   tree.PendingResults,
					"threads":           rows,
					"archived":          archived,
				})
			}
			a.printThreads(tree, rows, archived, all)
			return nil
		},
	}
	cmd.Flags().BoolVar(&all, "all", false, "Also list archived threads")
	return cmd
}

// threadsQuery names the constitution to the daemon by its uid when the local
// store resolves it (felt's own resolution, partial ids included), else as given.
func (a *app) threadsQuery(query string) string {
	if f, _, err := a.shuttleResolveFiber(query, false); err == nil {
		if f.UID != "" {
			return f.UID
		}
		if canonical, err := a.canonicalFiberID(f.Path); err == nil && canonical != "" {
			return canonical
		}
		return f.ID
	}
	return query
}

func (a *app) fetchThreads(id string) (*threadTree, error) {
	segments := strings.Split(id, "/")
	for i, s := range segments {
		segments[i] = url.PathEscape(s)
	}
	endpoint, err := a.daemonEndpoint("/api/v1/threads/" + strings.Join(segments, "/"))
	if err != nil {
		return nil, err
	}
	tree, err := getDaemonJSON[threadTree](a, endpoint, "parsing daemon threads response")
	var status daemonclient.StatusError
	switch {
	case errors.As(err, &status) && status.Status == http.StatusNotFound:
		var body struct {
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(status.Body), &body) == nil && body.Error == "not_found" {
			return nil, fmt.Errorf("no constitution %s in this host's daemon cache", id)
		}
		return nil, fmt.Errorf("this host's daemon serves no thread roster; restart it on a build that has `shuttle threads` (%w)", err)
	case errors.As(err, &status) && status.Status == http.StatusServiceUnavailable:
		return nil, fmt.Errorf("the daemon cannot list threads yet (%s); retry after its first poll", status.Body)
	case daemonclient.Unreachable(err):
		return nil, fmt.Errorf("%w (start the daemon with `make start` or set SHUTTLE_DAEMON_URL)", err)
	case err != nil:
		return nil, err
	}
	return &tree, nil
}

// flattenThreads collects every descendant thread to full depth in containment
// pre-order so state grouping and archived counting cover the whole subtree.
func flattenThreads(nodes []ThreadNode) []ThreadNode {
	var flat []ThreadNode
	var walk func([]ThreadNode)
	walk = func(list []ThreadNode) {
		for _, n := range list {
			flat = append(flat, n)
			if len(n.Threads) > 0 {
				walk(n.Threads)
			}
		}
	}
	walk(nodes)
	return flat
}

// threadRows orders all descendant threads by state, Blocked first (the daemon
// serves each level in address order, which a stable sort keeps within a
// state), and counts the archived ones at every depth. A state this build does
// not name follows the named ones, so a newer daemon's rows are never dropped.
// Another person's threads follow as one group each, and under --all the
// archived come last.
func threadRows(nodes []ThreadNode, all bool) ([]threadRow, int) {
	flat := flattenThreads(nodes)
	rows := make([]threadRow, 0, len(flat))
	archived := 0
	groups := threadStates[: len(threadStates)-1 : len(threadStates)-1]
	for _, n := range flat {
		if group := threadGroup(n.Person, n.State); group != "Archived" && !slices.Contains(groups, group) {
			groups = append(groups, group)
		}
	}
	for _, group := range append(groups, "Archived") {
		for _, n := range flat {
			if threadGroup(n.Person, n.State) != group {
				continue
			}
			if group == "Archived" {
				archived++
				if !all {
					continue
				}
			}
			rows = append(rows, toThreadRow(n))
		}
	}
	return rows, archived
}

// threadGroup is the heading a thread stands under.
func threadGroup(person, state string) string {
	if person != "" && state != "Archived" {
		return person + "'s"
	}
	return state
}

func toThreadRow(n ThreadNode) threadRow {
	return threadRow{ID: n.ID, UID: n.UID, Name: n.Name, Person: n.Person, Host: n.Host, Column: n.Column, State: n.State, HostUnreachable: n.HostUnreachable, Stale: n.Stale, OwnerCacheState: n.OwnerCacheState, Outcome: n.Outcome, DispatchError: n.DispatchError, Hold: n.Hold, BlockedOn: n.BlockedOn, Until: shuttleNonEmpty(n.Until, n.BlockedOn), Unfinished: unfinishedThreads(n.Threads), PendingResults: n.PendingResults}
}

// nameBlockers names, from this host's store, what each thread waits for when
// the daemon did not.
func nameBlockers(st *felt.Storage, nodes []ThreadNode) {
	for i := range nodes {
		if nodes[i].BlockedOn != "" && nodes[i].Until == "" {
			nodes[i].Until = blockerName(st, nodes[i].BlockedOn)
		}
		nameBlockers(st, nodes[i].Threads)
	}
}

// unfinishedThreads is the board badge's count: every non-archived thread below.
func unfinishedThreads(nodes []ThreadNode) int {
	n := 0
	for _, t := range nodes {
		if t.State != "Archived" {
			n++
		}
		n += unfinishedThreads(t.Threads)
	}
	return n
}

func (a *app) printThreads(tree *threadTree, rows []threadRow, archived int, all bool) {
	out := a.env.Stdout
	header := fmt.Sprintf("%s  %s", tree.FiberID, tree.Name)
	if tree.PendingResults > 0 {
		header += fmt.Sprintf("  (%s)", waitingLabel(tree.PendingResults))
	}
	if tree.OwnerCacheState != "" {
		header += " [owner cache " + tree.OwnerCacheState + "]"
	} else if tree.HostUnreachable {
		header += " [last known; owner unreachable]"
	} else if tree.Stale {
		header += " [owner state stale]"
	}
	fmt.Fprintln(out, header)
	if len(rows) == 0 && archived == 0 {
		fmt.Fprintln(out, "\nno threads")
		return
	}
	group := ""
	for _, row := range rows {
		if next := threadGroup(row.Person, row.State); next != group {
			group = next
			fmt.Fprintf(out, "\n%s\n", group)
		}
		printThreadRow(a, row, 1)
	}
	if !all && archived > 0 {
		fmt.Fprintf(out, "\n(%d archived; --all to show)\n", archived)
	}
}

func printThreadRow(a *app, row threadRow, depth int) {
	line := fmt.Sprintf("%s%s  %s  %s", strings.Repeat("  ", depth), row.ID, row.stateLabel(), shuttleNonEmpty(row.Name, row.ID))
	if sentence := firstSentence(row.Outcome); sentence != "" {
		line += ": " + sentence
	}
	var counts []string
	if row.Unfinished > 0 {
		counts = append(counts, fmt.Sprintf("%d %s", row.Unfinished, plural(row.Unfinished, "thread", "threads")))
	}
	if row.PendingResults > 0 {
		counts = append(counts, waitingLabel(row.PendingResults))
	}
	if len(counts) > 0 {
		line += " (" + strings.Join(counts, "; ") + ")"
	}
	fmt.Fprintln(a.env.Stdout, line)
}

// stateLabel is the row's state as the launch roster writes it.
func (row threadRow) stateLabel() string {
	switch {
	case row.OwnerCacheState != "":
		return row.State + " · owner cache " + row.OwnerCacheState
	case row.Stale && row.HostUnreachable:
		return row.State + " · last known; owner unreachable"
	case row.HostUnreachable:
		return row.State + " · host unreachable"
	case row.Stale:
		return row.State + " · owner state stale"
	case row.Hold != "":
		return "Held · " + row.Hold
	case row.DispatchError != "":
		return row.State + " · " + row.DispatchError
	case row.BlockedOn != "":
		return row.State + " · ⏸ until " + row.Until
	}
	return row.State
}

// waitingLabel names what waits for a fiber's next worker, as the launch
// roster writes it (Shuttle.Threads.roster/5).
func waitingLabel(n int) string {
	return fmt.Sprintf("%d waiting for its next worker", n)
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

var sentenceEnd = regexp.MustCompile(`[.!?](\s|$)|\n`)

// firstSentence is an outcome's first sentence, capped at 120 characters, as
// the orchestrator's launch roster shows it.
func firstSentence(text string) string {
	text = strings.TrimSpace(text)
	if loc := sentenceEnd.FindStringIndex(text); loc != nil {
		end := loc[0]
		if text[end] != '\n' {
			end++
		}
		text = strings.TrimSpace(text[:end])
	}
	if runes := []rune(text); len(runes) > 120 {
		return string(runes[:119]) + "…"
	}
	return text
}

func (a *app) markHeldThreads(nodes []ThreadNode, composite *CompositeState) {
	for i := range nodes {
		n := &nodes[i]
		if n.State == "Armed" {
			if snapshot := a.ownerSnapshot(composite, n.Host); snapshot != nil {
				if held := snapshot.pending(n.ID, n.UID); held != nil {
					n.State = "Held"
					n.Hold = n.Host + ": " + held.Reason + held.since()
				}
			}
		}
		a.markHeldThreads(n.Threads, composite)
	}
}
