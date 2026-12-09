package shuttlecli

import (
	"encoding/json"
	"errors"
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

// The lifecycle write verbs — pause/resume/reopen/close/set-outcome/accept/
// set-model/set-agent/reshape/uninstall. A fiber's lifecycle state remains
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
			if err := markOrchestratorAct(st, f, restedAt, actor); err != nil {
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
							return fmt.Errorf("fiber %s has status: closed; use 'shuttle reopen %s' to clear verdict fields and arm it", args[0], args[0])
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
							a.printResumeHold(owner, f.ID)
						}
						return nil
					}
					return remoteRouteError(cmd, args, owner, err)
				}
				a.printDaemonBody([]byte(output))
				if a.ownerBootQuarantine(owner) {
					a.printResumeHold(owner, f.ID)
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
				return fmt.Errorf("fiber %s has status: closed; use 'shuttle reopen %s' to clear verdict fields and arm it", args[0], args[0])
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
				a.printResumeHold(block.Host, f.ID)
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

func (a *app) printResumeHold(owner, id string) {
	fmt.Fprintf(a.env.Stdout, "  note: %s is in boot quarantine; this normal resume may stay pending until `shuttle daemon release` runs on that host. `shuttle dispatch %s` can launch this fiber.\n", owner, id)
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
		routed, err := a.forwardLifecycleAction(cmd, []string{query}, owner, verb, f, payload)
		if err == nil && verb == "resume" && a.ownerBootQuarantine(owner) {
			a.printResumeHold(owner, f.ID)
		}
		return routed, err
	}
	if !qualifies(f, block) {
		return false, nil
	}
	fields = append(fields, map[string]any{"fiber_path": fiberPathHint(f)})
	output, err := a.postLifecycle(verb, fiberAddress(f), fields...)
	if err == nil {
		fmt.Fprint(a.env.Stdout, output)
		if verb == "resume" && a.ownerBootQuarantine(block.Host) {
			a.printResumeHold(block.Host, f.ID)
		}
		return true, nil
	}
	if isLifecycleTransportError(err) {
		return false, nil
	}
	var unanswered *daemonUnansweredError
	if errors.As(err, &unanswered) {
		return true, fmt.Errorf("%s %s: the daemon at %s %s (%v); the %s may still apply — check `felt show %s` before retrying", verb, f.ID, unanswered.url, unanswered.what(), unanswered.err, verb, f.ID)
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
	// or registry default when unnamed, together with effort/chrome), so a
	// bare block on a host with no configured default fails open the same
	// way install/create already tolerate it — no separate default-resolution
	// logic here that could diverge from Validate's.
	for _, e := range shuttle.Validate(block, reg) {
		if e.Field == "agent" {
			return fmt.Errorf("cannot arm: %s (shuttle set-agent to pick a current one)", e.Message)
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

// ---- close -----------------------------------------------------------------

func (a *app) closeCmd() *cobra.Command {
	var closeTempered, closeActor, closeReview, closePost string
	var closeFiles, closeAttached []string
	var closeQuiet, closeWake bool
	closeCmd := &cobra.Command{
		Use:   "close [fiber]",
		Short: "Close a shuttle-managed fiber and optionally set the human verdict",
		Long: `Sets status: closed and stamps closed-at when missing. --tempered records a
verdict. Without one, top-level work waits on the human's Awaiting review and a
thread waits on its orchestrator's review. Use:

  shuttle close <fiber>                   # close for review
  shuttle close <fiber> --tempered=true   # tempered: accepted
  shuttle close <fiber> --tempered=false  # discarded
  shuttle close <thread> --review "<why>" # mark a thread for the human's review
  shuttle close <fiber> --quiet           # context-only result for its orchestrator
  shuttle close --post "<conclusion>"     # the closing post, written as the outcome
  shuttle close --post "<conclusion>" --wake  # ...asking to reach the human now

--post is the closing post: its text becomes the fiber's outcome and the
board's close line, with --file attachments sent beside it. Without it the
outcome is left as it stands. A close for review is addressed to the
orchestrator that reviews it, or to the human at the top level; a --review
mark is addressed to the human. --wake asks for a closing post to the human to
reach them now, on their phone, rather than in the morning's digest; it needs
--post on top-level work closed for review.

A closed thread is its orchestrator's to review: the orchestrator reads it
against its Desired State and tempers it, discards it, or marks it for the
human with --review, whose note says why it is worth the human's look. The
mark closes the thread if it is open and puts it in Awaiting review; reopening
clears it. A worker cannot mark its own constitution. --review and --tempered
are mutually exclusive.

A thread's close reaches its nearest orchestrator as context. It wakes only the
session that asked for the thread with 'shuttle thread'; a thread nobody asked
for wakes no one. --quiet delivers the outcome as context whoever asked.
Results never propagate automatically beyond that orchestrator, and a close the
orchestrator's own session makes is not delivered back to it.

A standing constitution has no review: its runs end with 'shuttle handoff',
which keeps the schedule, and ask with 'shuttle ask' when they need the human.
On a standing constitution --tempered=true tempers its current run: the ask
clears, the run is concluded, and the schedule stays armed for its next tick.
--tempered=false retires the constitution and ends its schedule. 'shuttle
rest' pauses the schedule instead.

A seat with a pulse is tempered the same way: on an armed seat
--tempered=true ends its current session, and the pulse stays armed to start
a fresh one at its next tick. --tempered=false retires the seat and stops its
pulse; 'shuttle rest' pauses the pulse.

A worker closing its own top-level oneshot for review must have written the
fiber's tapestry.html since it was dispatched; 'shuttle rest' leaves when
nothing needs review. Threads, standing runs and verdicts are exempt. A worker
closing its own constitution for review must first settle its threads: every
closed thread beneath it without a verdict is tempered, discarded or marked.
When a worker closes its own fiber for review with commits ahead of upstream,
close tries a plain fast-forward push for the store repository once (never for
project_dir), warns on stderr for any repo still ahead, and appends that line
to the outcome and close receipt without blocking the close. When commits
this worker's session made since dispatch (by the commit ledger) reached a
remote main or master branch, close adds a line saying so to the outcome and
receipt: work that landed before anyone else read it was owed one
fresh-context review.

With a glance model set ('shuttle host glance'), a worker's own close for
review of a fiber with a page first shows the page's first screen to that
model with no other context. Closing ends the session, so the close holds
once, printing the answers, for each page version not yet glanced at; run it
again to close, after fixing the page if the answers miss.

The shuttle block stays installed. Closed oneshots wait for reopen.
When closing your own fiber from tmux, this command ends your
session after the close succeeds; make it your final action. Closing another
fiber leaves your session running.` + workerExitIdentityHelp,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			args, err := a.implicitWorkerArgs(args)
			if err != nil {
				return err
			}
			tempered, err := parseOptionalBool(closeTempered)
			if err != nil {
				return fmt.Errorf("parsing --tempered: %w", err)
			}
			marking := cmd.Flags().Changed("review")
			if marking {
				if tempered != nil {
					return fmt.Errorf("--review and --tempered are mutually exclusive: a mark sends the thread to the human, a verdict archives it")
				}
				if strings.TrimSpace(closeReview) == "" {
					return fmt.Errorf("--review needs a note saying why the thread is worth the human's look")
				}
			}
			posting := cmd.Flags().Changed("post")
			if posting {
				if marking {
					return fmt.Errorf("--post writes the thread's outcome and --review marks it for the human; the thread writes its own closing post")
				}
				if strings.TrimSpace(closePost) == "" {
					return fmt.Errorf("--post is empty")
				}
			}
			if len(closeFiles) > 0 && !posting {
				return fmt.Errorf("--file attaches to the closing post: give it with --post")
			}
			if closeWake && !posting {
				return fmt.Errorf("--wake asks for the closing post to reach the human now: give it with --post")
			}
			var closeNotice string
			if f, st, _, lookupErr := a.shuttleResolveFiberRef(args[0], true); lookupErr == nil {
				// A fiber found only on its owner has no local storage; the
				// owner checks --wake when it writes the close.
				if closeWake && st != nil {
					if err := a.closeWakeError(st, f, tempered); err != nil {
						return err
					}
				}
				block, hasBlock, blockErr := shuttle.BlockOf(f)
				if blockErr == nil && hasBlock && posting && tempered != nil && *tempered {
					if block.Kind == "standing" {
						return fmt.Errorf("%s is a standing constitution: tempering its run takes no closing post", args[0])
					}
					if pulsedSeat(block) && f.Status == felt.StatusActive {
						return fmt.Errorf("%s is a seat with a pulse: tempering its session takes no closing post", args[0])
					}
				}
				if marking && a.isOwnFiber(f) {
					return fmt.Errorf("%s is your own constitution: whether the human reviews it is its orchestrator's decision; close it with 'shuttle close'", f.ID)
				}
				if tempered == nil && !marking {
					if err := a.requireReviewReport(f); err != nil {
						return err
					}
					if err := a.requireThreadsReviewed(f); err != nil {
						return err
					}
					standing := blockErr == nil && hasBlock && block.Kind == "standing"
					landed := a.landedNotice(f)
					if page := a.glanceWorkerPage(f); page != "" && !standing && !a.glanceSeen(f, page) {
						g := a.runGlance(f.UID, page)
						a.printGlance(g)
						if g.Answer != "" {
							if landed != "" {
								fmt.Fprintln(a.env.Stdout, landed)
							}
							return fmt.Errorf("%s is not closed yet: closing ends this session, so the page it leaves gets its glance first.\n"+
								"Run the same close again to close with the page as it stands, or fix its first screen and run it again (a changed page gets a fresh glance).", f.ID)
						}
					}
					if !standing {
						closeNotice = a.settleUnpushedCommits(f)
					}
					closeNotice = appendOutcomeNote(closeNotice, landed)
				}
			}
			if closeNotice != "" && posting {
				closePost = appendOutcomeNote(closePost, closeNotice)
			}
			attached := closeAttached
			if len(closeFiles) > 0 {
				sent, err := a.sendFiles(closeFiles, "", "")
				if err != nil {
					return err
				}
				attached = append(attached, sent...)
			}
			if !localOnly(cmd) {
				candidate, _, _, lookupErr := a.shuttleResolveFiberRef(args[0], true)
				if lookupErr == nil {
					fields := map[string]any{}
					if tempered != nil {
						fields["tempered"] = *tempered
					}
					if marking {
						fields["review"] = closeReview
					}
					if closeQuiet {
						fields["quiet"] = true
					}
					if posting {
						fields["post"] = closePost
					} else if closeNotice != "" {
						fields["post"] = appendOutcomeNote(candidate.Outcome, closeNotice)
					}
					if closeWake {
						fields["wake"] = true
					}
					if len(attached) > 0 {
						fields["files"] = attached
					}
					if actor := a.actorSession(closeActor); actor != "" {
						fields["actor"] = actor
					}
					anyBlock := func(*felt.Felt, *shuttle.Block) bool { return true }
					if routed, err := a.routeLifecycle(cmd, "close", args[0], anyBlock, fields); routed || err != nil {
						var unknown unknownOwnerError
						if !(candidate.Status == felt.StatusClosed && tempered != nil && errors.As(err, &unknown)) {
							if routed && err == nil {
								if closeNotice != "" {
									printIndented(a.env.Stdout, closeNotice)
								}
								if marking {
									a.warnMissingReviewTapestry(candidate)
								}
								if a.isOwnFiber(candidate) {
									a.endOwnTerminal()
								}
							}
							return err
						}
					}
				}
			}
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "")
			if err != nil {
				return err
			}
			defer unlock()

			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				var unknown unknownOwnerError
				if !(f.Status == felt.StatusClosed && tempered != nil && errors.As(err, &unknown)) {
					return err
				}
			}
			if owner != "" {
				fields := map[string]any{}
				if tempered != nil {
					fields["tempered"] = *tempered
				}
				if marking {
					fields["review"] = closeReview
				}
				if closeQuiet {
					fields["quiet"] = true
				}
				if posting {
					fields["post"] = closePost
				} else if closeNotice != "" {
					fields["post"] = appendOutcomeNote(f.Outcome, closeNotice)
				}
				if closeWake {
					fields["wake"] = true
				}
				if len(attached) > 0 {
					fields["files"] = attached
				}
				if actor := a.actorSession(closeActor); actor != "" {
					fields["actor"] = actor
				}
				if routed, err := a.forwardLifecycleAction(cmd, args, owner, "close", f, fields); routed || err != nil {
					if routed && err == nil {
						if closeNotice != "" {
							printIndented(a.env.Stdout, closeNotice)
						}
						if a.isOwnFiber(f) {
							a.endOwnTerminal()
						}
					}
					return err
				}
			}

			if block.Kind == "standing" && tempered == nil {
				return standingCloseError(args[0])
			}
			if block.Kind == "standing" && *tempered {
				if posting {
					return fmt.Errorf("%s is a standing constitution: tempering its run takes no closing post", args[0])
				}
				return a.temperCurrentRun(st, f, block, args[0], ref, closeActor)
			}
			if pulsedSeat(block) && tempered != nil && *tempered && f.Status == felt.StatusActive {
				if posting {
					return fmt.Errorf("%s is a seat with a pulse: tempering its session takes no closing post", args[0])
				}
				return a.temperCurrentRun(st, f, block, args[0], ref, closeActor)
			}

			if closeWake {
				if err := a.closeWakeError(st, f, tempered); err != nil {
					return err
				}
			}
			f.Status = felt.StatusClosed
			if posting {
				f.SetOutcome(strings.TrimSpace(closePost), time.Now().UTC())
			} else if closeNotice != "" {
				f.SetOutcome(appendOutcomeNote(f.Outcome, closeNotice), time.Now().UTC())
			}
			if err := setTempered(f, tempered); err != nil {
				return err
			}
			if marking {
				block.Review = &shuttle.Review{Note: strings.TrimSpace(closeReview), At: time.Now().UTC().Format(time.RFC3339Nano)}
				if err := shuttle.SetNodeField(f, "review", block.Review); err != nil {
					return err
				}
			}
			if err := clearBlockedOn(f); err != nil {
				return err
			}
			setClosedAtIfMissing(f)
			// Bind quiet to this publication stamp; an ordinary close clears it.
			quietStamp := ""
			if closeQuiet {
				quietStamp = f.ClosedAt.Format(time.RFC3339Nano)
			}
			if err := shuttle.SetRuntimeField(f, "quiet_closed_at", quietStamp); err != nil {
				return err
			}
			if err := shuttle.SetRuntimeField(f, "thread_exit_verb", "closed"); err != nil {
				return err
			}
			if err := markOrchestratorAct(st, f, f.ClosedAt.Format(time.RFC3339Nano), a.actorSession(closeActor)); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}

			verdict := ""
			if tempered != nil {
				if *tempered {
					verdict = "tempered"
				} else {
					verdict = "discarded"
				}
			}
			by := a.boardWorkerParty()
			if actor := a.actorSession(closeActor); actor != "" {
				if by == nil {
					by = &boardParty{}
				}
				by.Session = actor
			}
			// The close line carries the closing post, or a mark's note to the human.
			record := boardRecord{Kind: "closed", Fiber: f.UID, By: by, Verdict: verdict, Files: attached}
			switch {
			case marking:
				record.To, record.Text = a.humanParty(), block.Review.Note
			case tempered == nil:
				record.To = a.upOrHuman(st, f)
			}
			if posting {
				record.Text, record.Wake = f.Outcome, closeWake
			} else if closeNotice != "" {
				record.Text = closeNotice
			}
			a.recordBoard(record)
			fmt.Fprintf(a.env.Stdout, "closed %s%s\n", args[0], ref.Location())
			switch {
			case marking:
				fmt.Fprintf(a.env.Stdout, "  marked for the human's review: %s\n", block.Review.Note)
				a.warnMissingReviewTapestry(f)
			case tempered == nil:
				fmt.Fprintln(a.env.Stdout, "  tempered: unset (awaiting review)")
			case *tempered:
				fmt.Fprintln(a.env.Stdout, "  tempered: true")
			default:
				fmt.Fprintln(a.env.Stdout, "  tempered: false")
			}
			if closeNotice != "" {
				printIndented(a.env.Stdout, closeNotice)
			}
			if a.isOwnFiber(f) {
				a.endOwnTerminal()
			}
			return nil
		},
	}
	closeCmd.Flags().BoolVar(&closeQuiet, "quiet", false, "Deliver the outcome as context without waking the nearest orchestrator")
	closeCmd.Flags().StringVar(&closeTempered, "tempered", "", "Set tempered verdict (true/false); omit to close for review")
	closeCmd.Flags().StringVar(&closeReview, "review", "", "Mark a thread for the human's review, saying why it is worth their look")
	closeCmd.Flags().StringVar(&closePost, "post", "", "The closing post: the conclusion, written as the fiber's outcome")
	closeCmd.Flags().BoolVar(&closeWake, "wake", false, "Ask for the closing post to reach the human now rather than in their digest (top-level close for review)")
	closeCmd.Flags().StringArrayVar(&closeFiles, "file", nil, "Attach a file to the closing post (repeatable); it is also recorded as a sent file")
	// The daemon passes the files its caller already sent.
	closeCmd.Flags().StringArrayVar(&closeAttached, "attached", nil, "Files the closing post attaches, already sent")
	_ = closeCmd.Flags().MarkHidden("attached")
	closeCmd.Flags().Bool("local", false, localFlagUsage)
	closeCmd.Flags().StringVar(&closeActor, "actor", "", actorFlagUsage)
	_ = closeCmd.Flags().MarkHidden("actor")
	return closeCmd
}

