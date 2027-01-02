package shuttlecli

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"text/tabwriter"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/harness"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

type swarmAPIResponse struct {
	FiberID     string                   `json:"fiber_id,omitempty"`
	UID         string                   `json:"uid,omitempty"`
	Origin      string                   `json:"origin,omitempty"`
	SessionUUID string                   `json:"session_uuid"`
	Active      bool                     `json:"active"`
	Summary     shuttle.SwarmSummary     `json:"swarm"`
	Plan        *shuttle.SwarmPlan       `json:"plan,omitempty"`
	Workers     []shuttle.SwarmWorker    `json:"workers"`
	Posts       []shuttle.SwarmPost      `json:"posts"`
	Collection  *shuttle.SwarmCollection `json:"collection,omitempty"`
}

func (a *app) swarmCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "swarm",
		Short: "Start, inspect, and collect Antigravity native /swarm sessions",
		Long: `Manage Antigravity native /swarm sessions attached to Shuttle threads:

  shuttle swarm start <fiber> ["<directive>"]   arm and launch in /swarm mode
  shuttle swarm status [<fiber>]                show live roster, goal, and counts
  shuttle swarm board [<fiber>]                 read live swarm board posts
  shuttle swarm collect [<fiber>]               collect [done] posts, branches, and blockers`,
	}
	cmd.AddCommand(
		a.swarmStartCmd(),
		a.swarmStatusCmd(),
		a.swarmBoardCmd(),
		a.swarmCollectCmd(),
	)
	return cmd
}

func (a *app) swarmStartCmd() *cobra.Command {
	var agent, effort, projectDir string
	var noForce, local bool
	cmd := &cobra.Command{
		Use:   `start <fiber> ["<directive>"]`,
		Short: "Configure a fiber for Antigravity /swarm mode and dispatch it",
		Long: `Sets shuttle.swarm=true on <fiber> (defaulting to agy-neon at xhigh effort
when no Antigravity agent is set), arms it if needed, and dispatches the worker
in native /swarm coordinator mode. An optional second argument is passed as the
launch directive (From User).`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			fiberArg := args[0]
			directive := ""
			if len(args) == 2 {
				directive = args[1]
			}
			f, _, err := a.shuttleResolveFiber(fiberArg, true)
			if err != nil {
				return err
			}
			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return err
			}
			defAgent := reg.DefaultSwarmAgent()
			if defAgent == "" && agent == "" {
				return fmt.Errorf("swarm mode requires an antigravity agent, and the registry defines none")
			}

			block, installed, err := shuttle.BlockOf(f)
			if err != nil {
				return err
			}
			withLocal := func(flags ...string) []string { return appendBool(flags, local, "--local") }

			if !installed {
				if projectDir == "" {
					return fmt.Errorf("fiber %s has no shuttle: block; pass --project-dir <dir> or run `shuttle arm %s --project-dir <dir>` first", fiberArg, fiberArg)
				}
				chosenAgent := agent
				if chosenAgent == "" {
					chosenAgent = defAgent
				}
				armFlags := withLocal("--draft", "--project-dir", projectDir, "--agent", chosenAgent)
				if err := delegate(cmd, a.armCmd(), []string{fiberArg}, armFlags...); err != nil {
					return err
				}
				f, _, err = a.shuttleResolveFiber(fiberArg, true)
				if err != nil {
					return err
				}
				block, _, err = shuttle.BlockOf(f)
				if err != nil {
					return err
				}
			}

			targetAgent := ""
			if cmd.Flags().Changed("agent") {
				targetAgent = agent
			} else if block.Agent == "" {
				targetAgent = defAgent
			} else if rec, _, err := reg.Resolve(block.Agent, shuttle.Axes{}); err != nil || rec.CLI != "antigravity" {
				targetAgent = defAgent
			}

			targetEffort := ""
			if cmd.Flags().Changed("effort") {
				targetEffort = effort
			} else if block.Effort == "" && targetAgent != "" {
				targetEffort = reg.DefaultSwarmEffort(targetAgent)
			}

			setTarget := []string{fiberArg}
			if targetAgent != "" {
				setTarget = append(setTarget, targetAgent)
			}
			setFlags := withLocal("--swarm=true")
			if targetEffort != "" {
				setFlags = append(setFlags, "--effort", targetEffort)
			}
			if installed && projectDir != "" {
				setFlags = append(setFlags, "--project-dir", projectDir)
			}
			if err := delegate(cmd, a.setAgentCmd(), setTarget, setFlags...); err != nil {
				return err
			}

			dispatchFlags := []string{"--swarm"}
			if !noForce {
				dispatchFlags = append(dispatchFlags, "--force")
			}
			if strings.TrimSpace(directive) != "" {
				dispatchFlags = append(dispatchFlags, "--message", directive)
			}
			return delegate(cmd, a.shuttleDispatchCmd(), []string{fiberArg}, dispatchFlags...)
		},
	}
	cmd.Flags().StringVar(&agent, "agent", "", "Antigravity agent id (default: agy-neon)")
	cmd.Flags().StringVar(&effort, "effort", "", "Effort level (default: xhigh when switching to agy-neon)")
	cmd.Flags().StringVar(&projectDir, "project-dir", "", "Worker cwd (required if fiber has no shuttle: block yet)")
	cmd.Flags().BoolVar(&noForce, "no-force", false, "Do not force-dispatch closed or resting fibers")
	cmd.Flags().BoolVar(&local, "local", false, localFlagUsage)
	return cmd
}

