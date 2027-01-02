package shuttlecli

import (
	"encoding/json"

	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"

	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

// ---- set-outcome -----------------------------------------------------------

func (a *app) setOutcomeCmd() *cobra.Command {
	var setOutcomeValue string
	setOutcomeCmd := &cobra.Command{
		Use:   "set-outcome <fiber>",
		Short: "Set the outcome field on a shuttle-managed fiber",
		Long: `Updates the felt-native outcome: field while preserving the existing
shuttle: block. Use --outcome for single-line values, or pipe multi-line text
on stdin to preserve block-scalar output.

Examples:
  shuttle set-outcome <fiber> --outcome "Blocked: waiting on ADS token"
  printf 'First line\nSecond line\n' | shuttle set-outcome <fiber>`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "")
			if err != nil {
				return err
			}
			defer unlock()

			outcome, err := resolveOutcomeValue(cmd, setOutcomeValue)
			if err != nil {
				return err
			}
			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			if routed, err := a.forwardLifecycleAction(cmd, args, owner, "set-outcome", f, map[string]any{"outcome": outcome}); routed || err != nil {
				return err
			}

			f.SetOutcome(outcome, time.Now().UTC())
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}

			fmt.Fprintf(a.env.Stdout, "set outcome for %s%s\n", args[0], ref.Location())
			return nil
		},
	}
	setOutcomeCmd.Flags().StringVar(&setOutcomeValue, "outcome", "", "Outcome text; omit to read from stdin")
	setOutcomeCmd.Flags().Bool("local", false, localFlagUsage)
	return setOutcomeCmd
}

// resolveOutcomeValue returns the --outcome flag when set, else reads the outcome
// from stdin (refusing an interactive terminal). Trailing newlines are trimmed.
func resolveOutcomeValue(cmd *cobra.Command, flagValue string) (string, error) {
	if cmd.Flags().Changed("outcome") {
		return flagValue, nil
	}

	in := cmd.InOrStdin()
	if file, ok := in.(*os.File); ok {
		if stat, err := file.Stat(); err == nil && (stat.Mode()&os.ModeCharDevice) != 0 {
			return "", fmt.Errorf("provide --outcome or pipe outcome text on stdin")
		}
	}

	data, err := io.ReadAll(in)
	if err != nil {
		return "", fmt.Errorf("reading outcome from stdin: %w", err)
	}
	return strings.TrimRight(string(data), "\r\n"), nil
}

// ---- set-agent -------------------------------------------------------------

