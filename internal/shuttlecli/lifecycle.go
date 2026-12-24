package shuttlecli

import (
	"errors"
	"fmt"

	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

// The lifecycle write verbs — pause/resume/reopen/close/set-outcome/accept/
// set-agent/reshape/uninstall. A fiber's lifecycle state remains
// felt-native: status (the sole dispatch gate) is f.Status, the human verdict is
// the top-level `tempered` ExtraField, and closed-at is f.ClosedAt. Config verbs
// update only the configuration fields in the shuttle: block, preserving its
// runtime keys. Every write passes the ownership guard. The Shuttle CLI owns human
// lifecycle transitions: rest, resume, accept, close and local reopen hop
// through the owning daemon, which runs the same verb with --local inside its
// Poller (serialized with state changes and followed by a cache refresh);
// --local or a daemon connection failure writes directly here.

// resolveOwnedShuttleFiber is the common preamble for a lifecycle or config
// write verb: a full read (body preserved for the re-serialize), a required
// shuttle: block, and the ownership guard. Returns the fiber, its storage, the
// typed block, and an unlock func the caller MUST defer immediately (before any
// other return) so the fiber's cross-process lock (see internal/felt/lock.go)
// is held for the caller's entire read-modify-write cycle and released
// exactly once no matter which return path fires.
//
// missingBlockHint is appended parenthetically to the no-block error: the
// config verbs point at the create verb that would install one, the lifecycle
// verbs pass "" and get the bare message.
//
// Locks BEFORE re-reading, not before the initial shuttleResolveFiber lookup:
// resolving `query` to a fiber id can itself require scanning/reading multiple
// candidates, so it runs unlocked. Once the target id is known, this acquires
// the lock and re-reads fresh from disk — discarding the unlocked read — so the
// mutation callers build on the RunE below is guaranteed current as of lock
// acquisition, not raced against whatever wrote in the gap between the unlocked
// lookup and the lock. That reload is the "acquire lock -> read" half of the
// acquire/read/modify/write/release cycle this function starts on behalf of
// every lifecycle verb.
//
// Lifecycle callers inspect the resolved shuttle.host after taking the lock:
// local owners keep the existing offline write, while a configured remote owner
// is sent through the daemon's existing owner-routed API. Daemon-internal
// mark-runtime still applies ensureOwnedHere itself.
//
// The returned ref carries where the fiber turned out to live: a shuttle verb
// crosses the view boundary like rm and edit do, and every verb appends
// ref.Location() to its headline so a cross-store write is never silent.
func (a *app) resolveOwnedShuttleFiber(query, missingBlockHint string) (*felt.Felt, *felt.Storage, *shuttle.Block, felt.Ref, func() error, error) {
	f, st, ref, err := a.shuttleResolveFiberRef(query, true)
	if err != nil {
		return nil, nil, nil, felt.Ref{}, nil, err
	}
	f, unlock, err := lockAndReloadFiber(st, f)
	if err != nil {
		return nil, nil, nil, felt.Ref{}, nil, err
	}
	block, ok, err := shuttle.BlockOf(f)
	if err != nil {
		unlock()
		return nil, nil, nil, felt.Ref{}, nil, err
	}
	if !ok {
		unlock()
		if missingBlockHint == "" {
			return nil, nil, nil, felt.Ref{}, nil, fmt.Errorf("fiber %s has no shuttle: block", query)
		}
		return nil, nil, nil, felt.Ref{}, nil, fmt.Errorf("fiber %s has no shuttle: block (%s)", query, missingBlockHint)
	}
	return f, st, block, ref, unlock, nil
}

// lockAndReloadFiber acquires f.ID's cross-process advisory lock
// (internal/felt/lock.go) and re-reads it fresh from disk, so a resolver that
// already did an unlocked read to match a query doesn't hand its caller a copy
// that a concurrent writer could have raced between that read and lock
// acquisition. On any error the lock (if acquired) is released before
// returning, so a failed reload never leaks a held lock.
func lockAndReloadFiber(st *felt.Storage, f *felt.Felt) (*felt.Felt, func() error, error) {
	if st == nil {
		return f, func() error { return nil }, nil
	}
	unlock, err := st.LockFiber(f.ID)
	if err != nil {
		return nil, nil, fmt.Errorf("locking fiber %s: %w", f.ID, err)
	}
	fresh, err := st.Read(f.ID)
	if err != nil {
		unlock()
		return nil, nil, fmt.Errorf("re-reading fiber %s under lock: %w", f.ID, err)
	}
	return fresh, unlock, nil
}

// ---- pause -----------------------------------------------------------------

func (a *app) pauseCmd() *cobra.Command {
	var pauseNoKill, pauseLocal bool
	pauseCmd := &cobra.Command{
		Use:   "pause <fiber>",
		Short: "Pause dispatch, kill any live worker, and park a fiber in drafts",
		Long: `Sets the felt-native status to "open" (the draft / paused state — the daemon
never dispatches an open fiber) while preserving the schedule, then kills the
worker through its owning daemon's backend. Clears tempered / closed-at so the
card lands in Drafts rather than Awaiting review. --local writes only; without
a daemon, only terminal workers can be stopped here.

Use --no-kill to stop scheduling only and let a live worker finish naturally.
status is the fiber's only dispatch switch; there is no enabled flag.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "")
			if err != nil {
				return err
			}
			defer unlock()

			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			fields := map[string]any{}
			if pauseNoKill {
				fields["no_kill"] = true
			}
			if routed, err := a.forwardLifecycleAction(cmd, args, owner, "pause", f, fields); routed || err != nil {
				return err
			}

			statusBefore := f.Status
			if err := unclose(f, felt.StatusOpen); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}
			fmt.Fprintf(a.env.Stdout, "paused %s%s (status: open; schedule preserved)\n", args[0], ref.Location())
			if statusBefore != felt.StatusOpen {
				fmt.Fprintf(a.env.Stdout, "  status: %s → open\n", shuttleNonEmpty(statusBefore, "(missing)"))
			}
			if statusBefore == felt.StatusClosed {
				fmt.Fprintln(a.env.Stdout, "  cleared: tempered, closed-at")
			}
			if pauseNoKill {
				fmt.Fprintln(a.env.Stdout, "  worker: left running (--no-kill)")
				return nil
			}

			// The owning Poller stops the backend after its serialized local write.
			if pauseLocal {
				return nil
			}
			session, _, err := a.liveWorkerSession(f)
			if err != nil {
				return err
			}
			if session == "" {
				fmt.Fprintf(a.env.Stdout, "  worker: no live session %s\n", shuttleTmuxSessionName(f.ID, f.UID))
				return nil
			}
			if err := a.killTerminalSession(session); err != nil {
				return fmt.Errorf("killing terminal %q: %w", session, err)
			}
			fmt.Fprintf(a.env.Stdout, "  worker: killed %s\n", session)
			return nil
		},
	}
	pauseCmd.Flags().BoolVar(&pauseNoKill, "no-kill", false, "Only disable future dispatch; leave any live worker tmux session running")
	pauseCmd.Flags().BoolVar(&pauseLocal, "local", false, localFlagUsage)
	return pauseCmd
}

// ---- rest ------------------------------------------------------------------

func (a *app) restCmd() *cobra.Command {
	var restLocal bool
	var until, restActor string
	restCmd := &cobra.Command{
		Use:   "rest [fiber]",
		Short: "Put a constitution down in Resting, without review",
		Long: `Puts the constitution at rest: status: open with horizon: stashed, so the
board shows it in Resting and the daemon never dispatches it. Any verdict and
closed-at are cleared, the run is concluded (shuttle.runtime.handed_off_at =
now) so the next start is a fresh session, and a live worker is stopped.

  shuttle rest <fiber>     # a worker's last call when the human was here
                           # and there is nothing left to review

Rest is the third exit beside handoff (keep going) and close (review me).
A worker resting its own fiber is held once by a line the human typed that it
has not read, which is printed.
A thread's orchestrator hears of its rest as context, unless the orchestrator's
own session rested it.
It works on a constitution in any state, including one with a verdict. A future due: is kept, so the card wakes on that day; a due
that is today or already past is cleared, because it would put the card
straight back on the desk.

--until names what the rest lasts until, replacing any earlier answer:
  --until YYYY-MM-DD     a return day (due:), when the card wakes
  --until <fiber|text>   what it waits for (shuttle.blocked_on): a fiber this
                         store resolves, stored by uid, or free text. When that
                         fiber closes, the thread's orchestrator hears of it as
                         context; nothing is armed.
  --until ''             an undated rest that waits for nothing
On a constitution already at rest, --until changes only that answer: the rest
is not stamped again and its orchestrator hears nothing new. resume and close
clear what it waits for.

Routes to the owning daemon, which writes it with --local inside its Poller,
serialized with dispatch, and then stops the worker through its backend — a
tmux session, or an app conversation's interrupt. --local writes here and
stops nothing: the daemon that shells it does the stop. A daemon that cannot
be reached is bypassed: the document is written here and a tmux worker on
this host is killed.` + workerExitIdentityHelp,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			args, err := a.implicitWorkerArgs(args)
			if err != nil {
				return err
			}
			fields := map[string]any{}
			untilSet := cmd.Flags().Changed("until")
			restFor, err := parseRestUntil(until)
			if err != nil {
				return err
			}
			if untilSet {
				fields["until"] = until
			}
			actor := a.actorSession(restActor)
			if actor != "" {
				fields["actor"] = actor
			}
			// A standing run's worker leaves with handoff, which keeps the
			// schedule; resting its own fiber would pause it until resumed.
			if candidate, _, _, lookupErr := a.shuttleResolveFiberRef(args[0], true); lookupErr == nil && a.isOwnFiber(candidate) {
				if block, ok, _ := shuttle.BlockOf(candidate); ok && block.Kind == "standing" {
					return fmt.Errorf("%s is a standing constitution: its run ends with 'shuttle handoff', which keeps the schedule; rest would pause it until someone resumes it (pausing is the human's call, from the board)", args[0])
				}
			}
			if err := a.holdForUnreadLines(args[0]); err != nil {
				return err
			}
			if !restLocal {
				anyBlock := func(*felt.Felt, *shuttle.Block) bool { return true }
				if routed, err := a.routeLifecycle(cmd, "rest", args[0], anyBlock, fields); routed {
					return err
				}
			}
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "")
			if err != nil {
				return err
			}
			defer unlock()

			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			if routed, err := a.forwardLifecycleAction(cmd, args, owner, "rest", f, fields); routed || err != nil {
				return err
			}

			var blocker *felt.Felt
			if untilSet {
				wait := ""
				if restFor.wait != "" {
					if wait, blocker, err = resolveBlocker(st, f, restFor.wait); err != nil {
						return err
					}
				}
				f.Due = restFor.date
				if err := shuttle.SetNodeField(f, blockedOnKey, nilIfEmpty(wait)); err != nil {
					return err
				}
			}
			untilLine := func() {
				switch {
				case blocker != nil:
					fmt.Fprintf(a.env.Stdout, "  until: %s (%s)\n", shuttleNonEmpty(blocker.Name, blocker.ID), blocker.ID)
					if blocker.Status == felt.StatusClosed {
						fmt.Fprintf(a.env.Stdout, "  note: %s is already closed\n", blocker.ID)
					}
				case restFor.wait != "":
					fmt.Fprintf(a.env.Stdout, "  until: %s\n", restFor.wait)
				case restFor.date != nil:
					fmt.Fprintf(a.env.Stdout, "  until: %s\n", restFor.date.Format("2006-01-02"))
				default:
					fmt.Fprintln(a.env.Stdout, "  until: (undated; waits for nothing)")
				}
			}

			statusBefore := f.Status
			if untilSet && statusBefore == felt.StatusOpen && horizonStashed(f) {
				// Already at rest: only what it lasts until changes.
				if err := a.writeFiber(st, f); err != nil {
					return fmt.Errorf("writing fiber: %w", err)
				}
				fmt.Fprintf(a.env.Stdout, "rest of %s%s updated\n", args[0], ref.Location())
				untilLine()
				return nil
			}
			if err := unclose(f, felt.StatusOpen); err != nil {
				return err
			}
			if err := f.SetExtraField("horizon", "stashed"); err != nil {
				return fmt.Errorf("setting horizon: %w", err)
			}
			clearedDue := ""
			if !untilSet && f.Due != nil && f.Due.Format("2006-01-02") <= time.Now().Format("2006-01-02") {
				clearedDue = f.Due.Format("2006-01-02")
				f.Due = nil
			}
			restedAt := time.Now().UTC().Format(time.RFC3339Nano)
			if err := shuttle.SetRuntimeField(f, "handed_off_at", restedAt); err != nil {
				return fmt.Errorf("stamping handed_off_at: %w", err)
			}
			if err := shuttle.SetRuntimeField(f, "thread_exit_verb", "rested"); err != nil {
				return fmt.Errorf("stamping thread_exit_verb: %w", err)
			}
			if err := a.markOrchestratorAct(st, f, restedAt, actor); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}
			by := a.boardWorkerParty()
			if actor != "" {
				if by == nil {
					by = &boardParty{}
				}
				by.Session = actor
			}
			a.recordBoard(boardRecord{Kind: "rested", Fiber: f.UID, By: by})
			fmt.Fprintf(a.env.Stdout, "rested %s%s (status: open, horizon: stashed)\n", args[0], ref.Location())
			if statusBefore != felt.StatusOpen {
				fmt.Fprintf(a.env.Stdout, "  status: %s → open\n", shuttleNonEmpty(statusBefore, "(missing)"))
			}
			if statusBefore == felt.StatusClosed {
				fmt.Fprintln(a.env.Stdout, "  cleared: tempered, closed-at")
			}
			if clearedDue != "" {
				fmt.Fprintf(a.env.Stdout, "  cleared: due %s (already arrived)\n", clearedDue)
			}
			if untilSet {
				untilLine()
			}

			if restLocal {
				return nil
			}
			session, _, err := a.liveWorkerSession(f)
			if err != nil {
				return err
			}
			if session == "" {
				return nil
			}
			if err := a.killTerminalSession(session); err != nil {
				return fmt.Errorf("killing terminal %q: %w", session, err)
			}
			fmt.Fprintf(a.env.Stdout, "  worker: stopped %s\n", session)
			return nil
		},
	}
	restCmd.Flags().BoolVar(&restLocal, "local", false, localFlagUsage)
	restCmd.Flags().StringVar(&until, "until", "", "What the rest lasts until: a return date (YYYY-MM-DD), a fiber or free text; empty for neither")
	restCmd.Flags().StringVar(&restActor, "actor", "", actorFlagUsage)
	_ = restCmd.Flags().MarkHidden("actor")
	return restCmd
}

// ---- resume ----------------------------------------------------------------

func (a *app) resumeCmd() *cobra.Command {
	var resumeProjectDir string
	var resumeLocal, resumeCarry bool
	resumeCmd := &cobra.Command{
		Use:   "resume <fiber>",
		Short: "Arm a paused fiber (status: active)",
		Long: `Sets the felt-native status to "active" — the fiber's dispatch switch — so
the owning daemon dispatches it on its next poll (after a daemon restart, once
the boot quarantine is released).

A standing constitution resumes its schedule: it is armed with its current run
concluded (shuttle.runtime.handed_off_at = now), so it next fires at the
schedule's next tick. That write routes through the owning
daemon, which applies it with --local inside its Poller, serialized with the
daemon's own state changes; a poll read in flight sees the old document or the
new one, written in one atomic step. --local, or a daemon that cannot be
reached, writes the document here. A daemon that takes
the request but does not answer in time is reported, not bypassed: the
transition may still apply there. A draft (status: open) is armed
straight to active. A remote-owned fiber routes through the local daemon to
its owner, and the CLI never writes its Git mirror; a normal resume may stay
pending while the owner is in boot quarantine. Every other closed fiber — a
oneshot awaiting review, or any accepted or discarded close — is refused; use
'shuttle reopen' to arm it.

A remote resume carries this host's copy of the constitution. An owner whose
own copy already holds the constitution (its shuttle: block names the owner)
keeps that copy and says how this one differs; --carry sends this host's
version anyway. An owner whose copy has no block, or a block for another host,
takes this host's version before resuming. An owner without the fiber has it
created from this host's armed copy: a draft (status: open) moves there, and
any other copy stays here as well.

Arming needs an agent the registry resolves. --project-dir sets the worker's
directory (an existing directory on the owning host, stored absolute) in the
same step; a block without one arms as it is, and its worker starts in the
felt store.`,
		Example: `  shuttle resume analysis/scratch
  shuttle resume analysis/scratch --project-dir "$PWD"   # and set the worker's directory`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if resumeCarry {
				if err := a.refuseUnsentCarry(cmd, args[0]); err != nil {
					return err
				}
			}
			if !resumeLocal && !cmd.Flags().Changed("project-dir") {
				if routed, err := a.routeLifecycle(cmd, "resume", args[0], standingBlock); routed {
					return err
				}
			}
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "")
			if err != nil {
				return err
			}
			defer unlock()
			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			var projectDirErr error
			if owner != "" {
				projectDirErr = setRemoteProjectDirFlag(cmd, resumeProjectDir, f, block)
			} else {
				projectDirErr = a.setProjectDirFlag(cmd, resumeProjectDir, f, block)
			}
			if projectDirErr != nil {
				return projectDirErr
			}
			if owner != "" {
				fields := map[string]any{}
				if cmd.Flags().Changed("project-dir") {
					fields["project_dir"] = block.ProjectDir
				}
				if st != nil {
					if err := carryDocument(fields, f, resumeCarry); err != nil {
						return err
					}
				}
				output, err := a.postOwnerLifecycle("resume", owner, f, fields)
				if err != nil {
					if st != nil && ownerFiberMissing(err, owner) {
						if f.Status == felt.StatusClosed {
							return fmt.Errorf("fiber %s is closed in this host's copy and %s holds none; `felt sync --push` here and `felt sync` there bring it over, then `shuttle arm %s` reopens it", args[0], owner, args[0])
						}
						draft := f.Status == felt.StatusOpen
						if err := a.checkArmable(block); err != nil {
							return err
						}
						if err := unclose(f, felt.StatusActive); err != nil {
							return err
						}
						if err := clearBlockedOn(f); err != nil {
							return err
						}
						if err := f.SetExtraField("horizon", nil); err != nil {
							return err
						}
						if err := shuttle.SetNodeField(f, "ask", nil); err != nil {
							return err
						}
						if err := shuttle.SetConfig(f, block); err != nil {
							return err
						}
						if draft {
							if createErr := a.moveRemoteDraft(owner, f, block); createErr != nil {
								return remoteRouteError(cmd, args, owner, createErr)
							}
						} else {
							if createErr := a.createRemoteFiber(owner, f, block); createErr != nil {
								return remoteRouteError(cmd, args, owner, createErr)
							}
							fmt.Fprintf(a.env.Stdout, "created %s on %s from this host's copy and armed it\n", f.ID, owner)
						}
						if a.ownerBootQuarantine(owner) {
							a.printBootHold(owner, f.ID)
						}
						return nil
					}
					return remoteRouteError(cmd, args, owner, err)
				}
				a.printDaemonBody([]byte(output))
				if a.ownerBootQuarantine(owner) {
					a.printBootHold(owner, f.ID)
				}
				return nil
			}

			if err := a.checkArmable(block); err != nil {
				return err
			}
			if err := clearBlockedOn(f); err != nil {
				return err
			}
			statusBefore := f.Status
			if statusBefore == felt.StatusClosed {
				return fmt.Errorf("fiber %s has status: closed; 'shuttle arm %s' clears the verdict and arms it", args[0], args[0])
			}
			if err := unclose(f, felt.StatusActive); err != nil {
				return err
			}
			// Resting is a property of an open fiber; an armed one is always
			// working or waiting, so arming drops the stash.
			if err := f.SetExtraField("horizon", nil); err != nil {
				return err
			}
			if err := shuttle.SetNodeField(f, "ask", nil); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}
			fmt.Fprintf(a.env.Stdout, "resumed %s%s (status: active)\n", args[0], ref.Location())
			if !resumeLocal && a.ownerBootQuarantine(block.Host) {
				a.printBootHold(block.Host, f.ID)
			}
			if statusBefore != felt.StatusActive {
				if statusBefore == "" {
					fmt.Fprintln(a.env.Stdout, "  status: active (set; was missing)")
				} else {
					fmt.Fprintf(a.env.Stdout, "  status: %s → active\n", statusBefore)
				}
			}
			return nil
		},
	}
	resumeCmd.Flags().StringVar(&resumeProjectDir, "project-dir", "", "Set the worker cwd before arming (without one the worker starts in the felt store); remote paths are validated on the owner")
	resumeCmd.Flags().BoolVar(&resumeLocal, "local", false, localFlagUsage)
	resumeCmd.Flags().BoolVar(&resumeCarry, "carry", false, carryFlagUsage)
	return resumeCmd
}

