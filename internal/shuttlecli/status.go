package shuttlecli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

// The local-read verbs — status and ps. They list in-process:
// felt.NewStorage(store).ListMetadataHavingFrontmatterFields over each store the
// daemon would poll (shuttleStores), keeping only fibers that carry a
// well-formed shuttle: facet. Liveness comes from tmux.
//
// The cross-host arm (--all / --remote, which queries the daemon's
// /api/v1/state/composite) lives in shuttle_status_cross_host.go; this is the
// local view only.

// statusOptions are the flags of shuttle status.
type statusOptions struct {
	includeOrphans bool
	all            bool
	remote         string
	closed         bool
}

// FiberStatus is one row of the status output. Origin is reserved for the
// cross-host rows the 3.3 daemon-HTTP arm adds; it is empty for every local row.
type FiberStatus struct {
	FiberID      string         `json:"fiber_id"`
	Origin       string         `json:"origin,omitempty"`
	Kind         string         `json:"kind,omitempty"`
	Agent        string         `json:"agent,omitempty"`
	State        string         `json:"state"`
	Running      bool           `json:"running"`
	Session      string         `json:"session,omitempty"`
	NextDueAt    string         `json:"next_due_at,omitempty"`
	Pulse        *shuttle.Pulse `json:"pulse,omitempty"`
	PulseRuntime *PulseEntry    `json:"pulse_runtime,omitempty"`
	LastRunAt    string         `json:"last_run_at,omitempty"`
	Stale        bool           `json:"stale,omitempty"`
	Source       string         `json:"source,omitempty"`
	ReadError    string         `json:"read_error,omitempty"`
	// AgentProblem says why the block's agent cannot launch: it names an id
	// the registry does not know. Empty when the agent resolves.
	AgentProblem string `json:"agent_problem,omitempty"`
}

// shuttleEntry is one shuttle-bearing fiber discovered by the in-process walk.
type shuttleEntry struct {
	Fiber   *felt.Felt
	FiberID string
	UID     string
	Status  string
	Path    string
	Block   *shuttle.Block
}