// standingCloseError refuses a close that would put a standing constitution
// up for review: its runs re-arm on exit and ask when they need the human.
func standingCloseError(id string) error {
	return fmt.Errorf("%s is a standing constitution and has no review: a run ends with 'shuttle handoff' (the schedule continues) and asks with 'shuttle ask'; temper its current run with 'shuttle close %s --tempered=true', pause the schedule with 'shuttle rest %s' or retire it with 'shuttle close %s --tempered=false'", id, id, id, id)
}

// pulsedSeat reports a seat woken by a pulse: its sessions end and its pulse
// starts the next one, as a standing constitution's runs end and its cron
// starts the next.
func pulsedSeat(block *shuttle.Block) bool {
	return block.Kind != "standing" && block.Seat && block.Pulse != nil
}

// temperCurrentRun is Temper on an armed standing constitution or pulsed
// seat: the human has seen the current run (a seat's session), and it is
// over. The ask is cleared and handed_off_at stamped, so the schedule or
// pulse starts a fresh one at its next tick; the constitution stays active.
// A seat keeps its runtime stamps, which date the session for its pulse and
// name it to the next one. The owning daemon stops a live worker after the
// write. A paused or retired constitution has no run to temper.
func (a *app) temperCurrentRun(st *felt.Storage, f *felt.Felt, block *shuttle.Block, id string, ref felt.Ref, actor string) error {
	seat := block.Kind != "standing"
	clock := map[bool]string{true: "pulse", false: "schedule"}[seat]
	run := map[bool]string{true: "session", false: "run"}[seat]
	if f.Status != felt.StatusActive {
		return fmt.Errorf("%s has no %s to temper: its %s is %s", id, run, clock, map[bool]string{true: "retired", false: "paused"}[f.Status == felt.StatusClosed])
	}
	if err := shuttle.SetNodeField(f, "ask", nil); err != nil {
		return err
	}
	if err := clearBlockedOn(f); err != nil {
		return err
	}
	at := time.Now().UTC().Format(time.RFC3339Nano)
	if err := shuttle.SetRuntimeField(f, "handed_off_at", at); err != nil {
		return err
	}
	if err := shuttle.SetRuntimeField(f, "thread_exit_verb", "tempered"); err != nil {
		return err
	}
	if !seat {
		evictStandingRuntimeKeys(f)
	}
	if err := markOrchestratorAct(st, f, at, a.actorSession(actor)); err != nil {
		return err
	}
	if err := a.writeFiber(st, f); err != nil {
		return fmt.Errorf("writing fiber: %w", err)
	}
	by := a.boardWorkerParty()
	if session := a.actorSession(actor); session != "" {
		if by == nil {
			by = &boardParty{}
		}
		by.Session = session
	}
	a.recordBoard(boardRecord{Kind: "run_tempered", Fiber: f.UID, By: by})
	fmt.Fprintf(a.env.Stdout, "tempered the current %s of %s%s\n  %s: armed for its next tick\n", run, id, ref.Location(), clock)
	if a.isOwnFiber(f) {
		a.endOwnTerminal()
	}
	return nil
}