func (a *app) printBootHold(owner, id string) {
	fmt.Fprintf(a.env.Stdout, "  note: %s holds new launches after a first start or a crash loop, so %s may stay pending. Run `shuttle daemon release` there to launch all it holds, or `shuttle dispatch %s` for this one.\n", owner, id, id)
}

// standingBlock reports whether block is a standing constitution, whose
// lifecycle writes route through the owning daemon's Poller.
func standingBlock(_ *felt.Felt, block *shuttle.Block) bool {
	return block.Kind == "standing"
}

// routeLocalReopen sends a local owner's reopen through its daemon so the
// Poller serializes the write and refreshes its cached roster. Remote owners
// keep their force-dispatch route, and --local keeps the direct path.
func (a *app) routeLocalReopen(cmd *cobra.Command, query string, asDraft bool, rawProjectDir string) (bool, error) {
	if localOnly(cmd) {
		return false, nil
	}
	f, _, _, err := a.shuttleResolveFiberRef(query, true)
	if err != nil {
		return false, nil
	}
	block, ok, err := shuttle.BlockOf(f)
	if err != nil || !ok {
		return false, nil
	}
	owner, err := a.routeOwnerForCommand(cmd, []string{query}, block.Host)
	if err != nil {
		return true, err
	}
	if owner != "" {
		return false, nil
	}
	fields := map[string]any{}
	if asDraft {
		fields["as_draft"] = true
	}
	if rawProjectDir != "" {
		projectDir, err := a.resolveProjectDirFlag(rawProjectDir)
		if err != nil {
			return true, err
		}
		fields["project_dir"] = projectDir
	}
	anyBlock := func(*felt.Felt, *shuttle.Block) bool { return true }
	return a.routeLifecycle(cmd, "reopen", query, anyBlock, fields)
}

