package shuttlecli

import (
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

func (a *app) shuttleHandoffCmd() *cobra.Command {
	shuttleHandoffCmd := &cobra.Command{
		Use:   "handoff [fiber]",
		Short: "Leave, so a fresh worker takes the next slice",
		Long: `Stamps shuttle.runtime.handed_off_at = now into the fiber's frontmatter — the
signal that tells the daemon this worker exited CLEANLY, so the next dispatch
starts fresh (and reads the rewritten '## Status' block) instead of resuming a
dead transcript.

A worker calls this as its FINAL action, after rewriting the constitution's
'## Status' block: it stamps the field and then ends its own tmux session — so
the exit is one command, no separate 'kill $PPID'. For its own fiber the file
stamped is the resolved path when the tmux session's fiber UID matches, so
renames during a run are safe. Without an argument the current native session's
local ledger binding, or the current tmux pane's fiber UID, identifies the fiber.
SHUTTLE_FIBER_PATH is a fallback only without native or worker-pane evidence.
An explicit different fiber stamps that fiber and leaves the caller running.
When a worker hands off its own fiber with commits ahead of upstream, handoff
tries a plain fast-forward push for the store repository once (never for
project_dir), warns on stderr for any repo still ahead, and appends that line
to the handoff receipt without blocking the handoff.

A line the human typed that this session has not read goes to the successor's
inbox when this session ends.

The successor starts once this worker's terminal has ended, which ends this
command too. A handoff still running 75 seconds after closing its terminal
exits non-zero and says that no successor has started.` + workerExitIdentityHelp,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			query := ""
			if len(args) > 0 {
				query = args[0]
			}
			path, self, err := a.resolveHandoffPath(query)
			if err != nil {
				return err
			}
			at, err := stampHandedOff(path, a.successorAgentKnown)
			if err != nil {
				return err
			}
			var unpushedNotice string
			if f, err := a.workerFiberAtPath(path, ""); err == nil {
				unpushedNotice = a.settleUnpushedCommits(f)
				a.recordBoard(boardRecord{Kind: "handed_off", Fiber: f.UID, By: a.boardWorkerParty(), Text: unpushedNotice})
			} else {
				fmt.Fprintf(a.env.Stderr, "warning: could not record family board: %v\n", err)
			}
			fmt.Fprintf(a.env.Stdout, "handed off: %s (handed_off_at=%s)\n", path, at)
			if unpushedNotice != "" {
				fmt.Fprintf(a.env.Stdout, "  %s\n", unpushedNotice)
			}
			// Final act — but ONLY when handing off our own fiber: end our own tmux
			// session (no-op outside tmux). The field is already durably on disk, so
			// the kill loses nothing. A worker stamping a DIFFERENT fiber (e.g. a
			// dead sibling worker's) stays alive.
			if !self {
				return nil
			}
			worker := a.inWorkerTerminal(path)
			closeErr := a.endOwnTerminal()
			if !worker || !a.outlivesHandoff() {
				return nil
			}
			if closeErr == nil {
				closeErr = fmt.Errorf("its terminal accepted the close and did not end")
			}
			return fmt.Errorf("the handoff is stamped in %s, but this session is still running %s later, so no successor has started: %w. One starts only once this terminal ends, which the daemon may still do, so start no new work here; if it stays open, say so to your orchestrator or the human", path, handoffExitWait, closeErr)
		},
	}
	return shuttleHandoffCmd
}

// isOwnFiber compares the target against current worker identity, never against
// a dispatch path contradicted by native-session or live-pane evidence.
func (a *app) isOwnFiber(f *felt.Felt) bool {
	own, err := a.currentWorkerFiber()
	return err == nil && own.UID == f.UID && a.samePath(own.Path, f.Path)
}

// resolveHandoffPath infers an omitted target and honors an explicit target.
// Lookup failure never substitutes the caller's ambient dispatch path.
func (a *app) resolveHandoffPath(fiber string) (string, bool, error) {
	if fiber == "" {
		f, err := a.currentWorkerFiber()
		if err != nil {
			return "", false, err
		}
		return f.Path, true, nil
	}
	f, _, err := a.shuttleResolveFiber(fiber, false)
	if err != nil {
		return "", false, err
	}
	if a.isOwnFiber(f) {
		return f.Path, true, nil
	}
	// An explicit target is never replaced with ambient worker identity.
	// Preserve manual handoff outside an identified worker.
	terminal, _ := a.currentTerminal()
	_, native := a.currentSession()
	manual := native == "" && fiberUIDFromTmuxSession(terminal.Name) == "" && a.env.Getenv("SHUTTLE_FIBER_PATH") == ""
	return f.Path, manual, nil
}

// samePath reports whether two paths name the same file, absolutizing and
// resolving symlinks so a store path and its loom-symlinked alias compare
// equal. Falls back to string equality when resolution fails (e.g. a
// not-yet-existing path) — a bias toward "different", which errs on the safe
// side: stamping the named file without the self-kill, never a false
// clean-exit.
func (a *app) samePath(left, right string) bool {
	ra, errA := a.canonicalPath(left)
	rb, errB := a.canonicalPath(right)
	if errA != nil || errB != nil {
		return left == right
	}
	return ra == rb
}

func (a *app) canonicalPath(p string) (string, error) {
	abs, err := a.env.Abs(p)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(abs)
}