// ---- reopen ----------------------------------------------------------------

func (a *app) reopenCmd() *cobra.Command {
	var reopenAsDraft bool
	var reopenProjectDir string
	var reopenMessage string
	var reopenMessageFile string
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

With --as-draft, sets status = open instead: the card reopens as a PAUSED DRAFT
— visible on the board, never auto-dispatched.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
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
	return reopenCmd
}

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

// ---- set-model -------------------------------------------------------------

func (a *app) setModelCmd() *cobra.Command {
	setModelCmd := &cobra.Command{
		Use:   "set-model <fiber> <agent>",
		Short: "Change only the dispatch agent for a fiber",
		Long: `Updates shuttle.agent to the given agent ID, validated against the agent
registry (together with the block's existing effort/chrome axes) before writing.
Effort and chrome stay as they are — use set-agent to change them
with the agent. Daemon-owned runtime keys are preserved. This saves the next-launch
agent without starting or replacing a worker.`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "use 'shuttle repeat' to install first")
			if err != nil {
				return err
			}
			defer unlock()
			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			if routed, err := a.forwardLifecycleAction(cmd, args, owner, "set-model", f, map[string]any{"agent": args[1]}); routed || err != nil {
				return err
			}
			reg, err := shuttle.LoadAgentRegistry(a.env)
			if err != nil {
				return fmt.Errorf("loading agent registry: %w", err)
			}

			axes := agentAxes{agent: args[1], effort: block.Effort, chrome: block.Chrome}
			if err := axes.write(f, reg); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}

			fmt.Fprintf(a.env.Stdout, "set agent for %s%s → %s\n", args[0], ref.Location(), args[1])
			return nil
		},
	}
	setModelCmd.Flags().Bool("local", false, localFlagUsage)
	return setModelCmd
}