// routeLifecycle hands verb to the owning daemon when the fiber qualifies and
// reports whether the daemon took it. The daemon runs the same verb with
// --local serialized with its Poller's state changes, so its document cache
// sees the write at once. The lookup takes no fiber lock — the daemon's writer
// needs it. routed is false when the fiber does not qualify (or cannot be
// read) or no connection to the local owner's daemon could be made; the caller
// then writes locally, where every refusal is reported. Remote owners always
// route, regardless of qualifies, and never fall back to a mirror write. A daemon refusal, an owner-check
// failure, or a request the daemon received but did not answer is routed, with
// its error — the last because the transition may still apply there. Remote
// resume uses its locked command path, posting before any local arming gates.
func (a *app) routeLifecycle(cmd *cobra.Command, verb, query string, qualifies func(*felt.Felt, *shuttle.Block) bool, fields ...map[string]any) (routed bool, err error) {
	f, _, _, err := a.shuttleResolveFiberRef(query, true)
	if err != nil {
		return false, nil
	}
	block, ok, err := shuttle.BlockOf(f)
	if err != nil || !ok {
		return false, nil
	}
	owner, err := a.routeOwnerForCommand(cmd, []string{query}, block.Host)
	if err != nil {
		return true, err
	}
	// Resolve ownership before the local fast path's qualification. A remote
	// request always carries origin and never consults the hub's snapshot.
	if owner != "" {
		// Resume posts first and validates only a missing draft's transfer.
		if verb == "resume" {
			return false, nil
		}
		payload := map[string]any{}
		for _, extra := range fields {
			for key, value := range extra {
				payload[key] = value
			}
		}
		return a.forwardLifecycleAction(cmd, []string{query}, owner, verb, f, payload)
	}
	if !qualifies(f, block) {
		return false, nil
	}
	fields = append(fields, map[string]any{"fiber_path": fiberPathHint(f)})
	output, err := a.postLifecycle(verb, fiberAddress(f), fields...)
	if err == nil {
		fmt.Fprint(a.env.Stdout, output)
		if verb == "resume" && a.ownerBootQuarantine(block.Host) {
			a.printBootHold(block.Host, f.ID)
		}
		return true, nil
	}
	if daemonclient.Unreachable(err) {
		return false, nil
	}
	var unanswered *daemonclient.UnansweredError
	if errors.As(err, &unanswered) {
		return true, fmt.Errorf("%s %s: the daemon at %s %s (%v); the %s may still apply — check `felt show %s` before retrying", verb, f.ID, unanswered.URL, unanswered.What(), unanswered.Err, verb, f.ID)
	}
	return true, err
}