func (a *app) statusCmd() *cobra.Command {
	var statusOpts statusOptions
	var workers bool
	var workersHost string
	statusCmd := &cobra.Command{
		Use:   "status [fiber]",
		Short: "Status overview, or a detailed report for one fiber",
		Long: `With no argument, prints a table of every fiber with a shuttle: block in the
stores this machine dispatches (-C when set, else SHUTTLE_STORES, else the
~/.config/shuttle/stores.json registry). Local workers are observed through their
execution backend. Remote-owned state and workers come from owner daemon feeds.
--all and --remote include the owners' complete constitution inventory.
When an owner is unreachable, the newer of the state it last served and the
local Git copy is shown, marked last known;
an owner that answers not-found never falls back to that copy.

With a fiber, prints the block's key fields, any running worker, and whether
it is eligible for dispatch, naming the verb that would make it so when it is
not. Eligibility is status active and a host: the owning host's daemon
dispatches it — this one only when the host is this machine's (shuttle
host). A block without a project_dir is eligible and its worker starts in the
felt store; the verdict says so and names the verb that sets one.
The daemon's boot quarantine can still hold an eligible fiber until
'shuttle daemon release'; that is the daemon's to report.

--workers lists the live worker terminals instead, one line each with the
fiber it works on when resolvable (a capture's capture-<hex> and a resumed
session's resume-<id> have none); --host asks that host's daemon for its own.
shuttle kill <terminal> stops one.

  shuttle status                 # the table
  shuttle status <fiber>         # one fiber
  shuttle status --workers       # live worker terminals`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if workers {
				if len(args) > 0 {
					return fmt.Errorf("--workers lists every worker terminal; drop the fiber")
				}
				if err := refuseFlags(cmd, "shapes the fiber table, not the --workers list", "all", "remote", "include-orphans", "closed"); err != nil {
					return err
				}
				return delegate(cmd, a.psCmd(), nil, appendFlag(nil, workersHost != "", "--host", workersHost)...)
			}
			if workersHost != "" {
				return fmt.Errorf("--host goes with --workers")
			}
			// The single-fiber report reads one owner, so the flags that
			// shape the multi-fiber walk have nothing to act on.
			if len(args) == 1 {
				if err := refuseFlags(cmd, "applies to the status table, not to a single fiber; drop it or drop the fiber argument", "all", "remote", "include-orphans", "closed"); err != nil {
					return err
				}
				return a.runStatusOneFiber(args[0])
			}

			// Cross-host paths route through the local daemon; --remote and --all are
			// mutually exclusive (--remote NAME implies "filter to one").
			if statusOpts.all || statusOpts.remote != "" {
				if err := refuseFlags(cmd, "lists this machine's own terminals; drop --all or --remote", "include-orphans"); err != nil {
					return err
				}
				return a.runStatusCrossHost(statusOpts)
			}

			stores, err := a.shuttleStores()
			if err != nil {
				return err
			}
			entries, err := a.listShuttleFibersAcrossStores(stores)
			if err != nil {
				return fmt.Errorf("listing fibers: %w", err)
			}

			own, err := a.resolveOwnHost("")
			if err != nil {
				return err
			}
			live, err := a.liveTerminalSessions()
			if err != nil {
				return fmt.Errorf("observing worker terminals: %w", err)
			}
			owners := sessionOwnerMap(entries)
			reg := a.statusAgentRegistry()

			var ownerFeed *statusFeed
			for _, entry := range entries {
				if entry.Block.Host != "" && entry.Block.Host != own {
					ownerFeed, _ = a.fetchStatusFeed()
					if ownerFeed == nil {
						ownerFeed = &statusFeed{}
					}
					break
				}
			}
			if ownerFeed == nil {
				for _, entry := range entries {
					if entry.Block.Host == own && entry.Block.Pulse != nil {
						ownerFeed, _ = a.fetchStatusFeed()
						if ownerFeed == nil {
							ownerFeed = &statusFeed{}
						}
						break
					}
				}
			}
			rows := make([]FiberStatus, 0, len(entries))
			seenSessions := map[string]bool{}
			for _, entry := range entries {
				if entry.Block.Host != "" && entry.Block.Host != own {
					row, err := a.statusRemoteRow(entry, ownerFeed)
					if err != nil {
						return err
					}
					if row.FiberID != "" {
						rows = append(rows, row)
					}
					continue
				}
				session := resolveWorkerSessionName(entry.FiberID, entry.UID, live)
				running := session != "" && live[session] && owners[entry.UID] == entry.FiberID
				if running {
					seenSessions[session] = true
				}
				rows = append(rows, FiberStatus{
					FiberID:      entry.FiberID,
					Kind:         entry.Block.Kind,
					Agent:        entry.Block.Agent,
					State:        computeState(entry.Block, entry.Status, running),
					Running:      running,
					Session:      session,
					Pulse:        entry.Block.Pulse,
					PulseRuntime: pulseRuntimeForFiber(ownerFeed, own, entry.UID, entry.FiberID, entry.Block.Pulse),
					AgentProblem: agentProblem(reg, entry.Block),
				})
			}

			// Optionally surface live sessions not matched to any shuttle: facet.
			if statusOpts.includeOrphans {
				for session := range live {
					if !seenSessions[session] {
						rows = append(rows, FiberStatus{
							FiberID: session,
							State:   "running",
							Running: true,
							Session: session,
						})
					}
				}
			}

			sort.Slice(rows, func(i, j int) bool { return rows[i].FiberID < rows[j].FiberID })

			if a.json {
				return a.outputJSON(rows)
			}
			// A daemon-forked tmux server poisons every worker on it with macOS
			// permission prompts charged to the daemon's binary — a state whose only
			// visible symptom names nothing the human owns, so the overview says it
			// out loud. Deliberately NOT in `shuttle ps`, which is parsed.
			a.printTmuxOriginWarning()
			a.printStatusTable(rows, statusOpts.closed)
			return nil
		},
	}
	statusCmd.Flags().BoolVar(&statusOpts.closed, "closed", false,
		"Also list closed fibers (hidden from the table by default; --json always includes them)")
	statusCmd.Flags().BoolVar(&statusOpts.includeOrphans, "include-orphans", false,
		"Also list live shuttle tmux sessions with no matching shuttle: facet")
	statusCmd.Flags().BoolVar(&statusOpts.all, "all", false,
		"Show local plus all configured remotes (queries daemon /api/v1/state/composite)")
	statusCmd.Flags().StringVar(&statusOpts.remote, "remote", "",
		"Show only the named remote (queries daemon /api/v1/state/composite)")
	statusCmd.Flags().BoolVar(&workers, "workers", false, "List live worker terminals")
	statusCmd.Flags().StringVar(&workersHost, "host", "", "With --workers: that host's terminals, through its daemon")
	statusCmd.MarkFlagsMutuallyExclusive("all", "remote")
	return statusCmd
}