// ---- set-agent -------------------------------------------------------------

// setAgentCmd is the axis-aware mutation verb: it composes base agent × effort ×
// chrome in one validated write. set-model stays the narrow base-agent verb; this
// is the superset. Each axis is set surgically (a real !!bool for chrome, a
// delete for a cleared effort/agent) so the runtime keys are preserved.
func (a *app) setAgentCmd() *cobra.Command {
	var setAgentEffort string
	var setAgentChrome bool
	var setAgentProjectDir string
	setAgentCmd := &cobra.Command{
		Use:   "set-agent <fiber> [agent]",
		Short: "Set the dispatch agent and/or axes (effort, chrome) for a fiber",
		Long: `Composes a fiber's dispatch axes — base agent, effort and chrome — and
writes them to the shuttle: block after validating the combination against the
agent registry's per-harness constraints. The base agent argument is optional:
omit it to mutate only the axes of the current agent; an omitted flag keeps
that axis as it is. Pass --effort "" to clear effort back to the harness
default, --chrome=false to drop chrome.
Use --project-dir to update the worker cwd without changing its lifecycle.
Settings apply to the next launch; this command does not start, stop, resume,
or replace a worker.`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "use 'shuttle repeat' to install first")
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
			effort := block.Effort
			if cmd.Flags().Changed("effort") {
				effort = setAgentEffort
			}
			chrome := block.Chrome
			if cmd.Flags().Changed("chrome") {
				chrome = setAgentChrome
			}

			if owner != "" {
				fields := map[string]any{}
				if len(args) == 2 {
					fields["agent"] = args[1]
				}
				if cmd.Flags().Changed("effort") {
					fields["effort"] = setAgentEffort
				}
				if cmd.Flags().Changed("chrome") {
					fields["chrome"] = setAgentChrome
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
			axes := agentAxes{agent: agentID, effort: effort, chrome: chrome}
			if err := axes.write(f, reg); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}

			fmt.Fprintf(a.env.Stdout, "set agent for %s%s → %s", args[0], ref.Location(), shuttleNonEmpty(agentID, "(default)"))
			if effort != "" {
				fmt.Fprintf(a.env.Stdout, " effort=%s", effort)
			}
			if chrome {
				fmt.Fprintf(a.env.Stdout, " chrome")
			}
			fmt.Fprintln(a.env.Stdout)
			return nil
		},
	}
	setAgentCmd.Flags().StringVar(&setAgentEffort, "effort", "", `Effort level (harness-native token, e.g. low|medium|high|xhigh|max); "" clears; omit to preserve`)
	setAgentCmd.Flags().BoolVar(&setAgentChrome, "chrome", false, "Enable chrome (claude harness only); --chrome=false clears; omit to preserve")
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
host when reachable, and validating --project-dir on the destination) and the
previous host stops any running worker and drops its Rex place. The fiber must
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
				if f, _, block, _, unlock, err := a.resolveOwnedShuttleFiber(args[0], "use 'shuttle install' first"); err == nil {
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

			f, st, block, ref, unlock, err := a.resolveOwnedShuttleFiber(args[0], "use 'shuttle install' first")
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
				targetFiber = carried
				targetBlock = carriedBlock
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
			if oldHost != targetHost {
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

// agentAxes is one composition of a block's dispatch axes: base agent (empty
// for the registry default), effort and chrome.
type agentAxes struct {
	agent  string
	effort string
	chrome bool
}

// write validates the composition against the registry and sets it on f's
// shuttle: block — surgically, so the daemon-owned runtime keys survive: a
// cleared agent or effort drops its key, chrome is a real bool or absent.
// set-model and set-agent both write through here, so neither can leave a
// block naming a combination its agent cannot run.
func (a agentAxes) write(f *felt.Felt, reg *shuttle.AgentRegistry) error {
	name := a.agent
	if name == "" {
		if def, err := reg.Default(); err == nil {
			name = def.ID
		}
	}
	_, _, err := reg.Resolve(name, a.effort, a.chrome)
	if err != nil {
		return err
	}

	if err := shuttle.SetNodeField(f, "agent", axisValue(a.agent)); err != nil {
		return err
	}
	if err := shuttle.SetNodeField(f, "effort", axisValue(a.effort)); err != nil {
		return err
	}
	var chrome any
	if a.chrome {
		chrome = true
	}
	if err := shuttle.SetNodeField(f, "chrome", chrome); err != nil {
		return err
	}
	return nil
}

// axisValue maps a string axis to a typed-set value: an empty string deletes the
// key (omitempty), a non-empty string is written as-is.
func axisValue(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// ---- reshape ---------------------------------------------------------------

// reshape is the surgical setter for `kind`. The create verbs rebuild the
// whole block (re-resolving project_dir and host) and refuse a closed fiber,
// so they cannot re-shape a constitution in Awaiting review; here kind (and,
// for a standing constitution, the schedule) is set exactly the way set-model sets agent:
// shuttle.SetField on the live node, so the daemon-owned runtime: keys ride
// through and nothing else on the block or the fiber is disturbed.
//
// Like every other config verb, it NEVER touches felt status / closed_at /
// tempered / outcome: a constitution sitting in Awaiting review is reshaped in place and
// stays exactly there. Also like every other config verb, there is no
// live/dispatched guard — set-model on a running worker has always been legal,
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
				"use 'shuttle install' / 'repeat' to create one first")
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
		note = "unchanged — reshape does not arm work; `shuttle reopen` does"
	}
	fmt.Fprintf(a.env.Stdout, "  status: %s (%s)\n", shown, note)
}