// setAgentCmd is the axis-aware mutation verb: it composes base agent ×
// effort × chrome × ultracode in one validated write. Each axis is set surgically
// (a real !!bool for a switch, a delete for a cleared one) so the runtime keys are preserved.
func (a *app) setAgentCmd() *cobra.Command {
	var set shuttle.Axes
	var setSwarm bool
	var setAgentProjectDir string
	setAgentCmd := &cobra.Command{
		Use:   "set-agent <fiber> [agent]",
		Short: "Set the dispatch agent and/or axes (effort, chrome, ultracode) for a fiber",
		Long: `Composes a fiber's dispatch axes — base agent, effort, chrome and ultracode — and
writes them to the shuttle: block after validating the combination against the
agent registry's per-harness constraints. The base agent argument is optional:
omit it to mutate only the axes of the current agent; an omitted flag keeps
that axis as it is. Pass --effort "" to clear effort back to the harness
default, --chrome=false or --ultracode=false to drop that switch.
Use --project-dir to update the worker cwd without changing its lifecycle.
Settings apply to the next launch; this command does not start, stop, resume,
or replace a worker.`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "use 'shuttle arm' first")
			if err != nil {
				return err
			}
			defer unlock()
			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			if cmd.Flags().Changed("project-dir") {
				if owner != "" {
					err = setRemoteProjectDirFlag(cmd, setAgentProjectDir, f, block)
				} else {
					err = a.setProjectDirFlag(cmd, setAgentProjectDir, f, block)
				}
				if err != nil {
					return err
				}
			}

			agentID := block.Agent
			if len(args) == 2 {
				agentID = args[1]
			}
			axes := block.Axes()
			if cmd.Flags().Changed("effort") {
				axes.Effort = set.Effort
			}
			if cmd.Flags().Changed("chrome") {
				axes.Chrome = set.Chrome
			}
			if cmd.Flags().Changed("ultracode") {
				axes.Ultracode = set.Ultracode
			}
			swarmVal := block.Swarm
			if cmd.Flags().Changed("swarm") {
				swarmVal = setSwarm
			}

			if owner != "" {
				fields := map[string]any{}
				if len(args) == 2 {
					fields["agent"] = args[1]
				}
				if cmd.Flags().Changed("effort") {
					fields["effort"] = set.Effort
				}
				if cmd.Flags().Changed("chrome") {
					fields["chrome"] = set.Chrome
				}
				if cmd.Flags().Changed("ultracode") {
					fields["ultracode"] = set.Ultracode
				}
				if cmd.Flags().Changed("swarm") {
					fields["swarm"] = setSwarm
				}
				if cmd.Flags().Changed("project-dir") {
					fields["project_dir"] = block.ProjectDir
				}
				routed, err := a.forwardLifecycleAction(cmd, args, owner, "set-agent", f, fields)
				if routed || err != nil {
					return err
				}
			}
			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return fmt.Errorf("loading agent registry: %w", err)
			}
			if err := writeAgentAxesAndSwarm(f, reg, agentID, axes, swarmVal); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}

			fmt.Fprintf(a.env.Stdout, "set agent for %s%s → %s", args[0], ref.Location(), shuttleNonEmpty(agentID, "(not set)"))
			if axes.Effort != "" {
				fmt.Fprintf(a.env.Stdout, " effort=%s", axes.Effort)
			}
			if axes.Chrome {
				fmt.Fprint(a.env.Stdout, " chrome")
			}
			if axes.Ultracode {
				fmt.Fprint(a.env.Stdout, " ultracode")
			}
			if swarmVal {
				fmt.Fprint(a.env.Stdout, " swarm")
			}
			fmt.Fprintln(a.env.Stdout)
			return nil
		},
	}
	setAgentCmd.Flags().StringVar(&set.Effort, "effort", "", `Effort level (harness-native token, e.g. low|medium|high|xhigh|max); "" clears; omit to preserve`)
	setAgentCmd.Flags().BoolVar(&set.Chrome, "chrome", false, "Enable chrome (claude harness only); --chrome=false clears; omit to preserve")
	setAgentCmd.Flags().BoolVar(&set.Ultracode, "ultracode", false, "Turn on Claude Code's ultracode, beside any effort (claude harness only); --ultracode=false clears; omit to preserve")
	setAgentCmd.Flags().BoolVar(&setSwarm, "swarm", false, "Launch in Antigravity native /swarm coordinator mode; --swarm=false clears; omit to preserve")
	setAgentCmd.Flags().StringVar(&setAgentProjectDir, "project-dir", "", "Set the worker cwd without changing its lifecycle")
	setAgentCmd.Flags().Bool("local", false, localFlagUsage)
	return setAgentCmd
}

// ---- set-host --------------------------------------------------------------