func (a *app) psCmd() *cobra.Command {
	var host string
	psCmd := &cobra.Command{
		Use:   "ps",
		Short: "Live worker terminals",
		Long: `Prints one line per live terminal Shuttle launched, and the fiber it works
on when resolvable. Workers with no fiber are listed too: a capture's
capture-<hex> and a resumed session's resume-<id>. shuttle kill <terminal>
stops one.

--host asks that host's daemon for its terminals instead of observing this
host's.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			live, err := a.psLiveTerminals(host)
			if err != nil {
				return err
			}
			if len(live) == 0 {
				if a.json {
					return a.outputJSON([]map[string]string{})
				}
				fmt.Fprintln(a.env.Stdout, "no live shuttle workers")
				return nil
			}

			// Best-effort owner attribution: a listing failure leaves sessions
			// unattributed rather than failing ps (the live set is the point).
			owners := map[string]string{}
			if stores, err := a.shuttleStores(); err == nil {
				if entries, err := a.listShuttleFibersAcrossStores(stores); err == nil {
					owners = sessionOwnerMap(entries)
				}
			}

			type row struct{ session, fiberID string }
			rows := make([]row, 0, len(live))
			for session := range live {
				rows = append(rows, row{session: session, fiberID: owners[fiberUIDFromTmuxSession(session)]})
			}
			sort.Slice(rows, func(i, j int) bool { return rows[i].session < rows[j].session })

			if a.json {
				out := make([]map[string]string, len(rows))
				for i, r := range rows {
					item := map[string]string{"session": r.session}
					if r.fiberID != "" {
						item["fiber_id"] = r.fiberID
					}
					out[i] = item
				}
				return a.outputJSON(out)
			}

			for _, r := range rows {
				if r.fiberID != "" {
					fmt.Fprintf(a.env.Stdout, "%-40s  %s\n", r.session, r.fiberID)
				} else {
					fmt.Fprintln(a.env.Stdout, r.session)
				}
			}
			return nil
		},
	}
	psCmd.Flags().StringVar(&host, "host", "", "List this host's worker terminals through its daemon")
	return psCmd
}

// psLiveTerminals is this host's live worker terminals as observed here, or
// those host's daemon lists when host is given.
func (a *app) psLiveTerminals(host string) (map[string]bool, error) {
	if host == "" {
		live, err := a.liveTerminalSessions()
		if err != nil {
			return nil, fmt.Errorf("observing worker terminals: %w", err)
		}
		return live, nil
	}
	endpoint, err := a.daemonEndpoint("/api/v1/terminals?origin=" + url.QueryEscape(host))
	if err != nil {
		return nil, err
	}
	body, err := a.getDaemon(endpoint, daemonRoutedPostTimeout)
	if err != nil {
		return nil, fmt.Errorf("listing worker terminals on %s: %w", host, err)
	}
	var reply struct {
		Terminals []string `json:"terminals"`
	}
	if err := json.Unmarshal(body, &reply); err != nil {
		return nil, fmt.Errorf("parsing %s's worker terminals: %w", host, err)
	}
	live := make(map[string]bool, len(reply.Terminals))
	for _, name := range reply.Terminals {
		live[name] = true
	}
	return live, nil
}

// statusAgentRegistry is the registry status checks blocks against, or nil
// when it cannot load; status then names the registry's failure once and
// flags no agent.
func (a *app) statusAgentRegistry() *shuttle.AgentRegistry {
	reg, err := shuttle.LoadAgentRegistry(a.env)
	if err != nil {
		fmt.Fprintf(a.env.Stderr, "warning: agent registry unavailable, agents unchecked: %v\n", err)
		return nil
	}
	return reg
}

// agentProblem is why a block's named agent cannot launch, or "" when it
// names none or one reg knows. The daemon resolves no other name, so a block
// flagged here fails every dispatch until `shuttle set <fiber> agent=` fixes it.
func agentProblem(reg *shuttle.AgentRegistry, block *shuttle.Block) string {
	if reg == nil || block == nil || block.Agent == "" {
		return ""
	}
	if err := reg.NotAnAgent(block.Agent); err != nil {
		return err.Error()
	}
	return ""
}

// agentLabel is a block's agent for a person: the one set, else that nobody
// set one and what ran last.
func agentLabel(agent, ran string) string {
	switch {
	case agent != "":
		return agent
	case ran != "":
		return "(not set; last ran " + ran + ")"
	}
	return "(not set)"
}

// ---- single-fiber report ---------------------------------------------------

// runStatusOneFiber prints the detailed report for one fiber: the whole block,
// then the question the report exists to answer — will the daemon dispatch this,
// and if not, what moves it. Read-only, and it never locks: a fiber can be
// inspected while a worker holds it.
func (a *app) runStatusOneFiber(query string) error {
	f, st, err := a.shuttleResolveFiber(query, false)
	if err != nil {
		return err
	}
	read, err := a.readStatusOwner(f, st != nil, nil)
	if err != nil {
		return err
	}
	f = read.Fiber
	block, ok, err := shuttle.BlockOf(f)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("fiber %s has no shuttle: block (`shuttle arm` adds one)", query)
	}

	statusNow := f.Status
	armed := statusNow == felt.StatusActive
	session, running := read.Session, read.Running
	if read.Source == "local" {
		session, running, err = a.liveWorkerSession(f)
		if err != nil {
			return err
		}
	}
	column := shuttle.Column(f, block, running, time.Now())
	until := blockerName(st, block.BlockedOn)
	problem := agentProblem(a.statusAgentRegistry(), block)
	assessment := a.dispatchAssessment(f, block, column, until)
	if armed && !running && block.Host != "" && isSessionULID(f.UID) {
		composite, _ := a.fetchComposite()
		snapshot := a.ownerSnapshot(composite, block.Host)
		if snapshot == nil {
			assessment = fmt.Sprintf("→ Armed; owner %s dispatch hold unknown (daemon unreachable or state unavailable).", block.Host)
			assessment += projectDirNote(f, block)
		} else if held := snapshot.pending(f.ID, f.UID); held != nil {
			assessment = fmt.Sprintf("→ Held on %s: %s%s.", block.Host, held.Reason, held.since())
			if strings.HasPrefix(held.Reason, "boot quarantine") {
				assessment += fmt.Sprintf(" Run `shuttle daemon release` on %s, or `shuttle dispatch %s` for this fiber.", block.Host, f.ID)
			}
		} else if snapshot.BootQuarantine {
			assessment = fmt.Sprintf("→ Armed on %s; boot quarantine is holding fresh launches. Run `shuttle daemon release` on that host, or `shuttle dispatch %s` for this fiber.", block.Host, f.ID)
		}
	}

	tapestryPath := ""
	if f.Path != "" && read.Source == "local" {
		path := filepath.Join(filepath.Dir(f.Path), felt.CompanionNames[0])
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			tapestryPath = path
		}
	}

	if a.json {
		out := map[string]any{
			"runtime_known": read.Source == "local" || read.RuntimeKnown,
			"source":        read.Source,
			"stale":         read.Stale,
			"read_error":    read.Error,
			"fiber_id":      f.ID,
			"kind":          block.Kind,
			"host":          block.Host,
			"status":        statusNow,
			"armed":         armed,
			"running":       running,
			"dispatch":      assessment,
			// The board's Desk column and the review verdict (null when none).
			"column":  column,
			"verdict": nil,
		}
		if verdict := shuttle.Verdict(f); verdict != "" {
			out["verdict"] = verdict
		}
		if block.Agent != "" {
			out["agent"] = block.Agent
		}
		if problem != "" {
			out["agent_problem"] = problem
		}
		if block.ProjectDir != "" {
			out["project_dir"] = block.ProjectDir
		}
		if block.Schedule != nil {
			out["schedule"] = map[string]string{"expr": block.Schedule.Expr, "tz": block.Schedule.TZ}
		}
		if block.Pulse != nil {
			out["pulse"] = block.Pulse
		}
		if read.PulseRuntime != nil {
			out["pulse_runtime"] = read.PulseRuntime
		}
		if running {
			out["session"] = session
		}
		if block.BlockedOn != "" {
			out["blocked_on"] = block.BlockedOn
			out["until"] = until
		}
		if tapestryPath != "" {
			out["tapestry"] = tapestryPath
		}
		return a.outputJSON(out)
	}

	fmt.Fprintf(a.env.Stdout, "shuttle: fiber %s\n\n", f.ID)
	if read.Stale {
		fmt.Fprintf(a.env.Stdout, "! last known; owner %s unreachable: %s\n\n", block.Host, read.Error)
	} else if read.Source == "owner" && !read.RuntimeKnown {
		fmt.Fprintln(a.env.Stdout, "! owner document read; worker observation unavailable")
	}
	writeBlockSummary(a.env.Stdout, block, f, armed, column)
	if block.Pulse != nil {
		fmt.Fprintf(a.env.Stdout, "  pulse:      every %s", block.Pulse.Every)
		if read.PulseRuntime != nil {
			fmt.Fprintf(a.env.Stdout, ", %s", read.PulseRuntime.State)
			if read.PulseRuntime.NextTick != nil {
				fmt.Fprintf(a.env.Stdout, ", next %s", *read.PulseRuntime.NextTick)
			}
		}
		if block.Pulse.Window != nil {
			fmt.Fprintf(a.env.Stdout, ", %s–%s %s", block.Pulse.Window.Start, block.Pulse.Window.End, block.Pulse.Window.TZ)
		}
		fmt.Fprintln(a.env.Stdout)
	}
	if problem != "" {
		fmt.Fprintf(a.env.Stdout, "  ! agent:     %s (shuttle set %s agent=<agent>)\n", problem, f.ID)
	}
	if block.BlockedOn != "" {
		fmt.Fprintf(a.env.Stdout, "  until:       %s\n", until)
	}
	if running {
		fmt.Fprintf(a.env.Stdout, "  worker:      running (tmux %s)\n", session)
	}
	if tapestryPath != "" {
		fmt.Fprintf(a.env.Stdout, "  tapestry:    %s\n", tapestryPath)
	}
	fmt.Fprintln(a.env.Stdout, "")
	fmt.Fprintln(a.env.Stdout, assessment)
	return nil
}

// dispatchAssessment renders the one line a single-fiber report is really for:
// where the board files the fiber (its Desk column, as --json reports it),
// whether it is eligible for dispatch and on which host, and the verb that
// changes the answer when it is not. A block without a project_dir dispatches
// and arms like any other, with its worker in the felt store; the line ends by
// saying so.
func (a *app) dispatchAssessment(f *felt.Felt, block *shuttle.Block, column, until string) string {
	return a.lifecycleAssessment(f, block, column, until) + projectDirNote(f, block)
}

// projectDirNote is the sentence a verdict carries for a block without a
// project_dir, else "".
func projectDirNote(f *felt.Felt, block *shuttle.Block) string {
	if strings.TrimSpace(block.ProjectDir) != "" {
		return ""
	}
	return fmt.Sprintf(" The block has no project_dir, so its worker starts in the felt store; `shuttle set %s project_dir=<dir>` sets one.", f.ID)
}

// lifecycleAssessment is dispatchAssessment's verdict from the fiber's status
// and column alone.
func (a *app) lifecycleAssessment(f *felt.Felt, block *shuttle.Block, column, until string) string {
	arm := "shuttle arm " + f.ID
	switch f.Status {
	case felt.StatusActive:
		return a.armedAssessment(f, block, column)
	case felt.StatusClosed:
		switch column {
		case "tempered", "discarded":
			return fmt.Sprintf("→ %s — reviewed and archived; daemon will NOT dispatch. Use `%s` to clear the verdict and arm it.", columnTitle(column), arm)
		case "orchestrator_review":
			return fmt.Sprintf("→ To review by its orchestrator — a closed thread without a verdict; daemon will NOT dispatch. Its orchestrator tempers it (`shuttle close %[1]s --temper`), discards it (`shuttle close %[1]s --discard`) or marks it for the human (`shuttle close %[1]s --review \"<why>\"`); `%[2]s` arms it again.", f.ID, arm)
		default:
			if block.Kind == "standing" {
				return fmt.Sprintf("→ Closed without a verdict, off its schedule; daemon will NOT dispatch. `%s` resumes the schedule from its next tick; `shuttle close %s --discard` retires it.", arm, f.ID)
			}
			return fmt.Sprintf("→ Awaiting review — closed, awaiting the human's verdict; daemon will NOT dispatch. `shuttle close %s --temper` or `--discard` records one; `%s` arms it again.", f.ID, arm)
		}
	case felt.StatusOpen:
		switch column {
		case "resting":
			if block.Kind == "standing" {
				return fmt.Sprintf("→ Schedule paused (status: open); daemon will NOT dispatch. Use `%s` to resume the schedule from its next tick.", arm)
			}
			if until != "" {
				until = " until " + until
			}
			return fmt.Sprintf("→ Resting%s — put down (status: open, horizon: stashed); daemon will NOT dispatch. Use `%s` to pick it back up and arm it.", until, arm)
		case "roles":
			return fmt.Sprintf("→ Seat at rest (role %s, status: open); daemon will NOT dispatch. Use `%s` to arm it.", block.Role, arm)
		case "in_flight":
			return fmt.Sprintf("→ In flight — a worker is running, though the fiber is not armed (status: open). Use `%s` to arm it.", arm)
		default:
			return fmt.Sprintf("→ Draft (status: open). Use `%s` to arm it.", arm)
		}
	case "":
		return fmt.Sprintf("→ Status missing — daemon will NOT dispatch. Use `%s` or set status: active in the markdown.", arm)
	default:
		return fmt.Sprintf("→ Status %q is not armed — daemon will NOT dispatch. Use `%s` to set status: active.", f.Status, arm)
	}
}