// checkArmable is the arming gate: every verb that makes a fiber dispatchable
// (resume, reopen) needs an agent the registry resolves, so a retired id (kept
// on closed fibers as history — content edits never check it) is refused with
// the registry's list rather than failing later inside the daemon. A block
// without a project_dir arms as it is: its worker starts in the felt store.
func (a *app) checkArmable(block *shuttle.Block) error {
	reg, err := shuttle.LoadAgentRegistry(a.env)
	if err != nil {
		return err
	}
	// Delegate to the same resolution shuttle.Validate performs (named agent,
	// or registry default when unnamed, together with its axes), so a
	// bare block on a host with no configured default fails open the same
	// way install/create already tolerate it — no separate default-resolution
	// logic here that could diverge from Validate's.
	for _, e := range shuttle.Validate(block, reg) {
		if e.Field == "agent" {
			return fmt.Errorf("cannot arm: %s (shuttle set <fiber> agent=<id> picks a current one)", e.Message)
		}
	}
	return nil
}

// setProjectDirFlag applies an arming verb's --project-dir, when given, to
// f's shuttle: block and to block.
func (a *app) setProjectDirFlag(cmd *cobra.Command, raw string, f *felt.Felt, block *shuttle.Block) error {
	if !cmd.Flags().Changed("project-dir") {
		return nil
	}
	projectDir, err := a.resolveProjectDirFlag(raw)
	if err != nil {
		return err
	}
	if err := shuttle.SetField(f, "project_dir", projectDir); err != nil {
		return err
	}
	block.ProjectDir = projectDir
	return nil
}