// ---- uninstall -------------------------------------------------------------

func (a *app) uninstallShuttleCmd() *cobra.Command {
	uninstallShuttleCmd := &cobra.Command{
		Use:   "uninstall <fiber>",
		Short: "Remove the shuttle: block from a fiber",
		Long: `Removes the shuttle: block entirely. The fiber is left in place; the
daemon will no longer dispatch it. The fiber's status and tags are not changed,
and a live worker is left running.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, ref, err := a.shuttleResolveFiberRef(args[0], true)
			if err != nil {
				return err
			}
			if !shuttle.HasFacet(f) {
				fmt.Fprintf(a.env.Stdout, "fiber %s has no shuttle: block (nothing to do)\n", args[0])
				return nil
			}
			f, unlock, err := lockAndReloadFiber(st, f)
			if err != nil {
				return err
			}
			defer unlock()
			block, ok, err := shuttle.BlockOf(f)
			if err != nil {
				return err
			}
			if !ok {
				fmt.Fprintf(a.env.Stdout, "fiber %s has no shuttle: block (nothing to do)\n", args[0])
				return nil
			}
			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			if routed, err := a.forwardLifecycleAction(cmd, args, owner, "uninstall", f, nil); routed || err != nil {
				return err
			}
			if err := a.ensureOwnedHere(f, args[0]); err != nil {
				return err
			}
			if err := f.SetExtraField(shuttle.FacetKey, nil); err != nil {
				return fmt.Errorf("removing shuttle block: %w", err)
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("removing shuttle block: %w", err)
			}
			fmt.Fprintf(a.env.Stdout, "uninstalled %s%s (shuttle: block removed)\n", args[0], ref.Location())
			return nil
		},
	}
	uninstallShuttleCmd.Flags().Bool("local", false, localFlagUsage)
	return uninstallShuttleCmd
}

// closeWakeError says why closing f cannot ask to wake the human: only a
// closing post addressed to the human, top-level work closed for review, can.
func (a *app) closeWakeError(st *felt.Storage, f *felt.Felt, tempered *bool) error {
	if tempered != nil {
		return fmt.Errorf("--wake asks for a closing post to reach the human now; a verdict is addressed to no one")
	}
	if a.upParty(st, f) != nil {
		return fmt.Errorf("--wake asks for a closing post to reach the human now; %s is a thread, and its close goes to its orchestrator", f.ID)
	}
	return nil
}