// armedAssessment is dispatchAssessment for an armed fiber: its column (in
// flight, a standing constitution resting between firings, or a standing seat
// at rest), then which daemon may dispatch it.
func (a *app) armedAssessment(f *felt.Felt, block *shuttle.Block, column string) string {
	lead := "Armed"
	switch column {
	case "resting":
		lead = "Resting between firings, armed"
	case "roles":
		lead = "Seat at rest, armed"
	}
	own, _ := a.resolveOwnHost("")
	switch {
	case !isSessionULID(f.UID):
		return fmt.Sprintf("→ %s, but the fiber has no intrinsic id, or its id is not an uppercase ULID — every daemon refuses to dispatch it (a worker's tmux session is <leaf>-<id>-shuttle). Run `felt backfill-ids` or add an `id:` (ULID) to its frontmatter.", lead)
	case block.Host == "":
		return fmt.Sprintf("→ %s, but the block has no host — no daemon will dispatch it. Reinstall it with `shuttle uninstall` then `shuttle arm`, which stamps this host.", lead)
	case block.Host != own:
		return fmt.Sprintf("→ %s; owned by host %s — eligible for dispatch on that host's daemon, not this one (%s).", lead, block.Host, own)
	default:
		return fmt.Sprintf("→ %s; eligible for dispatch on this host (%s) at the daemon's next poll, unless its boot quarantine is holding launches (`shuttle daemon release`).", lead, own)
	}
}