// setHostCmd rehomes a constitution to another host (and optional project_dir).
// Without --local it calls POST /api/v1/rehome on the local daemon so the new
// host authoritatively takes over and the previous host stops its worker and
// releases its Rex place; with --local it performs the single-host validated
// frontmatter write (used by the daemon inside its Poller and for offline edits).
func (a *app) setHostCmd() *cobra.Command {
	var projectDir string
	var documentFile string
	cmd := &cobra.Command{
		Use:   "set-host <fiber> <host>",
		Short: "Move a constitution to another host",
		Long: `Changes a constitution's owning host (shuttle.host) and optionally its
project directory (shuttle.project_dir) on the destination host.

Without --local, routes through the local daemon's POST /api/v1/rehome so the
destination host takes over first (carrying updated content from the previous
host when reachable, unless the destination's copy is the newer one, and
refusing to overwrite its uncommitted edits; and validating --project-dir on the
destination) and the previous host stops any running worker and drops its Rex
place. The fiber must
already exist in the destination host's felt store (run felt sync first if it
does not). If the previous host is unreachable, takeover on the destination
still succeeds and reports a warning.

With --local, writes the fiber file directly on this host and clears host-local
runtime session markers when the host changes.`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			targetHost := strings.TrimSpace(args[1])
			if targetHost == "" || strings.ContainsAny(targetHost, " \t\r\n") {
				return fmt.Errorf("host must be a non-empty identifier without whitespace")
			}

			if !localOnly(cmd) {
				if cmd.Flags().Changed("document-file") {
					return fmt.Errorf("--document-file requires --local")
				}
				var fiberArg = args[0]
				var origin string
				var fiberPath string
				if f, _, block, _, unlock, err := a.resolveOwnedShuttleFiber(args[0], "use 'shuttle arm' first"); err == nil {
					if f.UID != "" {
						fiberArg = f.UID
					}
					origin = strings.TrimSpace(block.Host)
					fiberPath = f.ID
					unlock()
				}
				reqBody := map[string]any{
					"fiber":       fiberArg,
					"target_host": targetHost,
				}
				if origin != "" {
					reqBody["origin"] = origin
				}
				if fiberPath != "" {
					reqBody["fiber_path"] = fiberPath
				}
				if cmd.Flags().Changed("project-dir") {
					trimmedDir := strings.TrimSpace(projectDir)
					if trimmedDir != "" && !filepath.IsAbs(trimmedDir) && !strings.HasPrefix(trimmedDir, "~") {
						ownHost, _ := a.resolveOwnHost("")
						if targetHost == ownHost {
							resolved, err := a.resolveProjectDirFlag(trimmedDir)
							if err != nil {
								return err
							}
							trimmedDir = resolved
						} else {
							return fmt.Errorf("--project-dir %q must be an absolute path when targeting remote host %q", trimmedDir, targetHost)
						}
					}
					reqBody["project_dir"] = trimmedDir
				}
				payload, err := json.Marshal(reqBody)
				if err != nil {
					return err
				}
				endpoint, err := a.daemonEndpoint("/api/v1/rehome")
				if err != nil {
					return err
				}
				timeout := a.daemonLifecycleTimeout
				if timeout < 60*time.Second {
					timeout = 60 * time.Second
				}
				raw, err := a.postDaemon(endpoint, payload, timeout)
				if err != nil {
					return err
				}
				if a.json {
					fmt.Fprintln(a.env.Stdout, strings.TrimSpace(string(raw)))
					return nil
				}
				var res struct {
					Host                string `json:"host"`
					FromHost            string `json:"from_host"`
					ProjectDir          string `json:"project_dir"`
					Unchanged           bool   `json:"unchanged"`
					PreviousHostWarning string `json:"previous_host_warning"`
				}
				if err := json.Unmarshal(raw, &res); err == nil && res.Host != "" {
					if res.Unchanged {
						fmt.Fprintf(a.env.Stdout, "%s is already on %s\n", args[0], res.Host)
					} else if res.FromHost != "" && res.FromHost != res.Host {
						fmt.Fprintf(a.env.Stdout, "moved %s: %s → %s", args[0], res.FromHost, res.Host)
						if res.ProjectDir != "" {
							fmt.Fprintf(a.env.Stdout, " (%s)", res.ProjectDir)
						}
						fmt.Fprintln(a.env.Stdout)
					} else {
						fmt.Fprintf(a.env.Stdout, "moved %s → %s\n", args[0], res.Host)
					}
					if res.PreviousHostWarning != "" {
						fmt.Fprintf(a.env.Stderr, "warning: %s\n", res.PreviousHostWarning)
					}
					return nil
				}
				fmt.Fprintln(a.env.Stdout, strings.TrimSpace(string(raw)))
				return nil
			}

			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "use 'shuttle arm' first")
			if err != nil {
				return err
			}
			defer unlock()

			ownHost, _ := a.resolveOwnHost("")
			oldHost := strings.TrimSpace(block.Host)

			// If carrying an updated document from the previous host, parse and verify
			// it before mutating anything on disk.
			var targetFiber = f
			var targetBlock = block
			fromElsewhere := oldHost != targetHost
			if documentFile != "" {
				data, readErr := os.ReadFile(a.env.Resolve(documentFile))
				if readErr != nil {
					return fmt.Errorf("reading carried document: %w", readErr)
				}
				carried, parseErr := felt.Parse("", data)
				if parseErr != nil {
					return fmt.Errorf("parsing carried document: %w", parseErr)
				}
				carriedBlock, ok, blockErr := shuttle.BlockOf(carried)
				if blockErr != nil {
					return fmt.Errorf("carried document: %w", blockErr)
				}
				if !ok {
					return fmt.Errorf("carried document for %s has no shuttle: block", args[0])
				}
				if carried.UID != "" && f.UID != "" && carried.UID != f.UID {
					return fmt.Errorf("carried document for %s has id %s; this host's copy has id %s", f.ID, carried.UID, f.UID)
				}
				carried.ID, carried.Path = f.ID, f.Path
				if carried.UID == "" {
					carried.UID = f.UID
				}
				owned := oldHost == targetHost
				stands, err := a.localCopyStands(carried, f, owned)
				if err != nil {
					return err
				}
				switch {
				case !stands:
					targetFiber, targetBlock, fromElsewhere = carried, carriedBlock, true
				case !owned:
					takeLifecycle(f, carried, shuttle.RuntimeKey, "ask", "review")
					fmt.Fprintf(a.env.Stdout, "note: this host's copy of %s is newer than the previous host's and stands\n", f.ID)
				}
			}

			// Validate and normalize project_dir BEFORE writing.
			if cmd.Flags().Changed("project-dir") {
				if targetHost == ownHost {
					if err := a.setProjectDirFlag(cmd, projectDir, targetFiber, targetBlock); err != nil {
						return err
					}
				} else {
					if err := setRemoteProjectDirFlag(cmd, projectDir, targetFiber, targetBlock); err != nil {
						return err
					}
				}
			} else if targetHost == ownHost && oldHost != targetHost {
				existing := strings.TrimSpace(targetBlock.ProjectDir)
				if existing == "" {
					if targetFiber.Status == felt.StatusActive {
						return fmt.Errorf("project_dir is required on %s for an active constitution (pass --project-dir)", ownHost)
					}
				} else if resolvedDir, dirErr := a.resolveProjectDirFlag(existing); dirErr == nil {
					if err := shuttle.SetField(targetFiber, "project_dir", resolvedDir); err != nil {
						return err
					}
					targetBlock.ProjectDir = resolvedDir
				} else if targetFiber.Status == felt.StatusActive {
					return dirErr
				} else {
					// Non-active takeover: drop the old host's non-existent path.
					if err := shuttle.SetNodeField(targetFiber, "project_dir", nil); err != nil {
						return err
					}
					targetBlock.ProjectDir = ""
				}
			}

			if err := shuttle.SetNodeField(targetFiber, "host", targetHost); err != nil {
				return err
			}
			if fromElsewhere {
				// Host-local session coordinates cannot resume across hosts.
				shuttle.ClearRuntimeField(targetFiber, "session_uuid")
				shuttle.ClearRuntimeField(targetFiber, "tmux_session")
			}
			if err := a.writeFiber(st, targetFiber); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}
			fmt.Fprintf(a.env.Stdout, "set host for %s%s → %s", args[0], ref.Location(), targetHost)
			if targetBlock.ProjectDir != "" {
				fmt.Fprintf(a.env.Stdout, " project_dir=%s", targetBlock.ProjectDir)
			}
			fmt.Fprintln(a.env.Stdout)
			return nil
		},
	}
	cmd.Flags().StringVar(&projectDir, "project-dir", "", "Working directory on the destination host")
	cmd.Flags().StringVar(&documentFile, "document-file", "", "Carried fiber file from the previous host (--local only)")
	_ = cmd.Flags().MarkHidden("document-file")
	cmd.Flags().Bool("local", false, "Write the fiber file directly on this host without calling the daemon")
	return cmd
}

