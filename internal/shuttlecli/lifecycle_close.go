package shuttlecli

import (
	"errors"
	"fmt"

	"strconv"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

// ---- close -----------------------------------------------------------------

func (a *app) closeCmd() *cobra.Command {
	var closeTempered, closeActor, closeReview, closePost, closeDefault, closeMode, closeCorrects string
	var closeFiles, closeAttached, closeOptions []string
	var closeQuiet, closeWake, closeTemper, closeDiscard bool
	closeCmd := &cobra.Command{
		Use:   "close [fiber]",
		Short: "Close a constitution for review, or record a thread's verdict",
		Long: `Sets status: closed and stamps closed-at when missing. --temper and --discard
record a verdict. Without one, top-level work waits on the human's Awaiting
review and a thread waits on its orchestrator's review. Use:

  shuttle close --post "<conclusion>"     # your own fiber, the closing post written as its outcome
  shuttle close --post "<conclusion>" --wake  # ...asking to reach the human now
  shuttle close <fiber>                   # close for review
  shuttle close <thread> --temper         # accepted
  shuttle close <thread> --discard        # discarded
  shuttle close <thread> --review "<why>" # mark a thread for the human's review
  shuttle close <fiber> --quiet           # context-only result for its orchestrator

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
clears it. A worker cannot mark its own constitution. --review and a verdict
are mutually exclusive.

A thread's close reaches its nearest orchestrator as context. It wakes only the
session that asked for the thread with 'shuttle thread'; a thread nobody asked
for wakes no one. --quiet delivers the outcome as context whoever asked.
Results never propagate automatically beyond that orchestrator, and a close the
orchestrator's own session makes is not delivered back to it.

A standing constitution has no review: its runs end with 'shuttle handoff',
which keeps the schedule, and ask with 'shuttle ask' when they need the human.
On a standing constitution --temper tempers its current run: the ask clears,
the run is concluded, and the schedule stays armed for its next tick.
--discard retires the constitution and ends its schedule. 'shuttle rest'
pauses the schedule instead.

A seat with a pulse is tempered the same way: on an armed seat --temper ends
its current session, and the pulse stays armed to start a fresh one at its next
tick. --discard retires the seat and stops its pulse; 'shuttle rest' pauses
the pulse.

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

A line the human typed while the worker was busy, which it has not read,
holds its own close once and is printed: a close starts no successor to read it.

The shuttle block stays installed; 'shuttle arm' opens it again.
When closing your own fiber from tmux, this command ends your
session after the close succeeds; make it your final action. Closing another
fiber leaves your session running.` + workerExitIdentityHelp,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			args, err := a.implicitWorkerArgs(args)
			if err != nil {
				return err
			}
			if closeTemper || closeDiscard {
				if cmd.Flags().Changed("tempered") {
					return fmt.Errorf("--temper and --discard replace --tempered; pass one")
				}
				closeTempered = strconv.FormatBool(closeTemper)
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
			if (len(closeOptions) > 0 || closeDefault != "" || closeMode != "") && !posting {
				return fmt.Errorf("--option, --default and --mode attach to the closing post: give them with --post")
			}
			if strings.TrimSpace(closeCorrects) != "" && !posting {
				return fmt.Errorf("--corrects attaches to the closing post: give it with --post")
			}
			parsedCloseOptions, err := parseBoardOptions(closeOptions, closeDefault, closeMode)
			if err != nil {
				return err
			}
			trimmedCloseCorrects := strings.TrimSpace(closeCorrects)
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
			if err := a.holdForUnreadLines(args[0]); err != nil {
				return err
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
					if len(closeOptions) > 0 {
						fields["options"] = closeOptions
					}
					if strings.TrimSpace(closeDefault) != "" {
						fields["default"] = strings.TrimSpace(closeDefault)
					}
					if strings.TrimSpace(closeMode) != "" {
						fields["mode"] = strings.TrimSpace(closeMode)
					}
					if trimmedCloseCorrects != "" {
						fields["corrects"] = trimmedCloseCorrects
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
				if len(closeOptions) > 0 {
					fields["options"] = closeOptions
				}
				if strings.TrimSpace(closeDefault) != "" {
					fields["default"] = strings.TrimSpace(closeDefault)
				}
				if strings.TrimSpace(closeMode) != "" {
					fields["mode"] = strings.TrimSpace(closeMode)
				}
				if trimmedCloseCorrects != "" {
					fields["corrects"] = trimmedCloseCorrects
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
			if err := a.markOrchestratorAct(st, f, f.ClosedAt.Format(time.RFC3339Nano), a.actorSession(closeActor)); err != nil {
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
			by := a.boardLifecycleActorParty(closeActor)
			// The close line carries the closing post, or a mark's note to the human.
			record := boardRecord{
				Kind:     "closed",
				Fiber:    f.UID,
				By:       by,
				Verdict:  verdict,
				Files:    attached,
				Options:  parsedCloseOptions,
				Corrects: trimmedCloseCorrects,
			}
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
	closeCmd.Flags().BoolVar(&closeTemper, "temper", false, "Record the verdict: accepted")
	closeCmd.Flags().BoolVar(&closeDiscard, "discard", false, "Record the verdict: discarded (retires a standing schedule)")
	closeCmd.MarkFlagsMutuallyExclusive("temper", "discard")
	closeCmd.Flags().StringVar(&closeTempered, "tempered", "", "The verdict as true or false (--temper or --discard)")
	_ = closeCmd.Flags().MarkHidden("tempered")
	closeCmd.Flags().StringVar(&closeReview, "review", "", "Mark a thread for the human's review, saying why it is worth their look")
	closeCmd.Flags().StringVar(&closePost, "post", "", "The closing post: the conclusion, written as the fiber's outcome")
	closeCmd.Flags().BoolVar(&closeWake, "wake", false, "Ask for the closing post to reach the human now rather than in their digest (top-level close for review)")
	closeCmd.Flags().StringArrayVar(&closeFiles, "file", nil, "Attach a file to the closing post (repeatable); it is also recorded as a sent file")
	closeCmd.Flags().StringArrayVar(&closeOptions, "option", nil, "Structured choice offered with the closing post (id:Label, repeatable; needs --post)")
	closeCmd.Flags().StringVar(&closeDefault, "default", "", "Option id already running as the default choice (needs --option)")
	closeCmd.Flags().StringVar(&closeMode, "mode", "", "Decision mode for options: default-go or hold (needs --option)")
	closeCmd.Flags().StringVar(&closeCorrects, "corrects", "", "Prior board record id that this closing post corrects or supersedes (needs --post)")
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
	return fmt.Errorf("%s is a standing constitution and has no review: a run ends with 'shuttle handoff' (the schedule continues) and asks with 'shuttle ask'; temper its current run with 'shuttle close %s --temper', pause the schedule with 'shuttle rest %s' or retire it with 'shuttle close %s --discard'", id, id, id, id)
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
	if err := a.markOrchestratorAct(st, f, at, a.actorSession(actor)); err != nil {
		return err
	}
	if err := a.writeFiber(st, f); err != nil {
		return fmt.Errorf("writing fiber: %w", err)
	}
	by := a.boardLifecycleActorParty(actor)
	a.recordBoard(boardRecord{Kind: "run_tempered", Fiber: f.UID, By: by})
	fmt.Fprintf(a.env.Stdout, "tempered the current %s of %s%s\n  %s: armed for its next tick\n", run, id, ref.Location(), clock)
	if a.isOwnFiber(f) {
		a.endOwnTerminal()
	}
	return nil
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