// columnTitle is a verdict column's name as the board titles it.
func columnTitle(column string) string {
	switch column {
	case "tempered":
		return "Tempered"
	case "discarded":
		return "Discarded"
	}
	return column
}

// liveWorkerSession reports the terminal holding this fiber's worker, if
// one is live. Uncertain observations fail rather than declaring it absent.
func (a *app) liveWorkerSession(f *felt.Felt) (string, bool, error) {
	session := shuttleTmuxSessionName(f.ID, f.UID)
	if session == "" {
		return "", false, nil
	}
	present, err := a.terminalSessionExists(session)
	if err != nil {
		return "", false, fmt.Errorf("observing worker terminal %q: %w", session, err)
	}
	if present {
		return session, true, nil
	}
	live, err := a.liveTerminalSessions()
	if err != nil {
		return "", false, fmt.Errorf("observing worker terminals: %w", err)
	}
	session = resolveWorkerSessionName(f.ID, f.UID, live)
	if live[session] {
		return session, true, nil
	}
	return "", false, nil
}

// writeBlockSummary writes the human-readable "Current block:" report. Dispatch
// eligibility is the felt-native status alone (status:active = armed).
func writeBlockSummary(out io.Writer, b *shuttle.Block, f *felt.Felt, armed bool, column string) {
	statusNow := f.Status
	fmt.Fprintln(out, "Current block:")
	fmt.Fprintf(out, "  kind:        %s\n", shuttleNonEmpty(b.Kind, "(unset)"))
	fmt.Fprintf(out, "  host:        %s\n", shuttleNonEmpty(b.Host, "(unset — NOT eligible on any daemon)"))
	fmt.Fprintf(out, "  agent:       %s\n", agentLabel(b.Agent, b.Ran))
	if b.ProjectDir != "" {
		fmt.Fprintf(out, "  project_dir: %s\n", b.ProjectDir)
	}
	if b.Schedule != nil {
		fmt.Fprintf(out, "  schedule:    %q tz=%s\n", b.Schedule.Expr, b.Schedule.TZ)
	}

	switch {
	case statusNow == "":
		fmt.Fprintln(out, "  status:      (missing — NOT armed; arm or set status: active in the markdown)")
	case statusNow == felt.StatusClosed:
		fmt.Fprintln(out, "  status:      closed (NOT armed — arm to dispatch)")
	case statusNow == felt.StatusOpen && b.Kind == "standing":
		fmt.Fprintln(out, "  status:      open (schedule paused — NOT armed; arm to dispatch)")
	case statusNow == felt.StatusOpen && column == "resting":
		fmt.Fprintln(out, "  status:      open (resting — NOT armed; arm to dispatch)")
	case statusNow == felt.StatusOpen && column == "roles":
		fmt.Fprintln(out, "  status:      open (seat at rest — NOT armed; arm to dispatch)")
	case statusNow == felt.StatusOpen:
		fmt.Fprintln(out, "  status:      open (draft — NOT armed; arm to dispatch)")
	case armed:
		fmt.Fprintf(out, "  status:      %s (armed)\n", statusNow)
	default:
		fmt.Fprintf(out, "  status:      %s\n", statusNow)
	}
}