func (a *app) swarmStatusCmd() *cobra.Command {
	var session string
	var local bool
	cmd := &cobra.Command{
		Use:   "status [<fiber>]",
		Short: "Show a live swarm's goal, title, worker roster, and post count",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			fiberArg := ""
			if len(args) == 1 {
				fiberArg = args[0]
			}
			resp, err := a.fetchSwarmState(fiberArg, session, local, 0, 0, false)
			if err != nil {
				return err
			}
			if a.json {
				return a.outputJSON(resp)
			}
			a.printSwarmStatus(resp)
			return nil
		},
	}
	cmd.Flags().StringVar(&session, "session", "", "Explicit Antigravity coordinator conversation UUID")
	cmd.Flags().BoolVar(&local, "local", false, "Read directly from the local Antigravity brain directory without querying the daemon")
	return cmd
}

func (a *app) swarmBoardCmd() *cobra.Command {
	var session string
	var since, limit int
	var full, local bool
	cmd := &cobra.Command{
		Use:   "board [<fiber>]",
		Short: "Read posts from a live swarm's message board",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			fiberArg := ""
			if len(args) == 1 {
				fiberArg = args[0]
			}
			resp, err := a.fetchSwarmState(fiberArg, session, local, since, limit, false)
			if err != nil {
				return err
			}
			if a.json {
				return a.outputJSON(map[string]any{
					"fiber_id":     resp.FiberID,
					"uid":          resp.UID,
					"origin":       resp.Origin,
					"session_uuid": resp.SessionUUID,
					"swarm_id":     resp.Summary.SwarmID,
					"title":        resp.Summary.Title,
					"last_seq":     resp.Summary.LastSeq,
					"posts":        resp.Posts,
				})
			}
			a.printSwarmBoard(resp, full)
			return nil
		},
	}
	cmd.Flags().IntVar(&since, "since", 0, "Only show posts with seq strictly greater than N")
	cmd.Flags().IntVar(&limit, "limit", 0, "Show at most the newest N matching posts")
	cmd.Flags().BoolVar(&full, "full", false, "Print full brief posts without truncation")
	cmd.Flags().StringVar(&session, "session", "", "Explicit Antigravity coordinator conversation UUID")
	cmd.Flags().BoolVar(&local, "local", false, "Read directly from the local Antigravity brain directory without querying the daemon")
	return cmd
}