// writeAgentAxes validates agent (empty to leave the choice to Shuttle) with axes
// against the registry and sets them on f's shuttle: block — surgically, so the
// daemon-owned runtime keys survive: a cleared agent or effort drops its key, a
// switch is a real bool or absent. set-agent writes through here, so it cannot
// leave a block naming a combination its agent cannot run.
func writeAgentAxes(f *felt.Felt, reg *shuttle.AgentRegistry, agent string, axes shuttle.Axes) error {
	was, _, err := shuttle.BlockOf(f)
	if err != nil {
		return err
	}
	return writeAgentAxesAndSwarm(f, reg, agent, axes, was.Swarm)
}

func writeAgentAxesAndSwarm(f *felt.Felt, reg *shuttle.AgentRegistry, agent string, axes shuttle.Axes, swarm bool) error {
	was, _, err := shuttle.BlockOf(f)
	if err != nil {
		return err
	}
	next := &shuttle.Block{Agent: agent, Ran: was.Ran, Effort: axes.Effort, Chrome: axes.Chrome, Ultracode: axes.Ultracode, Swarm: swarm}
	rec, _, err := reg.ResolveBlockAgent(next)
	if err != nil {
		return err
	}
	if swarm && rec.CLI != "antigravity" {
		return fmt.Errorf("swarm requires an antigravity agent (e.g. agy-neon), got %q (%s)", rec.ID, rec.CLI)
	}
	// The set agent ran what came before, so an unfinished session still
	// resumes in its harness.
	if agent == "" && was.Agent != "" && was.Ran == "" {
		if err := shuttle.SetRuntimeField(f, "agent", was.Agent); err != nil {
			return err
		}
	}
	for _, field := range []struct {
		key   string
		value any
	}{
		{"agent", axisValue(agent)},
		{"effort", axisValue(axes.Effort)},
		{"chrome", axisValue(axes.Chrome)},
		{"ultracode", axisValue(axes.Ultracode)},
		{"swarm", axisValue(swarm)},
	} {
		if err := shuttle.SetNodeField(f, field.key, field.value); err != nil {
			return err
		}
	}
	return nil
}

