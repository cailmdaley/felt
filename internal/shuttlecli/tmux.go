package shuttlecli

import (
	"fmt"
	"regexp"
	"strings"
)

// tmux session naming + management for shuttle's worker-facing verbs (pause
// kills a live worker; attach/session-name address one). A worker's session is
// always <leaf>-<uid>-shuttle, the same scheme as the daemon's
// Shuttle.Dispatcher.session_name/2 and Shuttle.ULID.from_tmux/1, so the CLI
// recognizes the sessions the daemon launches. The daemon owns the launch; the
// CLI only recognizes and kills.

// fiberLeaf extracts the human-readable leaf (last path component) of a fiber id,
// e.g. "my-task" from "project/tasks/my-task". Keeps tmux and Rex titles legible
// when truncated.
func fiberLeaf(fiberID string) string {
	fiberID = strings.TrimRight(fiberID, "/")
	if fiberID == "" {
		return ""
	}
	if idx := strings.LastIndexByte(fiberID, '/'); idx >= 0 {
		return fiberID[idx+1:]
	}
	return fiberID
}

// shuttleTmuxSessionName is a worker's tmux session name: <leaf>-<uid>-shuttle.
// The uid (the fiber's intrinsic ULID) makes it collision-free and rename-safe —
// two fibers sharing a leaf do not collide, and renaming a fiber leaves the
// running worker's session addressable. A fiber whose uid is missing or is not
// a ULID has no session name (""): the daemon refuses to dispatch it.
func shuttleTmuxSessionName(fiberID, uid string) string {
	if !isSessionULID(uid) {
		return ""
	}
	return fiberLeaf(fiberID) + "-" + uid + "-shuttle"
}

// resolveWorkerSessionName keeps the launch-time name of a live worker even
// when its fiber's leaf has changed. Without a live match it returns the name
// a fresh launch would use.
func resolveWorkerSessionName(fiberID, uid string, live map[string]bool) string {
	canonical := shuttleTmuxSessionName(fiberID, uid)
	if canonical == "" || live[canonical] {
		return canonical
	}
	for name, present := range live {
		if present && fiberUIDFromTmuxSession(name) == uid {
			return name
		}
	}
	return canonical
}

// errFiberWithoutUID is the operator-facing error for a fiber that cannot have a
// worker session because it carries no intrinsic id.
func errFiberWithoutUID(fiberID string) error {
	return fmt.Errorf("fiber %s has no intrinsic ULID id, so it has no worker session name — run `felt backfill-ids` or add an `id:` (ULID) to its frontmatter", fiberID)
}

// shuttleSessionULID matches the uid a worker session name embeds:
// <leaf>-<ULID>-shuttle, Crockford base32 (no I, L, O, U).
var shuttleSessionULID = regexp.MustCompile(`-([0-9A-HJKMNP-TV-Z]{26})-shuttle$`)

// sessionULID is the uid shape a worker session can carry — the daemon's
// Shuttle.ULID.valid?/1, character for character.
var sessionULID = regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{26}$`)

func isSessionULID(uid string) bool { return sessionULID.MatchString(uid) }

// fiberUIDFromTmuxSession returns the fiber uid embedded in a worker session
// name, or "" when the name is not a shuttle worker's.
func fiberUIDFromTmuxSession(sessionName string) string {
	if m := shuttleSessionULID.FindStringSubmatch(sessionName); m != nil {
		return m[1]
	}
	return ""
}

// isShuttleTmuxSessionName reports whether a tmux session name belongs to a
// shuttle worker: one that parses as <leaf>-<ULID>-shuttle.
func isShuttleTmuxSessionName(sessionName string) bool {
	return fiberUIDFromTmuxSession(sessionName) != ""
}

// launchedWithoutFiber matches the names of the workers Shuttle launches with
// no fiber: a capture's capture-<8 hex> and a resumed session's resume-<id>.
var launchedWithoutFiber = regexp.MustCompile(`^(capture-[0-9a-f]{8}|resume-\S+)$`)

// isLaunchedTerminalName reports whether a terminal name is one Shuttle gives
// a worker it launches, with or without a fiber — the daemon's
// Shuttle.Dispatcher.launched_session?/1.
func isLaunchedTerminalName(name string) bool {
	return isShuttleTmuxSessionName(name) || launchedWithoutFiber.MatchString(name)
}