func (a *app) swarmCollectCmd() *cobra.Command {
	var session string
	var local bool
	cmd := &cobra.Command{
		Use:   "collect [<fiber>]",
		Short: "Collect [done] posts, worker branches/commits, and open blockers",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			fiberArg := ""
			if len(args) == 1 {
				fiberArg = args[0]
			}
			resp, err := a.fetchSwarmState(fiberArg, session, local, 0, 0, true)
			if err != nil {
				return err
			}
			if resp.Collection == nil {
				state := &shuttle.SwarmState{
					SessionUUID: resp.SessionUUID,
					Active:      resp.Active,
					Summary:     resp.Summary,
					Plan:        resp.Plan,
					Workers:     resp.Workers,
					Posts:       resp.Posts,
				}
				resp.Collection = shuttle.CollectSwarm(state, resp.Posts)
			}
			if a.json {
				return a.outputJSON(map[string]any{
					"fiber_id":     resp.FiberID,
					"uid":          resp.UID,
					"origin":       resp.Origin,
					"session_uuid": resp.SessionUUID,
					"swarm":        resp.Summary,
					"collection":   resp.Collection,
				})
			}
			fmt.Fprint(a.env.Stdout, shuttle.FormatCollectionMarkdown(resp.Collection))
			return nil
		},
	}
	cmd.Flags().StringVar(&session, "session", "", "Explicit Antigravity coordinator conversation UUID")
	cmd.Flags().BoolVar(&local, "local", false, "Read directly from the local Antigravity brain directory without querying the daemon")
	return cmd
}

func (a *app) fetchSwarmState(fiberArg, explicitSession string, localOnly bool, since, limit int, collect bool) (*swarmAPIResponse, error) {
	var (
		resolvedFiber *felt.Felt
		origin        string
		fiberID       string
		uid           string
		sessionUUID   = strings.TrimSpace(explicitSession)
	)

	if sessionUUID == "" {
		if fiberArg != "" {
			f, _, _, err := a.shuttleResolveFiberRef(fiberArg, true)
			if err != nil {
				return nil, err
			}
			resolvedFiber = f
		} else if f, err := a.currentWorkerFiber(); err == nil && f != nil {
			resolvedFiber = f
		} else if envConv := strings.TrimSpace(a.env.Getenv("ANTIGRAVITY_CONVERSATION_ID")); envConv != "" {
			sessionUUID = envConv
		} else {
			return nil, fmt.Errorf("specify <fiber> or --session <uuid> (not running inside a fiber worker)")
		}
	}

	if resolvedFiber != nil {
		fiberID = resolvedFiber.ID
		uid = resolvedFiber.UID
		if block, ok, err := shuttle.BlockOf(resolvedFiber); err == nil && ok && block != nil {
			origin = strings.TrimSpace(block.Host)
		}
		if sessionUUID == "" {
			sessionUUID = strings.TrimSpace(shuttle.RuntimeString(resolvedFiber, "session_uuid"))
		}
	}

	if !localOnly {
		if resp, err := a.fetchSwarmFromDaemon(uid, fiberID, origin, sessionUUID, since, limit, collect); err == nil {
			return resp, nil
		} else if !daemonclient.Unreachable(err) {
			return nil, err
		}
	}

	if sessionUUID == "" {
		return nil, fmt.Errorf("no Antigravity session UUID found for %s (and daemon is unreachable)", shuttleNonEmpty(fiberID, fiberArg))
	}
	brainRoot, err := harness.TranscriptRoot(a.env, "antigravity")
	if err != nil {
		return nil, fmt.Errorf("locating Antigravity brain directory: %w", err)
	}
	state, err := shuttle.ReadSwarm(a.env, brainRoot, sessionUUID, shuttle.SwarmReadOptions{
		SinceSeq:   since,
		Limit:      limit,
		Collect:    collect,
		InspectGit: collect,
	})
	if err != nil {
		if errors.Is(err, shuttle.ErrNoSwarm) {
			return nil, fmt.Errorf("no active swarm found for session %s", sessionUUID)
		}
		return nil, err
	}
	return &swarmAPIResponse{
		FiberID:     fiberID,
		UID:         uid,
		Origin:      origin,
		SessionUUID: state.SessionUUID,
		Active:      state.Active,
		Summary:     state.Summary,
		Plan:        state.Plan,
		Workers:     state.Workers,
		Posts:       state.Posts,
		Collection:  state.Collection,
	}, nil
}