// A hub cannot stat a path on a remote owner. Keep the supplied value intact in
// the local request; the owning daemon's shuttle CLI expands and validates it on
// the machine where workers will use it.
func setRemoteProjectDirFlag(cmd *cobra.Command, raw string, f *felt.Felt, block *shuttle.Block) error {
	if !cmd.Flags().Changed("project-dir") {
		return nil
	}
	projectDir := strings.TrimSpace(raw)
	if projectDir == "" {
		return fmt.Errorf("--project-dir is required")
	}
	if err := shuttle.SetField(f, "project_dir", projectDir); err != nil {
		return err
	}
	block.ProjectDir = projectDir
	return nil
}

// ---- reopen ----------------------------------------------------------------

func (a *app) reopenCmd() *cobra.Command {
	var reopenAsDraft bool
	var reopenProjectDir string
	var reopenMessage string
	var reopenMessageFile string
	var reopenCarry bool
	reopenCmd := &cobra.Command{
		Use:   "reopen <fiber>",
		Short: "Reopen a closed or reviewed fiber for active work",
		Long: `Sets status = active and clears tempered / closed-at so a closed card
re-enters the in-flight loop. status is the fiber's only dispatch switch.

From a host whose fleet holds the owner (remotes.json or a discovered tailnet
peer), a default reopen uses the owner's force-dispatch route and starts a
fresh worker there. --message and --message-file
supply the launch directive (the From User prompt block) on that route. On the
owning host, reopen arms the fiber for the daemon to dispatch.

Arming needs an agent the registry resolves. --project-dir sets the worker's
directory (an existing directory on the owning host for remote fibers) in the
same step; a block without one arms as it is, and its worker starts in the
felt store.

--carry sends this host's copy with that launch, as 'shuttle resume --carry'
does: it replaces what the constitution says and keeps where it stands there.

With --as-draft, sets status = open instead: the card reopens as a PAUSED DRAFT
— visible on the board, never auto-dispatched.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if reopenCarry {
				if err := a.refuseUnsentCarry(cmd, args[0]); err != nil {
					return err
				}
			}
			if !localOnly(cmd) && !cmd.Flags().Changed("message") && !cmd.Flags().Changed("message-file") {
				if routed, err := a.routeLocalReopen(cmd, args[0], reopenAsDraft, reopenProjectDir); routed || err != nil {
					return err
				}
			}
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "")
			if err != nil {
				return err
			}
			defer unlock()

			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			message, messageSet, err := a.readLaunchMessage(cmd, reopenMessage, reopenMessageFile)
			if err != nil {
				return err
			}
			if owner == "" && messageSet {
				return fmt.Errorf("--message is only supported when `reopen` routes a launch; local reopen only arms the fiber. Use `shuttle dispatch %s --message <text>` to start it with a directive", args[0])
			}
			if reopenCarry && owner != "" && reopenAsDraft {
				return fmt.Errorf("--carry sends this host's copy with a launch, and a draft reopen launches nothing; without --as-draft (or --draft) it reopens %s on %s with this copy", args[0], owner)
			}
			if owner != "" && reopenAsDraft && messageSet {
				return fmt.Errorf("--message cannot be used with --as-draft because that route does not launch a worker")
			}
			var projectDirErr error
			if owner != "" {
				projectDirErr = setRemoteProjectDirFlag(cmd, reopenProjectDir, f, block)
			} else {
				projectDirErr = a.setProjectDirFlag(cmd, reopenProjectDir, f, block)
			}
			if projectDirErr != nil {
				return projectDirErr
			}
			status := felt.StatusActive
			if reopenAsDraft {
				status = felt.StatusOpen
			} else if owner == "" {
				if err := a.checkArmable(block); err != nil {
					return err
				}
			}
			if owner != "" {
				if !reopenAsDraft && cmd.Flags().Changed("project-dir") {
					if _, err := a.postOwnerLifecycle("set-agent", owner, f, map[string]any{"project_dir": block.ProjectDir}); err != nil {
						return remoteRouteError(cmd, args, owner, err)
					}
				}
				if reopenAsDraft {
					fields := map[string]any{"as_draft": true}
					if cmd.Flags().Changed("project-dir") {
						fields["project_dir"] = block.ProjectDir
					}
					routed, err := a.forwardLifecycleAction(cmd, args, owner, "reopen", f, fields)
					if routed || err != nil {
						return err
					}
				} else {
					fields := map[string]any{"force": true, "ad_hoc": true, "resume_mode": "fresh"}
					if reopenCarry {
						if err := carryDocument(fields, f, true); err != nil {
							return err
						}
					}
					if messageSet {
						fields["user_message"] = message
					}
					routed, err := a.forwardDispatch(cmd, args, owner, f, fields)
					if routed || err != nil {
						return err
					}
				}
			}
			statusBefore := f.Status
			if err := unclose(f, status); err != nil {
				return err
			}
			if err := shuttle.SetNodeField(f, "ask", nil); err != nil {
				return err
			}
			if err := clearBlockedOn(f); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}

			fmt.Fprintf(a.env.Stdout, "reopened %s%s (status: %s)\n", args[0], ref.Location(), status)
			if statusBefore == "" {
				fmt.Fprintf(a.env.Stdout, "  status: %s (set; was missing)\n", status)
			} else if statusBefore != status {
				fmt.Fprintf(a.env.Stdout, "  status: %s → %s\n", statusBefore, status)
			}
			fmt.Fprintln(a.env.Stdout, "  cleared: tempered, closed-at")
			return nil
		},
	}
	reopenCmd.Flags().BoolVar(&reopenAsDraft, "as-draft", false, "reopen to status: open (a paused draft, not auto-dispatched) instead of status: active")
	reopenCmd.Flags().StringVar(&reopenProjectDir, "project-dir", "", "Set the worker cwd as it reopens (without one the worker starts in the felt store)")
	reopenCmd.Flags().StringVar(&reopenMessage, "message", "", "Launch directive for a remote worker (the From User prompt block)")
	reopenCmd.Flags().StringVar(&reopenMessageFile, "message-file", "", "Read the launch directive from a file, or - for stdin")
	reopenCmd.Flags().Bool("local", false, localFlagUsage)
	reopenCmd.Flags().BoolVar(&reopenCarry, "carry", false, carryFlagUsage)
	return reopenCmd
}