// stampHandedOff sets shuttle.runtime.handed_off_at = <now RFC3339 UTC> in the
// fiber's frontmatter, surgically (shuttle.SetRuntimeField touches only that one
// nested key, so the daemon-written session_uuid / dispatched_at ride through),
// and writes atomically. This records a clean worker exit. thread_exit_verb
// identifies whether the exit was a handoff, close or rest; dispatching a
// successor leaves that kind intact so a pending handoff notice remains current.
//
// Operates on the file at `path` directly (read -> Parse -> stamp -> Marshal ->
// atomic rename) rather than through Storage, because SHUTTLE_FIBER_PATH may name
// a fiber in a store other than the worker's cwd; the path is unambiguous.
//
// It acquires path's cross-process advisory lock (internal/felt/lock.go)
// BEFORE the read, and holds it through the write. A worker's handoff and a
// daemon-shelled `mark-runtime` (the dispatch stamp, or a conclude re-arm) can
// race the same fiber file; without the lock, whichever writes last silently
// drops the other's field. The lock forces them to serialize instead.
// successorAgentKnown refuses a handoff whose block names an agent the
// registry does not know: the successor would launch with it, and the daemon
// cannot resolve it. A registry that cannot load does not hold up the exit.
func (a *app) successorAgentKnown(f *felt.Felt) error {
	block, ok, err := shuttle.BlockOf(f)
	if err != nil || !ok || block.Agent == "" {
		return nil
	}
	reg, err := shuttle.LoadAgentRegistry(a.env)
	if err != nil {
		fmt.Fprintf(a.env.Stderr, "warning: agent registry unavailable, %s's agent unchecked: %v\n", f.ID, err)
		return nil
	}
	if err := reg.NotAnAgent(block.Agent); err != nil {
		return fmt.Errorf("cannot hand off %s: its successor's agent %w; name one with `shuttle set %s agent=<agent>` and hand off again", f.ID, err, f.ID)
	}
	return nil
}

// stampHandedOff stamps handed_off_at once check accepts the fiber as read
// under its lock; a nil check accepts every fiber.
func stampHandedOff(path string, check func(*felt.Felt) error) (string, error) {
	at := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := felt.UpdateFiberFile(path, idFromPath(path), func(f *felt.Felt) error {
		if check != nil {
			if err := check(f); err != nil {
				return err
			}
		}
		if err := shuttle.SetRuntimeField(f, "handed_off_at", at); err != nil {
			return err
		}
		return shuttle.SetRuntimeField(f, "thread_exit_verb", "handed off")
	})
	return at, err
}

// endOwnTerminal closes this terminal after a durable exit write. Rex requires
// an authoritative binding whose ULID matches the caller's current fiber, so an
// unbound shell or a child with inherited native context cannot close a worker.
// A daemon-launched worker that cannot close its terminal says so: its daemon
// ends a handed-off or closed worker's terminal on a later poll.
func (a *app) endOwnTerminal() error {
	err := a.closeOwnTerminal()
	if err != nil && a.env.Getenv("SHUTTLE_TERMINAL_SESSION") != "" {
		fmt.Fprintf(a.env.Stdout, "  terminal: not closed: %v\n", err)
		fmt.Fprintf(a.env.Stderr, "warning: this worker's terminal is still running: %v\n", err)
	}
	return err
}

// handoffExitWait outlasts the daemon's own close of a handed-off worker's
// terminal: 30 s of grace, then its next 30 s poll.
const handoffExitWait = 75 * time.Second

// waitOutHandoff is app.outlivesHandoff: the terminal's end kills this process,
// so returning at all means the worker is still running. An isolated
// environment has no terminal to wait for.
func (a *app) waitOutHandoff() bool {
	if !a.env.Live() {
		return false
	}
	time.Sleep(handoffExitWait)
	return true
}

// inWorkerTerminal reports whether this process runs in the terminal of the
// worker of the fiber at path, so that a finished handoff ends it. An app
// conversation bound to the fiber has no such terminal.
func (a *app) inWorkerTerminal(path string) bool {
	if a.currentTerminalPane() != "" && a.samePath(a.env.Getenv("SHUTTLE_FIBER_PATH"), path) {
		return true
	}
	f, err := a.workerFiberAtPath(path, "")
	if err != nil || f.UID == "" {
		return false
	}
	terminal, _ := a.currentTerminal()
	return fiberUIDFromTmuxSession(terminal.Name) == f.UID ||
		fiberUIDFromTmuxSession(a.env.Getenv("SHUTTLE_TERMINAL_SESSION")) == f.UID
}

func (a *app) closeOwnTerminal() error {
	ref, err := a.currentTerminal()
	if err != nil {
		return err
	}
	if ref.Name == "" {
		return fmt.Errorf("no worker binding for this %s terminal", ref.Backend)
	}
	_, native := a.currentSession()
	if ref.Backend == "rex" || native != "" {
		own, err := a.currentWorkerFiber()
		if err != nil {
			return err
		}
		if fiberUIDFromTmuxSession(ref.Name) != own.UID {
			return fmt.Errorf("this terminal (%s) is not %s's worker", ref.Name, own.ID)
		}
	}
	// Closing this terminal can end the caller mid-call; the write is durable.
	if ref.Backend == "rex" {
		return (&rexTerminal{a: a}).closeBound(rexBinding{SessionID: ref.NativeSession, BlockID: ref.NativePane})
	}
	return (&tmuxTerminal{a: a}).Kill(ref.Name)
}

// idFromPath derives a cosmetic fiber id from a .md path (the leaf stem). The id
// is not persisted (Felt.ID is yaml:"-"); Parse needs only a label.
func idFromPath(path string) string {
	return strings.TrimSuffix(filepath.Base(path), felt.FileExt)
}