// axisValue maps an axis to a typed-set value: the zero value deletes the key
// (omitempty), anything else is written as it is.
func axisValue[T comparable](v T) any {
	var zero T
	if v == zero {
		return nil
	}
	return v
}

// ---- reshape ---------------------------------------------------------------

// reshape is the surgical setter for `kind`. The create verbs rebuild the
// whole block (re-resolving project_dir and host) and refuse a closed fiber,
// so they cannot re-shape a constitution in Awaiting review; here kind (and,
// for a standing constitution, the schedule) is set exactly the way set-agent sets agent:
// shuttle.SetField on the live node, so the daemon-owned runtime: keys ride
// through and nothing else on the block or the fiber is disturbed.
//
// Like every other config verb, it NEVER touches felt status / closed_at /
// tempered / outcome: a constitution sitting in Awaiting review is reshaped in place and
// stays exactly there. Also like every other config verb, there is no
// live/dispatched guard — set-agent on a running worker has always been legal,
// and reshape deliberately matches that.
func (a *app) reshapeCmd() *cobra.Command {
	var reshapeSchedule string
	var reshapeTZ string
	reshapeCmd := &cobra.Command{
		Use:   "reshape <fiber> [kind]",
		Short: "Change a constitution's kind (and standing schedule) in place",
		Long: `Surgically rewrites the shuttle: block's kind — and, for a standing constitution, its
schedule — leaving every other key (agent, host, project_dir, the daemon-owned
runtime keys) and the fiber's whole lifecycle (status, tempered, closed-at,
outcome) untouched.

  shuttle reshape <fiber> oneshot                          # standing → oneshot (schedule dropped)
  shuttle reshape <fiber> standing --schedule "0 9 * * 1-5" --tz Europe/Paris
  shuttle reshape <fiber> --schedule "0 7 * * *"           # keep the kind, re-time it

The kind argument is optional: omit it to keep the current kind (a schedule-only
edit). A standing target needs a schedule — from --schedule, or echoed from the
block being reshaped. A oneshot target DROPS the schedule key, so a oneshot
never carries a stale recurrence; passing --schedule or --tz with one is an
error.

Requires an existing shuttle: block — use install / repeat to create one.
This is a config edit, not a lifecycle move: it never changes status, so use
pause / resume / close / reopen for that.`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0],
				"use 'shuttle arm' to create one first")
			if err != nil {
				return err
			}
			defer unlock()
			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			if owner != "" {
				fields := map[string]any{}
				if len(args) == 2 {
					fields["kind"] = args[1]
				}
				if cmd.Flags().Changed("schedule") {
					fields["schedule"] = reshapeSchedule
				}
				if cmd.Flags().Changed("tz") {
					fields["tz"] = reshapeTZ
				}
				routed, err := a.forwardLifecycleAction(cmd, args, owner, "reshape", f, fields)
				if routed || err != nil {
					return err
				}
			}
			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return fmt.Errorf("loading agent registry: %w", err)
			}

			kind := block.Kind
			if len(args) == 2 {
				kind = args[1]
			}
			if !slices.Contains(shuttle.ValidKinds, kind) {
				return fmt.Errorf("kind must be one of %v, got %q", shuttle.ValidKinds, kind)
			}

			// Build the candidate block off the decoded one and validate the WHOLE
			// composition before any write, so a rejected reshape leaves the block on
			// disk exactly as it was.
			candidate := *block
			candidate.Kind = kind
			var next time.Time
			if kind == "standing" {
				expr := reshapeSchedule
				if !cmd.Flags().Changed("schedule") && block.Schedule != nil {
					expr = block.Schedule.Expr
				}
				if strings.TrimSpace(expr) == "" {
					return fmt.Errorf("--schedule is required to reshape %s to a standing constitution (the block being reshaped has none to echo)", args[0])
				}
				tz := reshapeTZ
				if tz == "" && block.Schedule != nil {
					tz = block.Schedule.TZ
				}
				if tz == "" {
					tz = "UTC"
				}
				candidate.Schedule = &shuttle.Schedule{Expr: expr, TZ: tz}
			} else {
				if cmd.Flags().Changed("schedule") {
					return fmt.Errorf("--schedule is only meaningful for kind=standing (target kind is %s)", kind)
				}
				if cmd.Flags().Changed("tz") {
					return fmt.Errorf("--tz is only meaningful for kind=standing (target kind is %s)", kind)
				}
				candidate.Schedule = nil
			}

			if errs := shuttle.Validate(&candidate, reg); len(errs) > 0 {
				return a.printShuttleValidationErrors(errs)
			}
			if candidate.Schedule != nil {
				next, err = shuttle.NextOccurrence(candidate.Schedule, time.Now())
				if err != nil {
					return fmt.Errorf("computing next occurrence: %w", err)
				}
			}

			// Surgical writes: kind as a scalar, schedule as a typed sub-mapping — or
			// deleted (nil) for a schedule-less kind.
			if err := shuttle.SetField(f, "kind", kind); err != nil {
				return err
			}
			if candidate.Schedule != nil {
				if err := shuttle.SetNodeField(f, "schedule", candidate.Schedule); err != nil {
					return err
				}
			} else if err := shuttle.SetNodeField(f, "schedule", nil); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}

			if block.Kind == kind {
				fmt.Fprintf(a.env.Stdout, "reshaped %s%s (kind: %s, unchanged)\n", args[0], ref.Location(), kind)
			} else {
				fmt.Fprintf(a.env.Stdout, "reshaped %s%s (kind: %s → %s)\n", args[0], ref.Location(), shuttleNonEmpty(block.Kind, "(unset)"), kind)
			}
			if candidate.Schedule != nil {
				fmt.Fprintf(a.env.Stdout, "  schedule: %s (%s)\n", candidate.Schedule.Expr, candidate.Schedule.TZ)
				fmt.Fprintf(a.env.Stdout, "  next due: %s\n", next.Format(time.RFC3339))
			} else if block.Schedule != nil {
				fmt.Fprintf(a.env.Stdout, "  schedule: dropped (kind=%s has no recurrence)\n", kind)
			}
			a.printPreservedStatus(f.Status)
			fmt.Fprintln(a.env.Stdout, "  verdict fields (tempered, closed-at, outcome): untouched")
			return nil
		},
	}
	reshapeCmd.Flags().StringVarP(&reshapeSchedule, "schedule", "s", "", "Cron expression (5-field standard syntax); standing target only")
	reshapeCmd.Flags().StringVarP(&reshapeTZ, "tz", "z", "", "IANA timezone name (default: the block's existing tz, else UTC); standing target only")
	reshapeCmd.Flags().Bool("local", false, localFlagUsage)
	return reshapeCmd
}

// printPreservedStatus reports that a reshape left status exactly as it found
// it: a closed fiber stays in Awaiting review with its verdict fields intact, a
// draft stays parked, an armed constitution stays armed. Lifecycle verbs
// (pause/resume/close/reopen) are the only way to move status; changing standing
// → oneshot is not one of them.
func (a *app) printPreservedStatus(status string) {
	shown := status
	if shown == "" {
		shown = "(missing)"
	}
	note := "unchanged — a reshape changes shape, not lifecycle"
	if status == felt.StatusClosed {
		note = "unchanged — setting the kind does not arm work; `shuttle arm` does"
	}
	fmt.Fprintf(a.env.Stdout, "  status: %s (%s)\n", shown, note)
}