// ---- helpers ---------------------------------------------------------------

// listShuttleFibersAcrossStores walks each store in-process and merges the
// shuttle-bearing fibers, deduplicating by intrinsic identity (UID, falling back
// to the symlink-resolved path) — the same fiber is reachable from both the
// aggregate store and its project-canonical store, so a cross-store walk would
// otherwise double-count it. A per-store failure is non-fatal: log to stderr and
// continue, matching the daemon's best-effort per-store scan; only an all-stores
// failure surfaces an error.
func (a *app) listShuttleFibersAcrossStores(stores []string) ([]shuttleEntry, error) {
	if len(stores) == 0 {
		return nil, fmt.Errorf("no felt stores configured")
	}
	merged := make([]shuttleEntry, 0)
	seen := map[string]bool{}
	var firstErr error
	for _, store := range stores {
		entries, err := a.listShuttleFibers(store)
		if err != nil {
			fmt.Fprintf(a.env.Stderr, "shuttle: store %q: %v\n", store, err)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		for _, e := range entries {
			key := e.UID
			if key == "" {
				key = e.Path
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			merged = append(merged, e)
		}
	}
	if len(merged) == 0 && firstErr != nil {
		return nil, firstErr
	}
	return merged, nil
}

// listShuttleFibers reads one store's metadata, prefiltered to fibers whose
// frontmatter carries a top-level shuttle: key, and keeps those with a
// well-formed (typed-decodable) shuttle facet. A malformed block is skipped (it
// is not a dispatchable role), matching the daemon's is_map + decode gate.
func (a *app) listShuttleFibers(store string) ([]shuttleEntry, error) {
	storage := felt.NewStorage(store)
	felts, err := storage.ListMetadataHavingFrontmatterFields([]string{shuttle.FacetKey}, false)
	if err != nil {
		return nil, err
	}
	entries := make([]shuttleEntry, 0, len(felts))
	for _, f := range felts {
		block, ok, err := shuttle.BlockOf(f)
		if err != nil || !ok || block == nil {
			continue
		}
		// Report the dispatch-canonical (nearest-.felt) id, not felt's
		// outer-aggregate id, so a status fiber_id matches the daemon's identity
		// and round-trips into a daemon-routed write verb. Falls back to felt's
		// native id if the path is not under a resolvable .felt store.
		id := f.ID
		if canonical, err := a.canonicalFiberID(f.Path); err == nil && canonical != "" {
			id = canonical
		}
		entries = append(entries, shuttleEntry{
			Fiber:   f,
			FiberID: id,
			UID:     f.UID,
			Status:  f.Status,
			Path:    f.Path,
			Block:   block,
		})
	}
	return entries, nil
}

// sessionOwnerMap maps each open fiber's intrinsic uid back to its fiber id. Closed fibers (no live worker to attribute) and fibers without a uid (no
// session name) are excluded. Two fibers carrying the same uid — a copied file —
// drop out of the map rather than mis-attributing a live worker.
func sessionOwnerMap(entries []shuttleEntry) map[string]string {
	owners := map[string]string{}
	collisions := map[string]bool{}
	for _, entry := range entries {
		uid := entry.UID
		if entry.Status == felt.StatusClosed || !isSessionULID(uid) || collisions[uid] {
			continue
		}
		if existing, ok := owners[uid]; ok && existing != entry.FiberID {
			delete(owners, uid)
			collisions[uid] = true
			continue
		}
		owners[uid] = entry.FiberID
	}
	return owners
}

// computeState derives the display state from tmux liveness and the felt-native
// status (the sole lifecycle axis). A closed fiber collapses to "closed" — the
// finer awaiting/tempered/discarded verdict is the tempered field the bulk
// listing does not carry; the kanban makes that call.
func computeState(b *shuttle.Block, status string, running bool) string {
	if running {
		return "running"
	}
	switch status {
	case felt.StatusOpen:
		return "paused"
	case felt.StatusClosed:
		return "closed"
	case felt.StatusActive:
		if b.Kind == "standing" {
			return "scheduled"
		}
		return "idle"
	default:
		return shuttleNonEmpty(status, "unknown")
	}
}

// printTmuxOriginWarning prints the one-line remedy when this host's tmux
// server was forked by the Shuttle daemon; silence in every other case
// (including every non-darwin host, where the attribution does not exist).
func (a *app) printTmuxOriginWarning() {
	if runtime.GOOS != "darwin" {
		return
	}
	report := a.detectTmuxOrigin()
	if report.Origin == tmuxOriginDaemonBorn {
		fmt.Fprintf(a.env.Stdout, "tmux server: daemon-born — %s\n", tmuxOriginRepair)
	}
}

// hideClosedRows drops closed rows from a table render unless --closed asked
// for them, returning the survivors and the count hidden. The JSON arm never
// calls this: a parsed listing stays complete.
func hideClosedRows(rows []FiberStatus, showClosed bool) ([]FiberStatus, int) {
	if showClosed {
		return rows, 0
	}
	kept := rows[:0:0]
	hidden := 0
	for _, r := range rows {
		if r.State == "closed" {
			hidden++
			continue
		}
		kept = append(kept, r)
	}
	return kept, hidden
}

func (a *app) printHiddenClosedTrailer(hidden int) {
	if hidden > 0 {
		fmt.Fprintf(a.env.Stdout, "(%d closed hidden; --closed to show)\n", hidden)
	}
}

func (a *app) printStatusTable(rows []FiberStatus, showClosed bool) {
	rows, hidden := hideClosedRows(rows, showClosed)
	if len(rows) == 0 {
		fmt.Fprintln(a.env.Stdout, "no shuttle fibers")
		a.printHiddenClosedTrailer(hidden)
		return
	}
	fmt.Fprintf(a.env.Stdout, "%-50s  %-9s  %-14s  %-18s  %s\n", "FIBER", "KIND", "STATE", "NEXT_DUE_AT", "AGENT")
	fmt.Fprintln(a.env.Stdout, strings.Repeat("─", 110))
	for _, r := range rows {
		agent := shuttleNonEmpty(r.Agent, "(not set)")
		next := shuttleNonEmpty(r.NextDueAt, "-")
		if r.AgentProblem != "" {
			agent += " !"
		}
		state := r.State
		if r.Stale && r.Source != "unresolvable" {
			state += " [last known; owner unreachable]"
		}
		fmt.Fprintf(a.env.Stdout, "%-50s  %-9s  %-14s  %-18s  %s\n",
			shuttleTruncateID(r.FiberID, 50), r.Kind, state, next, agent)
	}
	for _, r := range rows {
		if r.Pulse != nil {
			fmt.Fprintf(a.env.Stdout, "  pulse %s: every %s", r.FiberID, r.Pulse.Every)
			if r.Pulse.Window != nil {
				fmt.Fprintf(a.env.Stdout, ", %s–%s %s", r.Pulse.Window.Start, r.Pulse.Window.End, r.Pulse.Window.TZ)
			}
			if r.PulseRuntime != nil {
				fmt.Fprintf(a.env.Stdout, ", %s", r.PulseRuntime.State)
				if r.PulseRuntime.NextTick != nil {
					fmt.Fprintf(a.env.Stdout, ", next %s", *r.PulseRuntime.NextTick)
				}
			}
			fmt.Fprintln(a.env.Stdout)
		}
	}
	for _, r := range rows {
		if r.AgentProblem != "" {
			fmt.Fprintf(a.env.Stdout, "! %s: %s (shuttle set %s agent=<agent>)\n", r.FiberID, r.AgentProblem, r.FiberID)
		}
	}
	a.printHiddenClosedTrailer(hidden)
}

// shuttleTruncateID truncates a fiber id to n runes, keeping the SUFFIX (the leaf
// distinguishes sibling fibers) with a leading ellipsis when clipped.
func shuttleTruncateID(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-(n-1):]
}