func (a *app) fetchSwarmFromDaemon(uid, fiberID, origin, sessionUUID string, since, limit int, collect bool) (*swarmAPIResponse, error) {
	q := url.Values{}
	if uid != "" {
		q.Set("fiber", uid)
	} else if fiberID != "" {
		q.Set("fiber", fiberID)
	}
	if origin != "" {
		q.Set("origin", origin)
	}
	if sessionUUID != "" {
		q.Set("session", sessionUUID)
	}
	if since > 0 {
		q.Set("since", strconv.Itoa(since))
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if collect {
		q.Set("collect", "true")
	}
	endpoint, err := a.daemonEndpoint("/api/v1/swarm?" + q.Encode())
	if err != nil {
		return nil, err
	}
	resp, err := getDaemonJSON[swarmAPIResponse](a, endpoint, "parsing daemon swarm response")
	if err != nil {
		return nil, err
	}
	return &resp, nil
}

func (a *app) printSwarmStatus(resp *swarmAPIResponse) {
	s := resp.Summary
	title := shuttleNonEmpty(s.Title, s.SwarmID)
	fmt.Fprintf(a.env.Stdout, "Swarm:   %s\n", title)
	if resp.FiberID != "" {
		originSuffix := ""
		if resp.Origin != "" {
			originSuffix = " @" + resp.Origin
		}
		fmt.Fprintf(a.env.Stdout, "Fiber:   %s%s\n", resp.FiberID, originSuffix)
	}
	if s.Goal != nil && (s.Goal.Title != "" || s.Goal.Line != "") {
		goal := s.Goal.Title
		if s.Goal.Line != "" {
			if goal != "" {
				goal += " — " + s.Goal.Line
			} else {
				goal = s.Goal.Line
			}
		}
		fmt.Fprintf(a.env.Stdout, "Goal:    %s\n", goal)
	}
	fmt.Fprintf(a.env.Stdout, "Workers: %d (%d working · %d waiting · %d done · %d stopped · %d killed)\n",
		s.WorkerCount, s.WorkingCount, s.WaitingCount, s.DoneCount, s.StoppedCount, s.KilledCount)
	fmt.Fprintf(a.env.Stdout, "Board:   %d posts (last #%d)\n\n", s.PostCount, s.LastSeq)

	tw := tabwriter.NewWriter(a.env.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "NAME\tROLE\tSTATUS\tMODEL\tWORKSPACE\tTASK")
	for _, w := range resp.Workers {
		ws := w.WorkspaceMode
		if ws == "" {
			ws = "-"
		}
		task := w.Task
		if task == "" {
			task = "-"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", w.Name, w.Role, w.Status, shuttleNonEmpty(w.Model, "-"), ws, task)
	}
	_ = tw.Flush()
}

func (a *app) printSwarmBoard(resp *swarmAPIResponse, full bool) {
	if len(resp.Posts) == 0 {
		fmt.Fprintln(a.env.Stdout, "(no matching swarm board posts)")
		return
	}
	for _, p := range resp.Posts {
		tag := ""
		if p.Kind == "brief" {
			tag = " [brief]"
		} else if p.Done {
			tag = " [done]"
		}
		text := strings.TrimSpace(p.Text)
		if !full && p.Kind == "brief" {
			first, _, _ := strings.Cut(text, "\n")
			runes := []rune(first)
			if len(runes) > 160 {
				first = string(runes[:159]) + "…"
			}
			text = first
		}
		fmt.Fprintf(a.env.Stdout, "#%d [%s] %s%s:\n%s\n\n", p.Seq, p.Time, p.Agent, tag, text)
	}
}
